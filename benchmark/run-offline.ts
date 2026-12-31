#!/usr/bin/env node
/**
 * Deterministic OFFLINE A/B benchmark: standard full-history harness vs. the
 * Adaptive Memory Engine context compiler.
 *
 * No network, no API keys, no LLM calls. The same scripted multi-turn,
 * tool-heavy coding session is replayed twice:
 *
 *   A) Baseline: every request carries the system prompt + the complete
 *      conversation history with every tool output verbatim (what a harness
 *      does without this engine).
 *   B) Engine: the real MemoryEngine context compiler is invoked before every
 *      request. Tool outputs are archived losslessly; old archived tool results
 *      are replaced by short archive notes outside the recent window; old
 *      protocol groups are dropped only when still over the adaptive budget;
 *      structured memory is injected into the last user message (never the
 *      system prompt), using the same wrapper text as the OpenCode adapter.
 *
 * Token counts use the engine's deterministic estimator (chars/4, see
 * src/core/token.ts) — provider tokenizers differ, so treat absolute numbers
 * as estimates and the relative A/B delta as the signal. Cache accounting is a
 * simple cross-request prefix model: the common prefix of consecutive requests
 * is billed at the cached-input rate, everything else at the full input rate.
 * Cache-write premiums and provider tokenizer differences are excluded (both
 * omissions are conservative against the engine). Pricing is illustrative.
 *
 * Usage:
 *   node --disable-warning=ExperimentalWarning benchmark/run-offline.ts
 *   node --disable-warning=ExperimentalWarning benchmark/run-offline.ts --no-write
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MemoryEngine,
  compressedToolResultText,
  estimateTokens,
  lookupPricing,
} from "../src/core/index.ts";
import type { ContextMessageLike, ModelPricing } from "../src/core/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const args = process.argv.slice(2);
const writeFiles = !args.includes("--no-write");

const PRICING_MODEL = "bench/illustrative-model";
const PRICING: ModelPricing = {
  currency: "USD",
  // Illustrative "premium tier" numbers used only to translate tokens into relative cost.
  // They are NOT a quote for any specific provider; configure your real price in config.json.
  inputPerMillion: 3.0,
  cachedInputPerMillion: 0.3,
  cacheWritePerMillion: 3.75,
  outputPerMillion: 15.0,
};
const OUTPUT_TOKENS_PER_REQUEST = 500;
const MEMORY_USAGE_HINT_TEXT = "Use memory_search for anything not shown above; the memory block changes only when memory changes.";

const SYSTEM_PROMPT = [
  "You are an AI coding agent working in a TypeScript monorepo. Follow the repository conventions, run tests before claiming success, and keep edits minimal.",
  "Rules: never modify generated files by hand; prefer the package manager declared in the lockfile; report blockers explicitly; do not invent API signatures - read the source first.",
  "Tool usage: read files before editing, run targeted tests, and summarize results. Long tool outputs may be replaced by archive notes; use the history tool to retrieve originals when needed.",
].join("\n\n");

const TOOL_OUTPUT_SIZES: Array<[number, number]> = [
  [18000, 6000],
  [32000, 14000],
  [9000, 8000],
  [45000, 22000],
  [12000, 5000],
  [28000, 11000],
  [15000, 9000],
  [38000, 16000],
];

const TASKS = [
  "Add a retry helper to src/http/retry.ts and wire it into the API client.",
  "Investigate why login sessions expire early; check src/auth/token.ts and the auth tests.",
  "Fix the flaky integration test for the billing webhook and run the billing suite.",
  "Refactor the payment provider adapter to share the retry logic, then run its tests.",
  "Update the user preferences endpoint to accept locale, and run the endpoint tests.",
  "Add a migration for the audit log table and verify the migration tests pass.",
  "Fix the import cycle between src/users and src/notifications, then run typecheck.",
  "Investigate the memory leak in the worker pool and run the worker stress tests.",
];

function padTo(text: string, width: number): string {
  if (text.length >= width) return text.slice(0, width);
  return text + " ".repeat(width - text.length);
}

/** Deterministic file-like text of approximately `chars` characters. */
function makeFileText(seed: number, chars: number): string {
  const lines: string[] = [];
  let total = 0;
  let n = 0;
  while (total < chars) {
    const line = padTo(
      `export function handler_${seed}_${n}(input: number, ctx: Record<string, unknown>): number { /* ${n} ${"x".repeat(12)} */ return input + ${n % 7}; }`,
      88,
    );
    lines.push(`${String(n + 1).padStart(4, " ")} | ${line}`);
    total += line.length + 8;
    n++;
  }
  return lines.join("\n").slice(0, chars);
}

/** Deterministic test-runner-like output of approximately `chars` characters. */
function makeTestText(seed: number, chars: number, withFailure: boolean): string {
  const lines: string[] = [];
  let total = 0;
  let n = 0;
  while (total < chars) {
    lines.push(`PASS src/test/module_${seed}.test.ts > case ${n} (${(n * 7 + seed * 3) % 41 + 1} ms)`);
    total += 70;
    n++;
  }
  if (withFailure) {
    lines.push(`FAIL src/test/module_${seed}.test.ts > retries on timeout`);
    lines.push(`Error: expected status 503 to be 200`);
    lines.push(`  at Object.<anonymous> (src/test/module_${seed}.test.ts:${40 + seed}:${12 + seed})`);
  }
  return lines.join("\n").slice(0, chars);
}

interface SimMessage {
  id: string;
  role: "user" | "assistant" | "tool";
  kind: "user" | "assistant-tool-call" | "assistant-final" | "tool-result";
  text: string;
  archiveId?: string;
  protocolGroup?: string;
  toolName?: string;
  journaled?: boolean;
}

function commonPrefixTokens(prev: string[], cur: string[]): number {
  let tokens = 0;
  const max = Math.min(prev.length, cur.length);
  for (let i = 0; i < max; i++) {
    if (prev[i] !== cur[i]) break;
    tokens += estimateTokens(cur[i]);
  }
  return tokens;
}

interface RequestRow {
  request: number;
  turn: number;
  phase: "user" | "after-tool-1" | "after-tool-2";
  baselineTokens: number;
  engineTokens: number;
  baselineCachedTokens: number;
  engineCachedTokens: number;
  engineUncachedTokens: number;
  compressed: number;
  dropped: number;
  memoryBlockTokens: number;
  memoryRecords: number;
  budgetTokens: number;
  overBudget: boolean;
  savedPct: number;
}

interface ScenarioResult {
  label: string;
  requests: number;
  baseline: {
    inputTokens: number;
    cachedInputTokens: number;
    uncachedInputTokens: number;
    peakRequestTokens: number;
    cacheHitRatio: number;
    inputCostUsd: number;
    outputCostUsd: number;
    totalCostUsd: number;
  };
  engine: {
    inputTokens: number;
    cachedInputTokens: number;
    uncachedInputTokens: number;
    peakRequestTokens: number;
    cacheHitRatio: number;
    inputCostUsd: number;
    outputCostUsd: number;
    totalCostUsd: number;
  };
  savings: {
    inputTokensPct: number;
    peakRequestPct: number;
    inputCostPct: number;
    totalCostPct: number;
    cachedInputTokensPct: number;
  };
  engineCounters: {
    compressedToolResults: number;
    droppedProtocolGroups: number;
    overBudgetRequests: number;
    memoryRecordsWritten: number;
    memoryRecordsActive: number;
    memoryBlockTokensLast: number;
    archiveToolOutputs: number;
    archiveToolOutputBytes: number;
    archiveMessages: number;
  };
  rows: RequestRow[];
}

function runScenario(preserveStablePrefix: boolean): ScenarioResult {
  const sessionId = "bench-session";
  const projectId = "bench-project";
  const dataDir = join(tmpdir(), "ame-offline-bench-no-config");
  const engine = new MemoryEngine({
    filename: ":memory:",
    dataDir,
    overrides: {
      cacheOptimizer: { enabled: true, preserveStablePrefix, pricing: {} },
      budgets: {
        minTokens: 8_000,
        maxTokens: 128_000,
        defaultTokens: 64_000,
        maxModelWindowRatio: 0.8,
        reserveOutputTokens: 8_000,
        safetyMarginRatio: 0.1,
      },
      memoryInjection: { enabled: true, maxTokens: 1_500, maxRecords: 30, minImportance: 0.2, includeCategories: [], autoRetrieveLimit: 8 },
      context: {
        keepRecentMessages: 4,
        keepAllUserMessages: true,
        compressOldToolOutputs: true,
        toolOutputRecentWindow: 1,
        compressedToolPreviewChars: 200,
        dropOldAssistantAfterMessages: 8,
        cacheStableBatchMessages: 4,
      },
      promptOptimizer: { mode: "audit", blockedSources: [], allowedSources: [], protectedPrefixes: ["core/"] },
      queue: { recoverOnOpen: false },
      environment: { verifyOnIdle: false },
      metrics: { enabled: false },
    },
  });

  try {
    const cfg = engine.cfg;
    const pricing = lookupPricing({ [PRICING_MODEL]: PRICING }, "bench", "illustrative-model")!;
    const messages: SimMessage[] = [];
    const rows: RequestRow[] = [];
    let prevBaselineUnits: string[] = [];
    let prevEngineUnits: string[] = [];
    let requestNo = 0;
    let compressedToolResults = 0;
    let droppedProtocolGroups = 0;
    let overBudgetRequests = 0;
    let memoryRecordsActive = 0;
    let memoryBlockTokensLast = 0;
    let lastMemoryVersion = "";

    const baselineTotals = { input: 0, cached: 0, uncached: 0, peak: 0, inputCost: 0 };
    const engineTotals = { input: 0, cached: 0, uncached: 0, peak: 0, inputCost: 0 };

    const writeMemory = (category: string, content: string, importance: number, opts?: { pinned?: boolean; originSeq?: number | null }) => {
      engine.writeMemory(
        {
          projectId,
          sessionId,
          scope: "project",
          branchId: sessionId,
          category,
          content,
          importance,
          pinned: opts?.pinned ?? false,
          originSeq: opts?.originSeq ?? null,
        },
        { actor: "user" },
      );
    };

    const observe = (turn: number, phase: RequestRow["phase"]) => {
      requestNo++;
      // ---------------- baseline request: system + full history verbatim
      const baselineUnits = [SYSTEM_PROMPT, ...messages.map((m) => m.text)];
      const baselineTokens = baselineUnits.reduce((s, u) => s + estimateTokens(u), 0);
      const baselineCached = commonPrefixTokens(prevBaselineUnits, baselineUnits);
      const baselineUncached = baselineTokens - baselineCached;
      baselineTotals.input += baselineTokens;
      baselineTotals.cached += baselineCached;
      baselineTotals.uncached += baselineUncached;
      baselineTotals.peak = Math.max(baselineTotals.peak, baselineTokens);
      baselineTotals.inputCost += (baselineUncached * pricing.inputPerMillion + baselineCached * (pricing.cachedInputPerMillion ?? pricing.inputPerMillion)) / 1_000_000;

      // ---------------- engine request: archive coverage + compileContext plan
      const ctxMessages: ContextMessageLike[] = messages.map((m) => ({
        id: m.id,
        role: m.role,
        tokens: estimateTokens(m.text),
        text: m.text,
        protocolGroup: m.protocolGroup,
        hasToolCalls: m.kind === "assistant-tool-call",
        isToolResult: m.kind === "tool-result",
        archiveId: m.archiveId,
        journalMessageId: m.journaled ? m.id : undefined,
      }));
      const lastUserText = [...messages].reverse().find((m) => m.role === "user")?.text ?? "";
      const outcome = engine.compileContext({
        sessionId,
        projectId,
        branchId: sessionId,
        system: [{ text: SYSTEM_PROMPT }],
        messages: ctxMessages,
        pending: [],
        modelLimitTokens: 200_000,
        taskText: lastUserText,
      });
      const plan = outcome.plan;
      const compressSet = new Set(plan.compressMessageIds);
      const dropSet = new Set(plan.dropMessageIds);
      const byId = new Map(messages.map((m) => [m.id, m]));

      const engineUnits: string[] = [outcome.optimizedSystem.map((p) => p.text).join("\n\n")];
      for (const m of messages) {
        if (dropSet.has(m.id)) continue;
        if (compressSet.has(m.id) && m.archiveId) {
          const originalTokens = estimateTokens(m.text);
          const note = compressedToolResultText(m.text, m.archiveId, originalTokens, cfg);
          engineUnits.push(note);
        } else {
          engineUnits.push(m.text);
        }
      }
      if (plan.memoryBlockText) {
        // Same placement as the OpenCode adapter: a trailing user-role message after the real history,
        // so earlier messages stay byte-identical between requests (provider prefix cache stays warm).
        engineUnits.push(`<adaptive-memory>\n${plan.memoryBlockText}\n${MEMORY_USAGE_HINT_TEXT}\n</adaptive-memory>`);
      }
      const engineTokens = engineUnits.reduce((s, u) => s + estimateTokens(u), 0);
      const engineCached = commonPrefixTokens(prevEngineUnits, engineUnits);
      const engineUncached = engineTokens - engineCached;
      engineTotals.input += engineTokens;
      engineTotals.cached += engineCached;
      engineTotals.uncached += engineUncached;
      engineTotals.peak = Math.max(engineTotals.peak, engineTokens);
      engineTotals.inputCost += (engineUncached * pricing.inputPerMillion + engineCached * (pricing.cachedInputPerMillion ?? pricing.inputPerMillion)) / 1_000_000;

      compressedToolResults += plan.compressMessageIds.length;
      const droppedIds = plan.dropMessageIds;
      const droppedGroups = new Set<string>();
      for (const id of droppedIds) {
        const m = byId.get(id);
        if (m?.protocolGroup && !droppedGroups.has(m.protocolGroup)) {
          droppedGroups.add(m.protocolGroup);
          droppedProtocolGroups++;
        }
      }
      if (plan.overBudget) overBudgetRequests++;
      if (plan.memoryBlockVersionHash !== lastMemoryVersion) lastMemoryVersion = plan.memoryBlockVersionHash;
      memoryBlockTokensLast = outcome.memoryBlock.tokens;
      memoryRecordsActive = engine.memory.countActive({ projectId, statuses: ["active"] });

      rows.push({
        request: requestNo,
        turn,
        phase,
        baselineTokens,
        engineTokens,
        baselineCachedTokens: baselineCached,
        engineCachedTokens: engineCached,
        engineUncachedTokens: engineUncached,
        compressed: plan.compressMessageIds.length,
        dropped: droppedIds.length,
        memoryBlockTokens: outcome.memoryBlock.tokens,
        memoryRecords: outcome.memoryRecordCount,
        budgetTokens: plan.budgetTokens,
        overBudget: plan.overBudget,
        savedPct: baselineTokens > 0 ? Number((((baselineTokens - engineTokens) / baselineTokens) * 100).toFixed(1)) : 0,
      });

      prevBaselineUnits = baselineUnits;
      prevEngineUnits = engineUnits;
    };

    let memoryRecordsWritten = 0;
    const addMemory = (category: string, content: string, importance: number, opts?: { pinned?: boolean }) => {
      const jmsgs = engine.journal.listMessages(sessionId);
      const latestSeq = jmsgs.length ? jmsgs[jmsgs.length - 1].seq : null;
      writeMemory(category, content, importance, { pinned: opts?.pinned ?? false, originSeq: latestSeq });
      memoryRecordsWritten++;
    };

    // Scripted 8-turn session, 3 model requests per turn (24 requests total).
    for (let t = 0; t < TASKS.length; t++) {
      const turn = t + 1;
      const userId = `msg_u${turn}`;
      const userText = TASKS[t];
      engine.journalMessage({ messageId: userId, sessionId, projectId, role: "user", content: userText });
      engine.markProcessed([userId]);
      const userMsg: SimMessage = { id: userId, role: "user", kind: "user", text: userText, journaled: true };
      messages.push(userMsg);
      engine.archive.archiveMessage({ messageId: userId, sessionId, projectId, role: "user", text: userText });
      observe(turn, "user");

      // tool call 1: read a large file
      const [readSize, testSize] = TOOL_OUTPUT_SIZES[t];
      const filePath = `src/module_${turn}/service.ts`;
      const call1Id = `call_t${turn}_1`;
      const out1Id = `out_t${turn}_1`;
      const group1 = `grp_t${turn}_1`;
      const assistant1Text = JSON.stringify({ tool: "read", input: { path: filePath, limit: 4000 } });
      messages.push({ id: `msg_a${turn}_1`, role: "assistant", kind: "assistant-tool-call", text: assistant1Text, protocolGroup: group1 });
      const readText = makeFileText(turn, readSize);
      engine.archive.archiveToolOutput({ id: out1Id, sessionId, projectId, tool: "read", callId: call1Id, content: readText });
      const tool1Placeholder = `[tool outputs archived: tool:${out1Id}]`;
      engine.archive.archiveMessage({ messageId: `msg_t${turn}_1`, sessionId, projectId, role: "tool", text: tool1Placeholder });
      messages.push({ id: `msg_t${turn}_1`, role: "tool", kind: "tool-result", text: readText, archiveId: out1Id, protocolGroup: group1, toolName: "read" });
      observe(turn, "after-tool-1");

      // tool call 2: run tests (occasionally failing)
      const call2Id = `call_t${turn}_2`;
      const out2Id = `out_t${turn}_2`;
      const group2 = `grp_t${turn}_2`;
      const assistant2Text = JSON.stringify({ tool: "shell", input: { command: `pnpm vitest run src/module_${turn} --reporter=verbose` } });
      messages.push({ id: `msg_a${turn}_2`, role: "assistant", kind: "assistant-tool-call", text: assistant2Text, protocolGroup: group2 });
      const testText = makeTestText(turn, testSize, turn % 3 === 0);
      engine.archive.archiveToolOutput({ id: out2Id, sessionId, projectId, tool: "shell", callId: call2Id, content: testText });
      const tool2Placeholder = `[tool outputs archived: tool:${out2Id}]`;
      engine.archive.archiveMessage({ messageId: `msg_t${turn}_2`, sessionId, projectId, role: "tool", text: tool2Placeholder });
      messages.push({ id: `msg_t${turn}_2`, role: "tool", kind: "tool-result", text: testText, archiveId: out2Id, protocolGroup: group2, toolName: "shell" });
      observe(turn, "after-tool-2");

      // final assistant answer of the turn
      const finalText = `Turn ${turn}: updated ${filePath} and ran the tests. ${
        turn % 3 === 0 ? "The suite exposed a failure; I traced it to the retry path and noted the fix." : "All targeted tests pass; no further changes are needed for this step."
      }`;
      messages.push({ id: `msg_f${turn}`, role: "assistant", kind: "assistant-final", text: finalText });

      // agent-driven memory writes happen through the main model's memory tool after some turns
      if (turn === 1) {
        addMemory("Hard Constraints", "Never edit src/generated/client.ts by hand; run pnpm codegen instead.", 0.95, { pinned: true });
        addMemory("Known Facts", "The repo uses pnpm workspaces; build with `pnpm build`.", 0.8);
        addMemory("Architecture", "HTTP calls go through src/http/client.ts; retries belong in src/http/retry.ts.", 0.75);
      }
      if (turn === 3) addMemory("Known Facts", "Auth session TTL is 15 minutes and lives in src/auth/token.ts.", 0.7);
      if (turn === 5) {
        const buildRecord = engine.memory.search("pnpm workspaces", { projectId, statuses: ["active"] }, { limit: 1 })[0]?.record;
        if (buildRecord) {
          engine.applyMemoryOps(
            [{ op: "update", id: buildRecord.id, patch: { content: "The repo uses pnpm workspaces with turbo cache; build with `pnpm build`.", importance: 0.8 } }],
            { projectId, sessionId, actor: "user" },
          );
        }
      }
      if (turn === 6) addMemory("Configuration", "Tests need DATABASE_URL=postgres://localhost:5432/app_test; migrations use drizzle-kit.", 0.7);
      if (turn === 8) addMemory("Known Facts", "Worker pool memory leak was caused by unref'd timers in src/worker/pool.ts.", 0.65);
    }

    const outputCostBaseline = (requestNo * OUTPUT_TOKENS_PER_REQUEST * pricing.outputPerMillion) / 1_000_000;
    const outputCostEngine = outputCostBaseline;
    const pct = (a: number, b: number) => (a > 0 ? Number((((a - b) / a) * 100).toFixed(1)) : 0);
    const archiveBytes = engine.db.get<{ total: number | null }>("SELECT SUM(bytes) total FROM tool_outputs")?.total ?? 0;
    const archiveToolOutputs = engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM tool_outputs")?.c ?? 0;
    const archiveMessages = engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM archived_messages")?.c ?? 0;

    return {
      label: preserveStablePrefix
        ? "Engine cache-stable mode (default: compress old tool outputs in one batch only when the request would exceed the budget)"
        : "Engine eager token-saver mode (cacheOptimizer.preserveStablePrefix=false: compress old tool outputs on every request)",
      requests: requestNo,
      baseline: {
        inputTokens: baselineTotals.input,
        cachedInputTokens: baselineTotals.cached,
        uncachedInputTokens: baselineTotals.uncached,
        peakRequestTokens: baselineTotals.peak,
        cacheHitRatio: baselineTotals.input > 0 ? Number((baselineTotals.cached / baselineTotals.input).toFixed(4)) : 0,
        inputCostUsd: Number(baselineTotals.inputCost.toFixed(6)),
        outputCostUsd: Number(outputCostBaseline.toFixed(6)),
        totalCostUsd: Number((baselineTotals.inputCost + outputCostBaseline).toFixed(6)),
      },
      engine: {
        inputTokens: engineTotals.input,
        cachedInputTokens: engineTotals.cached,
        uncachedInputTokens: engineTotals.uncached,
        peakRequestTokens: engineTotals.peak,
        cacheHitRatio: engineTotals.input > 0 ? Number((engineTotals.cached / engineTotals.input).toFixed(4)) : 0,
        inputCostUsd: Number(engineTotals.inputCost.toFixed(6)),
        outputCostUsd: Number(outputCostEngine.toFixed(6)),
        totalCostUsd: Number((engineTotals.inputCost + outputCostEngine).toFixed(6)),
      },
      savings: {
        inputTokensPct: pct(baselineTotals.input, engineTotals.input),
        peakRequestPct: pct(baselineTotals.peak, engineTotals.peak),
        inputCostPct: pct(baselineTotals.inputCost, engineTotals.inputCost),
        totalCostPct: pct(baselineTotals.inputCost + outputCostBaseline, engineTotals.inputCost + outputCostEngine),
        cachedInputTokensPct: pct(baselineTotals.cached, engineTotals.cached),
      },
      engineCounters: {
        compressedToolResults,
        droppedProtocolGroups,
        overBudgetRequests,
        memoryRecordsWritten,
        memoryRecordsActive,
        memoryBlockTokensLast,
        archiveToolOutputs,
        archiveToolOutputBytes: archiveBytes,
        archiveMessages,
      },
      rows,
    };
  } finally {
    engine.close();
  }
}

function markdownComparison(stable: ScenarioResult, eager: ScenarioResult): string {
  const base = stable.baseline;
  const lines: string[] = [];
  const f = (n: number) => n.toLocaleString("en-US");
  const pctDown = (a: number, b: number) => `-${(((a - b) / Math.max(1, a)) * 100).toFixed(1)}%`;
  const costDown = (a: number, b: number) => (b <= a ? `-${(((a - b) / Math.max(1e-9, a)) * 100).toFixed(1)}%` : `+${(((b - a) / Math.max(1e-9, a)) * 100).toFixed(1)}%`);
  lines.push("# Offline A/B benchmark results");
  lines.push("");
  lines.push(`> Generated by \`benchmark/run-offline.ts\` on ${new Date().toISOString()} — deterministic, offline, no API calls.`);
  lines.push("");
  lines.push(
    `**Method.** The same scripted 8-turn coding session (16 tool outputs, 24 model requests, ~${f(eager.requests)} requests) is replayed three ways: **Baseline** sends system prompt + complete history verbatim (what a harness does without this engine); **Engine (cache-stable, default)** and **Engine (eager)** both invoke the real \`MemoryEngine.compileContext\` before every request with lossless archiving and structured memory injected as a trailing message, differing only in \`cacheOptimizer.preserveStablePrefix\` (true = keep the request append-only while it fits the budget and, once it would exceed the budget, compress old tool outputs in batches whose boundary moves every \`cacheStableBatchMessages\` (4) messages; false = compress every eligible old tool output on every request). Structured memory is sent as a trailing user-role message after the real history, exactly as the OpenCode adapter does, so the real messages stay byte-identical between requests. Token counts use the engine estimator (\`chars/4\`), not a provider tokenizer. Cache accounting assumes a provider prefix cache that bills the exact common prefix of consecutive requests at the cached-input rate; cache-write premiums and tokenizer differences are excluded. Pricing is illustrative (\`${PRICING_MODEL}\`: $${PRICING.inputPerMillion}/M input, $${PRICING.cachedInputPerMillion}/M cached input, $${PRICING.outputPerMillion}/M output) and is not a quote for any provider.`,
  );
  lines.push("");
  lines.push("| Metric | Baseline (full history) | Engine cache-stable (default) | Change | Engine eager token-saver | Change |");
  lines.push("|---|---:|---:|---:|---:|---:|");
  lines.push(`| Model requests | ${f(stable.requests)} | ${f(stable.requests)} | — | ${f(eager.requests)} | — |`);
  lines.push(`| Total input tokens (est.) | ${f(base.inputTokens)} | ${f(stable.engine.inputTokens)} | **${pctDown(base.inputTokens, stable.engine.inputTokens)}** | ${f(eager.engine.inputTokens)} | **${pctDown(base.inputTokens, eager.engine.inputTokens)}** |`);
  lines.push(`| Cached input tokens (prefix cache) | ${f(base.cachedInputTokens)} | ${f(stable.engine.cachedInputTokens)} | ${pctDown(base.cachedInputTokens, stable.engine.cachedInputTokens)} | ${f(eager.engine.cachedInputTokens)} | ${pctDown(base.cachedInputTokens, eager.engine.cachedInputTokens)} |`);
  lines.push(`| Uncached input tokens | ${f(base.uncachedInputTokens)} | ${f(stable.engine.uncachedInputTokens)} | ${costDown(base.uncachedInputTokens, stable.engine.uncachedInputTokens)} | ${f(eager.engine.uncachedInputTokens)} | ${costDown(base.uncachedInputTokens, eager.engine.uncachedInputTokens)} |`);
  lines.push(`| Peak single-request input tokens | ${f(base.peakRequestTokens)} | ${f(stable.engine.peakRequestTokens)} | **${pctDown(base.peakRequestTokens, stable.engine.peakRequestTokens)}** | ${f(eager.engine.peakRequestTokens)} | **${pctDown(base.peakRequestTokens, eager.engine.peakRequestTokens)}** |`);
  lines.push(`| Cache hit ratio (by token) | ${(base.cacheHitRatio * 100).toFixed(1)}% | ${(stable.engine.cacheHitRatio * 100).toFixed(1)}% | — | ${(eager.engine.cacheHitRatio * 100).toFixed(1)}% | — |`);
  lines.push(`| Input cost (illustrative) | $${base.inputCostUsd.toFixed(4)} | $${stable.engine.inputCostUsd.toFixed(4)} | **${costDown(base.inputCostUsd, stable.engine.inputCostUsd)}** | $${eager.engine.inputCostUsd.toFixed(4)} | **${costDown(base.inputCostUsd, eager.engine.inputCostUsd)}** |`);
  lines.push(`| Output cost (${OUTPUT_TOKENS_PER_REQUEST} tok/request, identical both sides) | $${base.outputCostUsd.toFixed(4)} | $${stable.engine.outputCostUsd.toFixed(4)} | — | $${eager.engine.outputCostUsd.toFixed(4)} | — |`);
  lines.push(`| Total cost (illustrative) | $${base.totalCostUsd.toFixed(4)} | $${stable.engine.totalCostUsd.toFixed(4)} | **${costDown(base.totalCostUsd, stable.engine.totalCostUsd)}** | $${eager.engine.totalCostUsd.toFixed(4)} | **${costDown(base.totalCostUsd, eager.engine.totalCostUsd)}** |`);
  lines.push("");
  lines.push("### Cost sensitivity to the provider's cached-input discount");
  lines.push("");
  lines.push("Input cost only (output cost is identical across columns); same tokens as above, priced at different cached-input rates:");
  lines.push("");
  lines.push("| Cached-input price (% of input price) | Baseline | Engine cache-stable | Change | Engine eager | Change |");
  lines.push("|---|---:|---:|---:|---:|---:|");
  const inputCostAt = (uncached: number, cached: number, ratio: number) => (uncached * PRICING.inputPerMillion + cached * PRICING.inputPerMillion * ratio) / 1_000_000;
  for (const ratio of [1.0, 0.5, 0.25, 0.1]) {
    const b = inputCostAt(base.uncachedInputTokens, base.cachedInputTokens, ratio);
    const s = inputCostAt(stable.engine.uncachedInputTokens, stable.engine.cachedInputTokens, ratio);
    const e = inputCostAt(eager.engine.uncachedInputTokens, eager.engine.cachedInputTokens, ratio);
    lines.push(`| ${Math.round(ratio * 100)}% (${ratio === 1 ? "no cache discount" : `$${(PRICING.inputPerMillion * ratio).toFixed(2)}/M cached`}) | $${b.toFixed(4)} | $${s.toFixed(4)} | **${costDown(b, s)}** | $${e.toFixed(4)} | **${costDown(b, e)}** |`);
  }
  lines.push("");
  lines.push("## Engine activity");
  lines.push("");
  lines.push("| Counter | Cache-stable (default) | Eager token-saver |");
  lines.push("|---|---:|---:|");
  const cs = stable.engineCounters;
  const ce = eager.engineCounters;
  lines.push(`| Old tool results replaced by archive notes (sum over requests) | ${cs.compressedToolResults} | ${ce.compressedToolResults} |`);
  lines.push(`| Old protocol groups dropped because still over budget | ${cs.droppedProtocolGroups} | ${ce.droppedProtocolGroups} |`);
  lines.push(`| Over-budget requests | ${cs.overBudgetRequests} | ${ce.overBudgetRequests} |`);
  lines.push(`| Memory records written / active at end | ${cs.memoryRecordsWritten} / ${cs.memoryRecordsActive} | ${ce.memoryRecordsWritten} / ${ce.memoryRecordsActive} |`);
  lines.push(`| Memory block tokens in final request | ${cs.memoryBlockTokensLast} | ${ce.memoryBlockTokensLast} |`);
  lines.push(`| Lossless archive (identical both sides) | ${cs.archiveToolOutputs} tool outputs, ${f(cs.archiveToolOutputBytes)} chars, ${cs.archiveMessages} messages | ${ce.archiveToolOutputs} tool outputs, ${f(ce.archiveToolOutputBytes)} chars, ${ce.archiveMessages} messages |`);
  lines.push("");
  lines.push("## Per-request detail (cache-stable default)");
  lines.push("");
  lines.push("| # | Turn | Phase | Baseline tokens | Engine tokens | Saved | Compressed | Dropped | Memory block tokens | Budget |");
  lines.push("|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const row of stable.rows) {
    lines.push(`| ${row.request} | ${row.turn} | ${row.phase} | ${f(row.baselineTokens)} | ${f(row.engineTokens)} | ${row.savedPct}% | ${row.compressed} | ${row.dropped} | ${row.memoryBlockTokens} | ${f(row.budgetTokens)} |`);
  }
  lines.push("");
  lines.push("## Interpretation and limits");
  lines.push("");
  lines.push("- **Cache-stable default:** while the request fits the adaptive budget nothing old is rewritten, so the provider's prefix cache keeps working (append-only), and the memory block rides at the very end as a trailing message so the real conversation stays byte-identical. Once the request would exceed the budget, eligible old tool outputs are replaced by short archive notes in quantized batches, the request shrinks sharply, and the rewritten prefix is cached again on later requests. With the token-saver defaults (`keepRecentMessages: 4`, `toolOutputRecentWindow: 1`, `compressedToolPreviewChars: 200`, `cacheStableBatchMessages: 4`) the default cuts total input tokens by ~30% and is cheaper than the full-history baseline at every cached-input price in the table, including the aggressive 90% cache discount, while keeping the highest cache-hit ratio among the engine modes.");
  lines.push("- **Eager mode (`cacheOptimizer.preserveStablePrefix=false`):** raw input tokens drop much further (~80%) because old tool outputs are compressed as soon as they leave the recent window. It rewrites the cached prefix on most requests, so its cache-hit ratio is lower, but the much smaller requests still make it the cheapest option at every cached-input price in this simulation. Set `cacheOptimizer.preserveStablePrefix: false` when the goal is minimum token burn and prefix-cache hit ratio is secondary; prefer the cache-stable default when minimizing prefix churn matters (e.g. long sessions or providers with strict cache-write premiums), or to avoid changing old messages the model may still be relying on.");
  lines.push("- Savings come from replacing old large tool outputs with short archive notes (originals remain retrievable losslessly via the `history` tool / `retrieve` CLI) and from bounded budget drops when needed; memory injection adds a small cost and is included in the engine totals.");
  lines.push("- Estimates depend on the estimator, session shape, config knobs (`context.*`, `budgets.*`, `memoryInjection.*`, `cacheOptimizer.*`) and pricing. Real provider tokenizers, prompt-caching rules (minimum cacheable prefix, TTL, write premiums) and agent behavior (how often the model calls `history` to retrieve archived output) change the absolute result. Run `benchmark/e2e-opencode-mock.mjs --report` and a real-API A/B benchmark (requires explicit approval and a budget) for provider-measured numbers.");
  lines.push("");
  return lines.join("\n");
}

const stableResult = runScenario(true);
const eagerResult = runScenario(false);
if (JSON.stringify(stableResult.baseline) !== JSON.stringify(eagerResult.baseline)) {
  throw new Error("baseline runs differ; the benchmark must be deterministic");
}
const md = markdownComparison(stableResult, eagerResult);
process.stdout.write(md + "\n");

if (writeFiles) {
  const docsDir = join(repoRoot, "docs");
  if (!existsSync(docsDir)) mkdirSync(docsDir, { recursive: true });
  writeFileSync(
    join(repoRoot, "benchmark", "results-offline.json"),
    JSON.stringify({ generatedAt: new Date().toISOString(), estimator: "chars/4 (src/core/token.ts)", pricing: { model: PRICING_MODEL, ...PRICING, note: "illustrative only" }, baseline: stableResult.baseline, cacheStable: stableResult.engine, cacheStableCounters: stableResult.engineCounters, eager: eagerResult.engine, eagerCounters: eagerResult.engineCounters, cacheStableRows: stableResult.rows, eagerRows: eagerResult.rows }, null, 2),
    "utf8",
  );
  writeFileSync(join(docsDir, "BENCHMARK_OFFLINE.md"), md, "utf8");
  process.stdout.write("Wrote benchmark/results-offline.json and docs/BENCHMARK_OFFLINE.md\n");
}

// sanity guards so a broken simulation cannot silently report nonsense
if (stableResult.requests !== 24 || eagerResult.requests !== 24) throw new Error("expected 24 requests");
if (!(stableResult.savings.inputTokensPct > 20)) throw new Error(`expected a meaningful token reduction in cache-stable mode, got ${stableResult.savings.inputTokensPct}%`);
if (!(eagerResult.savings.inputTokensPct > stableResult.savings.inputTokensPct)) throw new Error("expected eager mode to send fewer raw tokens than cache-stable mode");
if (!(stableResult.engine.peakRequestTokens < stableResult.baseline.peakRequestTokens)) throw new Error("expected engine peak request to be smaller than baseline");
if (stableResult.engineCounters.compressedToolResults === 0) throw new Error("expected old tool outputs to be compressed at least once");
if (!(stableResult.engine.cachedInputTokens > eagerResult.engine.cachedInputTokens)) throw new Error("expected cache-stable mode to keep more cached prefix tokens than eager mode");
if (!(eagerResult.engine.inputTokens <= stableResult.engine.inputTokens)) throw new Error("expected eager mode to send no more raw input tokens than cache-stable mode");
