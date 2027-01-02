import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CumulativeUsageTracker,
  analyzeMessages,
  appendTextToLastUserMessage,
  applyPlanToMessages,
  combinedToolOutputArchiveId,
  extractFilePathsFromInput,
  extractResultValue,
  pendingToOcMessages,
  syntheticToolMessageId,
  toolOutputArchiveId,
  toolResultToText,
  type OcMessage,
} from "../src/adapters/opencode/messages.ts";
import plugin from "../src/adapters/opencode/index.ts";
import type { CompiledContextPlan } from "../src/core/types.ts";
import { defaultConfig } from "../src/core/config.ts";
import { MEMORY_TOOL_SCHEMAS } from "../src/core/tools-service.ts";
import { MemoryEngine } from "../src/core/index.ts";

// ------------------------------------------------------------------ pure helpers

test("openCode helpers extract text/errors, archive ids and file paths deterministically", () => {
  assert.deepEqual(extractResultValue({ type: "text", value: "hello" }), { text: "hello", isError: false });
  assert.equal(extractResultValue({ type: "json", value: { a: 1 } }).text, '{"a":1}');
  const err = extractResultValue({ type: "error", value: { error: { type: "tool.execution", message: "boom" }, content: [] } });
  assert.equal(err.isError, true);
  assert.equal(err.text, "boom");
  assert.equal(extractResultValue({ type: "content", value: [{ type: "text", text: "a" }, { type: "file", uri: "file://x", filename: "x.txt" }] }).text.includes("a"), true);

  assert.equal(toolResultToText({ output: { type: "text", offset: 1, next: 2, content: "line 1" }, content: [] }), "line 1");
  assert.equal(toolResultToText({ content: [{ type: "text", text: "from-content" }] }), "from-content");

  assert.equal(toolOutputArchiveId("s1", "call_1"), toolOutputArchiveId("s1", "call_1"));
  assert.notEqual(toolOutputArchiveId("s1", "call_1"), toolOutputArchiveId("s2", "call_1"));
  assert.notEqual(toolOutputArchiveId("s1", "call_1"), combinedToolOutputArchiveId("s1", "tool:call_1"));
  assert.equal(syntheticToolMessageId(["call_1", "call_2"], 3), "tool:call_1+call_2");
  assert.equal(syntheticToolMessageId([], 3), "tool:idx_3");

  assert.deepEqual(extractFilePathsFromInput({ filePath: "a.ts", limit: 10 }), ["a.ts"]);
  assert.deepEqual(extractFilePathsFromInput({ paths: ["a.ts", { path: "src/b.ts" }], path: "a.ts" }), ["a.ts", "src/b.ts"]);
  assert.deepEqual(extractFilePathsFromInput("nope"), []);
});

test("openCode message analysis groups assistant tool calls with their tool results and keeps ids stable", () => {
  const messages: OcMessage[] = [
    { id: "u1", role: "user", content: [{ type: "text", text: "please read" }] },
    {
      id: "a1",
      role: "assistant",
      content: [
        { type: "text", text: "reading" },
        { type: "tool-call", id: "call_1", name: "read", input: { path: "big.txt" } },
      ],
    },
    {
      role: "tool",
      content: [{ type: "tool-result", id: "call_1", name: "read", result: { type: "text", value: "line1\nline2" } }],
    },
    { id: "a2", role: "assistant", content: [{ type: "text", text: "done" }] },
    { id: "u2", role: "user", content: [{ type: "text", text: "next" }] },
  ];
  const a = analyzeMessages(messages, { sessionId: "ses_1" });
  assert.equal(a.length, 5);
  assert.equal(a[0].id, "u1");
  assert.equal(a[0].kind, "user");
  assert.equal(a[1].hasToolCalls, true);
  assert.equal(a[1].protocolGroup, "grp:a1");
  assert.equal(a[2].id, "tool:call_1");
  assert.equal(a[2].protocolGroup, "grp:a1");
  assert.equal(a[2].isToolResult, true);
  assert.deepEqual(a[2].toolNames, ["read"]);
  assert.equal(a[2].archiveId, toolOutputArchiveId("ses_1", "call_1"));
  assert.equal(a[3].protocolGroup, undefined);
  // deterministic synthetic ids again
  const again = analyzeMessages(messages, { sessionId: "ses_1" });
  assert.deepEqual(again.map((x) => x.id), a.map((x) => x.id));
});

test("context plan application compresses tool results without breaking tool-result part structure", () => {
  const cfg = defaultConfig();
  const messages: OcMessage[] = [
    { id: "u1", role: "user", content: [{ type: "text", text: "question" }] },
    { id: "a1", role: "assistant", content: [{ type: "tool-call", id: "call_1", name: "read", input: { path: "big.txt" } }] },
    {
      role: "tool",
      content: [{ type: "tool-result", id: "call_1", name: "read", providerExecuted: false, result: { type: "text", value: "x".repeat(5000) } }],
    },
    { id: "a2", role: "assistant", content: [{ type: "text", text: "done" }] },
    { id: "u2", role: "user", content: [{ type: "text", text: "latest" }] },
  ];
  const analyzed = analyzeMessages(messages, { sessionId: "s1" });
  const plan: CompiledContextPlan = {
    budgetTokens: 1000,
    budgetReason: "test",
    estimatedTokensBefore: 2000,
    estimatedTokensAfter: 500,
    keepMessageIds: ["u1", "a1", "a2", "tool:call_1", "u2"],
    dropMessageIds: [],
    compressMessageIds: ["tool:call_1"],
    injectedPending: [],
    memoryBlockText: "",
    memoryBlockTokens: 0,
    memoryBlockVersionHash: "",
    prefixStable: true,
    removedSystemTokens: 0,
    removedSystemSources: [],
    compressedTokensSaved: 1400,
    overBudget: false,
    notes: [],
  };
  const out = applyPlanToMessages(messages, analyzed, plan, cfg);
  assert.equal(out.length, 5);
  const toolMsg = out[2];
  const parts = toolMsg.content as Array<Record<string, unknown>>;
  assert.equal(parts[0].type, "tool-result");
  assert.equal(parts[0].id, "call_1");
  assert.equal(parts[0].providerExecuted, false);
  const result = parts[0].result as { type: string; value: string };
  assert.equal(result.type, "text");
  assert.match(result.value, /archived as out_/);
  assert.match(result.value, /"retrieve"/);
  assert.match(result.value, /Original is unchanged and stored losslessly/);
  assert.match(result.value, /do not re-read the file or re-run the command/);
  // original message/parts are untouched
  assert.equal((messages[2].content as Array<{ result: { value: string } }>)[0].result.value.length, 5000);

  // pending + memory injection placement
  const withPending = [...out, ...pendingToOcMessages([{ messageId: "p1", seq: 9, content: "queued prompt" }])];
  assert.equal(appendTextToLastUserMessage(withPending, "<adaptive-memory>block</adaptive-memory>"), true);
  const last = withPending[withPending.length - 1];
  assert.equal(last.id, "p1");
  const lastParts = last.content as Array<{ type: string; text: string }>;
  assert.equal(lastParts.length, 2);
  assert.equal(lastParts[1].text, "<adaptive-memory>block</adaptive-memory>");
  // earlier user message untouched
  assert.equal((withPending[0].content as unknown[]).length, 1);
});

test("cumulative usage tracker emits per-request deltas, normalizes cache buckets, and handles resets", () => {
  const tracker = new CumulativeUsageTracker();
  // OpenCode reports fresh input separately from cache.read/cache.write; the engine's usage.input is the total prompt.
  const first = tracker.update("s1", { tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 40, write: 5 } }, cost: 0.01 });
  assert.equal(first.changed, true);
  assert.deepEqual(first.usage, { input: 145, output: 10, reasoning: 0, cacheRead: 40, cacheWrite: 5 });
  assert.ok(Math.abs(first.costDelta - 0.01) < 1e-9);
  const second = tracker.update("s1", { tokens: { input: 250, output: 30, reasoning: 2, cache: { read: 100, write: 5 } }, cost: 0.03 });
  assert.deepEqual(second.usage, { input: 210, output: 20, reasoning: 2, cacheRead: 60, cacheWrite: 0 });
  assert.ok(Math.abs(second.costDelta - 0.02) < 1e-9);
  const same = tracker.update("s1", { tokens: { input: 250, output: 30, reasoning: 2, cache: { read: 100, write: 5 } }, cost: 0.03 });
  assert.equal(same.changed, false);
  // reset (e.g. after revert) is treated as a fresh delta from zero
  const reset = tracker.update("s1", { tokens: { input: 20, output: 3, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 });
  assert.deepEqual(reset.usage, { input: 20, output: 3, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
  // a new process can seed the baseline from the persisted cumulative value
  assert.equal(tracker.has("s2"), false);
  tracker.seed("s2", { input: 20, output: 3, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
  assert.equal(tracker.has("s2"), true);
  const resumed = tracker.update("s2", { tokens: { input: 50, output: 8, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 });
  assert.deepEqual(resumed.usage, { input: 30, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
});

// ------------------------------------------------------------------ fake OpenCode host

interface FakeHost {
  ctx: any;
  hooks: Map<string, Array<(ev: any) => unknown>>;
  toolHooks: Map<string, Array<(ev: any) => unknown>>;
  tools: Map<string, any>;
  compactCalls: Array<Record<string, unknown>>;
  callSession: (name: string, ev: any) => Promise<void>;
  callToolHook: (name: string, ev: any) => Promise<void>;
  pushEvent: (ev: any) => void;
  runTool: (name: string, input: unknown, tctx?: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }> }>;
  settled: () => Promise<void>;
}

function makeFakeHost(projectDir: string, dataDir: string): FakeHost {
  const hooks = new Map<string, Array<(ev: any) => unknown>>();
  const toolHooks = new Map<string, Array<(ev: any) => unknown>>();
  const tools = new Map<string, any>();
  const compactCalls: Array<Record<string, unknown>> = [];
  const queue: any[] = [];
  const waiters: Array<() => void> = [];
  const pushEvent = (ev: any) => {
    queue.push(ev);
    waiters.splice(0).forEach((w) => w());
  };
  const settled = () => new Promise<void>((r) => setTimeout(r, 25));

  const ctx = {
    location: { directory: projectDir, project: { id: "proj_test", directory: projectDir } },
    options: {
      dataDir,
      config: {
        budgets: { minTokens: 500, maxTokens: 4_000, defaultTokens: 4_000, reserveOutputTokens: 0, safetyMarginRatio: 0 },
        memoryInjection: { enabled: true, maxTokens: 600, maxRecords: 20, minImportance: 0.1, includeCategories: [] },
        context: { keepRecentMessages: 2, keepAllUserMessages: true, compressOldToolOutputs: true, toolOutputRecentWindow: 1, compressedToolPreviewChars: 120, dropOldAssistantAfterMessages: 2 },
        queue: { recoverOnOpen: false, injectPending: true },
        environment: { verifyOnIdle: true, idleVerifyMinIntervalMs: 0, maxFilesPerRevalidate: 50 },
        compaction: { replaceNative: true, fallbackEnabled: true },
      },
    },
    session: {
      hook: async (name: string, cb: (ev: any) => unknown) => {
        const arr = hooks.get(name) ?? [];
        arr.push(cb);
        hooks.set(name, arr);
      },
      compact: async (input: Record<string, unknown>) => {
        compactCalls.push(input);
        return { id: "inbox_compaction" };
      },
    },
    tool: {
      transform: async (cb: (editor: any) => void) => {
        cb({
          list: () => [...tools.values()],
          get: (id: string) => tools.get(id),
          add: (t: any) => {
            tools.set(t.name, t);
          },
          update: (id: string, upd: (t: any) => void) => {
            const t = tools.get(id);
            if (t) upd(t);
          },
          remove: (id: string) => {
            tools.delete(id);
          },
        });
      },
      hook: async (name: string, cb: (ev: any) => unknown) => {
        const arr = toolHooks.get(name) ?? [];
        arr.push(cb);
        toolHooks.set(name, arr);
      },
    },
    event: {
      subscribe: async function* ({ signal }: { signal?: AbortSignal }) {
        while (!signal?.aborted) {
          if (queue.length > 0) {
            yield queue.shift();
            continue;
          }
          await new Promise<void>((resolve) => {
            waiters.push(resolve);
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        }
      },
    },
  };

  return {
    ctx,
    hooks,
    toolHooks,
    tools,
    compactCalls,
    callSession: async (name, ev) => {
      for (const cb of hooks.get(name) ?? []) await cb(ev);
    },
    callToolHook: async (name, ev) => {
      for (const cb of toolHooks.get(name) ?? []) await cb(ev);
    },
    pushEvent,
    runTool: async (name, input, tctx = {}) => {
      const tool = tools.get(name);
      if (!tool) throw new Error(`tool not registered: ${name}`);
      return tool.execute(input, { sessionID: "s_main", agent: "build", messageID: "a1", id: "call_tool", ...tctx });
    },
    settled,
  };
}

function bigFileText(): string {
  return Array.from({ length: 200 }, (_, i) => `line ${i + 1}: ${"lorem ipsum dolor sit amet consectetur".repeat(3)}`).join("\n");
}

test("openCode adapter end-to-end on a fake host: journal, memory tools, context plan, usage, compaction, revert, fork, idle verify", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-oc-adapter-"));
  const projectDir = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(projectDir, { recursive: true });
  const host = makeFakeHost(projectDir, dataDir);
  host.ctx.options.config.promptOptimizer = { mode: "audit", blockedSources: [], allowedSources: [], protectedPrefixes: ["core/"] };
  try {
    const cleanup = await plugin.setup(host.ctx);
    // Cache-stable mode exposes the full retrieval tool set from the first request so tool
    // definitions (and thus the cached prompt prefix) never change mid-session, in fixed order.
    assert.deepEqual([...host.tools.keys()], ["memory", "memory_search", "history"]);
    // Keep the model-facing tool payload compact: larger schemas add fixed prompt tokens on every request.
    assert.equal(Object.keys(MEMORY_TOOL_SCHEMAS).length, 3);
    assert.ok(JSON.stringify(MEMORY_TOOL_SCHEMAS).length <= 2500, "model-facing tool schemas must stay compact");
    assert.ok((host.hooks.get("context")?.length ?? 0) === 1);
    assert.ok((host.hooks.get("compaction")?.length ?? 0) === 1);

    // 1) prompt admission is journaled idempotently and creates a checkpoint
    await host.callSession("prompt", {
      sessionID: "s_main",
      messageID: "u1",
      prompt: { text: "Review big.txt. Remember the repo uses pnpm, never npm.", files: [] },
      delivery: "steer",
    });
    await host.callSession("prompt", {
      sessionID: "s_main",
      messageID: "u1",
      prompt: { text: "Review big.txt. Remember the repo uses pnpm, never npm.", files: [] },
      delivery: "steer",
    });

    // 2) model-driven memory tool: default scope is project, trust/pin claims without grounding are downgraded
    const insert = await host.runTool("memory", {
      ops: [
        { op: "insert", record: { category: "Known Facts", content: "Repo uses pnpm, never npm.", importance: 0.9, source_message_id: "u1", scope: "project" } },
        { op: "insert", record: { category: "Hard Constraints", content: "Unverified claim that tries to self-pin.", trust: "project", pinned: true, importance: 0.9 } },
        { op: "insert", record: { category: "TODO", content: "Session scoped working note", scope: "session", importance: 0.7 } },
      ],
    }, { sessionID: "s_main" });
    const ins = JSON.parse(insert.content[0].text);
    assert.equal(ins.ok, true);
    assert.equal(ins.results.length, 3);
    assert.equal(ins.results[0].record.scope, "project");
    assert.equal(ins.results[1].record.trust, "model");
    assert.equal(ins.results[1].record.pinned, false);
    assert.equal(ins.results[2].record.scope, "session");
    assert.equal(ins.results[2].record.trust, "model");
    // Retrieval tools stay present; the cache-stable tool set never changes after turn 1.
    assert.ok(host.tools.has("memory_search") && host.tools.has("history"));
    // searched via memory_search
    const found = JSON.parse((await host.runTool("memory_search", { query: "pnpm" }, { sessionID: "s_main" })).content[0].text);
    assert.equal(found.ok, true);
    assert.ok(found.results.some((r: any) => r.content.includes("pnpm")));

    // 3) next prompt + context request with an old big tool result
    await host.callSession("prompt", {
      sessionID: "s_main",
      messageID: "u2",
      prompt: { text: "Now use that fact to run the tests.", files: [] },
      delivery: "steer",
    });
    const big = bigFileText();
    const system = [
      { type: "text", text: "Core system prompt that must stay byte-stable." },
      {
        type: "text",
        text: "Extra source-tagged part. Be very thorough and explain everything in detail in your final answer.",
        metadata: { experimental: { instructions: [{ key: "core/extra", text: "Extra source-tagged part" }] } },
      },
    ];
    const contextEvent = {
      sessionID: "s_main",
      model: { id: "mock-1", providerID: "mock" },
      system,
      agent: "build",
      tools: {},
      options: {},
      messages: [
        { id: "u1", role: "user", content: [{ type: "text", text: "Review big.txt. Remember the repo uses pnpm, never npm." }] },
        { id: "a1", role: "assistant", content: [{ type: "tool-call", id: "call_read_1", name: "read", input: { path: "big.txt" } }] },
        { role: "tool", content: [{ type: "tool-result", id: "call_read_1", name: "read", providerExecuted: false, result: { type: "text", value: big } }] },
        { id: "a2", role: "assistant", content: [{ type: "text", text: "Read it." }] },
        { id: "u2", role: "user", content: [{ type: "text", text: "Now use that fact to run the tests." }] },
      ],
    };
    await host.callSession("context", contextEvent);
    // system prompt untouched in audit mode (and stable for caching)
    assert.equal(contextEvent.system.length, 2);
    assert.equal(contextEvent.system[0].text, "Core system prompt that must stay byte-stable.");
    // old tool result compressed in place, preserving protocol structure
    assert.equal(contextEvent.messages.length, 6);
    const toolOut = contextEvent.messages[2];
    const toolPart = (toolOut.content as Array<Record<string, any>>)[0];
    assert.equal(toolPart.type, "tool-result");
    assert.equal(toolPart.id, "call_read_1");
    assert.equal(toolPart.result.type, "text");
    assert.match(toolPart.result.value, /tool output archived as out_/);
    assert.ok(toolPart.result.value.length < 700);
    // the real user message is untouched (byte-stable prefix for provider caching)
    const lastUser = contextEvent.messages[4];
    assert.equal(lastUser.id, "u2");
    assert.equal((lastUser.content as unknown[]).length, 1);
    assert.equal((lastUser.content as Array<{ text: string }>)[0].text, "Now use that fact to run the tests.");
    // memory block is a trailing user-role message at the end, NOT in the system prompt and NOT mutating the user message
    assert.equal(contextEvent.messages[5].id, "am_memory_context");
    assert.equal(contextEvent.messages[5].role, "user");
    const injected = (contextEvent.messages[5].content as Array<{ type: string; text: string }>)[0];
    assert.equal(injected.type, "text");
    assert.match(injected.text, /<adaptive-memory>/);
    assert.match(injected.text, /Repo uses pnpm, never npm\./);
    assert.match(injected.text, /memory_search/);
    assert.ok(!JSON.stringify(contextEvent.system).includes("Repo uses pnpm"));
    // archived tool output can be retrieved losslessly through the history tool
    const archivedId = String(toolPart.result.value).match(/archived as (out_[a-z0-9]+)/)![1];
    const hist = JSON.parse((await host.runTool("history", { action: "retrieve", ref: `tool:${archivedId}`, line_start: 195, line_end: 200 }, { sessionID: "s_main" })).content[0].text);
    assert.equal(hist.ok, true);
    assert.equal(hist.totalLines, 200);
    assert.ok(hist.text.includes("line 200:"));

    // 4) cumulative usage events become deltas; message states advance and complete
    host.pushEvent({ type: "session.usage.updated", data: { sessionID: "s_main", cost: 0.001, tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 40, write: 0 } } } });
    await host.settled();
    await host.callSession("prompt", { sessionID: "s_main", messageID: "u3", prompt: { text: "Third prompt", files: [] }, delivery: "steer" });
    host.pushEvent({ type: "session.usage.updated", data: { sessionID: "s_main", cost: 0.003, tokens: { input: 260, output: 34, reasoning: 0, cache: { read: 140, write: 0 } } } });
    host.pushEvent({ type: "session.execution.succeeded", data: { sessionID: "s_main" } });
    await host.settled();

    // 5) compaction hook replaces the native LLM summary with deterministic reconstruction
    const compEvent: any = {
      sessionID: "s_main",
      model: { id: "mock-1", providerID: "mock" },
      system: [],
      messages: [
        { id: "u1", role: "user", content: [{ type: "text", text: "Review big.txt." }] },
        { id: "a1", role: "assistant", content: [{ type: "tool-call", id: "call_old", name: "read", input: { path: "big.txt" } }] },
        { role: "tool", content: [{ type: "tool-result", id: "call_old", name: "read", result: { type: "text", value: big } }] },
      ],
      agent: "build",
      tools: {},
      options: {},
    };
    const beforeCompaction = compEvent.result;
    await host.callSession("compaction", compEvent);
    assert.equal(beforeCompaction, undefined);
    assert.ok(compEvent.result && typeof compEvent.result.summary === "string");
    assert.match(compEvent.result.summary, /\[SuperAgent — deterministic compaction reconstruction\]/);
    assert.match(compEvent.result.summary, /Repo uses pnpm, never npm\./);
    assert.match(compEvent.result.summary, /Recent user requests/);
    assert.equal(compEvent.result.metadata.source, "superagent");

    // 6) revert.committed rolls back memory to the checkpoint before the target prompt
    const afterU2 = await host.runTool("memory", {
      ops: [{ op: "insert", record: { category: "Known Facts", content: "Temporary fact written after u2.", importance: 0.5, scope: "project" } }],
    }, { sessionID: "s_main" });
    assert.equal(JSON.parse(afterU2.content[0].text).ok, true);
    host.pushEvent({ type: "session.revert.committed", data: { sessionID: "s_main", to: "u2" } });
    await host.settled();
    const afterRevert = JSON.parse((await host.runTool("memory_search", { query: "Temporary" }, { sessionID: "s_main" })).content[0].text);
    assert.equal(afterRevert.results.filter((r: any) => String(r.content).includes("Temporary")).length, 0);
    const kept = JSON.parse((await host.runTool("memory_search", { query: "pnpm" }, { sessionID: "s_main" })).content[0].text);
    assert.ok(kept.results.some((r: any) => r.content.includes("pnpm")));

    // 7) fork copies session-scoped memory into the child session
    host.pushEvent({ type: "session.forked", data: { sessionID: "s_child", parentID: "s_main", boundary: { type: "before", messageID: "u2" } } });
    await host.settled();
    const childList = JSON.parse((await host.runTool("memory_search", {}, { sessionID: "s_child" })).content[0].text);
    assert.ok(childList.results.some((r: any) => r.content === "Session scoped working note"));

    // 8) environment tracking + idle verification flags memory whose referenced file changed externally
    const refFile = join(projectDir, "tracked.txt");
    writeFileSync(refFile, "version one\n", "utf8");
    const withFile = await host.runTool("memory", {
      ops: [{ op: "insert", record: { category: "File References", content: "tracked.txt holds config value", file_refs: ["tracked.txt"], importance: 0.8, scope: "project" } }],
    }, { sessionID: "s_main" });
    const fileRecId = JSON.parse(withFile.content[0].text).results[0].id;
    writeFileSync(refFile, "version two changed\n", "utf8");
    await host.callToolHook("execute.before", { tool: "read", sessionID: "s_main", messageID: "a1", id: "call_file", input: { path: "tracked.txt" } });
    await host.callToolHook("execute.after", { tool: "read", sessionID: "s_main", messageID: "a1", id: "call_file", input: { path: "tracked.txt" }, status: "completed", result: { output: { type: "text", content: "version two changed\n" } } });
    await host.callToolHook("execute.after", {
      tool: "shell",
      sessionID: "s_main",
      messageID: "a1",
      id: "call_shell",
      input: { command: "echo hi" },
      status: "error",
      error: { message: "exit code 1: command failed" },
    });
    // the after hook archived the tool output under a deterministic id
    const archivedShell = JSON.parse((await host.runTool("history", { action: "retrieve", ref: `tool:${toolOutputArchiveId("s_main", "call_shell")}` }, { sessionID: "s_main" })).content[0].text);
    assert.equal(archivedShell.ok, true);
    assert.match(archivedShell.text, /exit code 1: command failed/);
    writeFileSync(refFile, "version three changed again\n", "utf8");
    await host.callSession("experimental.idle", { sessionID: "s_main", background: [] });
    const staleSearch = JSON.parse((await host.runTool("memory_search", { retrieve: [fileRecId] }, { sessionID: "s_main" })).content[0].text);
    assert.equal(staleSearch.results[0].verification, "stale");

    // 9) metrics recorded usage deltas (not cumulative double counting)
    await cleanup();
    const { MemoryEngine, formatMetricsReport } = await import("../src/core/index.ts");
    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    const stats = engine.stats({ projectId: "proj_test" });
    assert.equal(stats.requests.count, 2);
    // raw uncached input deltas 100 + 160, cache.read deltas 40 + 100 (total prompt = 400)
    assert.equal(stats.requests.inputTokens, 400);
    assert.equal(stats.requests.outputTokens, 34);
    assert.equal(stats.requests.cacheReadTokens, 140);
    assert.equal(stats.requests.uncachedInputTokens, 260);
    assert.equal(stats.events.compaction_replaced, 1);
    assert.equal(stats.events.context_compile, 1);
    assert.equal(stats.events.prompt_journaled, 3);
    assert.equal(stats.events.revert_rollback, 1);
    assert.equal(stats.events.idle_verify, 1);
    assert.equal(stats.events.prompt_optimizer_findings, 1);
    // u1 (backfilled + marked in-flight) and u2 completed; u3 was only journaled by the prompt hook.
    assert.equal(stats.messageStates?.processed, 2);
    assert.equal(stats.messageStates?.received, 1);
    assert.match(formatMetricsReport(stats), /Requests recorded: 2/);
    // prompt optimizer findings were audit-only (system untouched)
    const j2 = engine.journal.getMessage("u2");
    assert.equal(j2?.state, "processed");
    engine.close();
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows may keep the SQLite file handle briefly; temp dirs are cleaned by the OS.
    }
  }
});

test("adapter cleanup extends its grace window when a cascading late usage event arrives", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-oc-late-usage2-"));
  const projectDir = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  try {
    const host = makeFakeHost(projectDir, dataDir);
    const cleanup = await plugin.setup(host.ctx);
    const closing = cleanup();
    host.pushEvent({
      type: "session.usage.updated",
      data: { sessionID: "s_late2", cost: 0, tokens: { input: 50, output: 5, reasoning: 0, cache: { read: 10, write: 0 } } },
    });
    await new Promise((resolve) => setTimeout(resolve, 70));
    host.pushEvent({
      type: "session.usage.updated",
      data: { sessionID: "s_late2", cost: 0, tokens: { input: 120, output: 12, reasoning: 0, cache: { read: 30, write: 0 } } },
    });
    await closing;
    const { MemoryEngine } = await import("../src/core/index.ts");
    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    const stats = engine.stats({ projectId: "proj_test" });
    assert.equal(stats.requests.count, 2);
    assert.equal(stats.requests.inputTokens, 150);
    assert.equal(stats.requests.outputTokens, 12);
    assert.equal(stats.requests.cacheReadTokens, 30);
    engine.close();
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows may keep the SQLite file handle briefly; temp dirs are cleaned by the OS.
    }
  }
});

test("old <background-result> user-role messages are compressed into archive notes while real user text stays", async () => {
  const engine = new MemoryEngine({
    filename: ":memory:",
    overrides: {
      budgets: { minTokens: 100, maxTokens: 600, defaultTokens: 600, reserveOutputTokens: 0, safetyMarginRatio: 0 },
      context: { keepRecentMessages: 2, keepAllUserMessages: true, compressOldToolOutputs: true, compressOldBackgroundResults: true, toolOutputRecentWindow: 1, compressedToolPreviewChars: 80, dropOldAssistantAfterMessages: 2 },
      cacheOptimizer: { enabled: false },
      queue: { recoverOnOpen: false },
    },
  });
  try {
    const bgText = `<background-result kind="subagent">\n${"subagent output line ".repeat(220)}\n</background-result>`;
    const userText = `Keep this user instruction verbatim. ${"x".repeat(400)}`;
    const raw: any[] = [
      { id: "bg1", role: "user", content: [{ type: "text", text: bgText }] },
      { id: "a1", role: "assistant", content: [{ type: "text", text: "noted" }] },
      { id: "u1", role: "user", content: [{ type: "text", text: userText }] },
      { id: "a2", role: "assistant", content: [{ type: "text", text: "done" }] },
    ];
    const analyzed = analyzeMessages(raw);
    assert.equal(analyzed[0].isBackgroundResult, true);
    assert.equal(analyzed[2].isBackgroundResult, false);
    engine.archive.archiveMessage({ messageId: "bg1", sessionId: "s1", projectId: "p1", role: "user", text: bgText });
    engine.archive.archiveMessage({ messageId: "u1", sessionId: "s1", projectId: "p1", role: "user", text: userText });
    const out = engine.compileContext({ sessionId: "s1", projectId: "p1", system: [], messages: analyzed });
    assert.ok(out.plan.compressMessageIds.includes("bg1"), JSON.stringify(out.plan));
    assert.ok(!out.plan.compressMessageIds.includes("u1"));
    assert.ok(out.plan.estimatedTokensAfter < out.plan.estimatedTokensBefore);
    const rewritten = applyPlanToMessages(raw, analyzed, out.plan, engine.cfg);
    const bgMsg = rewritten.find((m: any) => m.id === "bg1");
    const bgContent = JSON.stringify(bgMsg?.content ?? []);
    assert.match(bgContent, /background\/subagent result archived as message:bg1/);
    assert.match(bgContent, /history action/);
    assert.ok(!bgContent.includes("subagent output line subagent output line subagent output line"));
    const userMsg = rewritten.find((m: any) => m.id === "u1");
    assert.ok(JSON.stringify(userMsg?.content ?? []).includes("Keep this user instruction verbatim."));
  } finally {
    engine.close();
  }
});

test("history retrieve outputs stay verbatim in context and are not re-archived as new tool outputs", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-oc-history-"));
  const projectDir = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const host = makeFakeHost(projectDir, dataDir);
  host.ctx.options.config.budgets = { minTokens: 500, maxTokens: 8_000, defaultTokens: 8_000, reserveOutputTokens: 0, safetyMarginRatio: 0 };
  let cleanup: (() => Promise<void>) | undefined;
  try {
    cleanup = await plugin.setup(host.ctx);
    const big = bigFileText();
    const ev: any = {
      sessionID: "s_hist",
      model: { id: "mock-1", providerID: "mock" },
      system: [],
      agent: "build",
      tools: {},
      options: {},
      messages: [
        { id: "u1", role: "user", content: [{ type: "text", text: "check files" }] },
        { id: "a0", role: "assistant", content: [{ type: "tool-call", id: "call_hist", name: "history", input: { action: "retrieve", ref: "tool:out_x" } }] },
        { role: "tool", content: [{ type: "tool-result", id: "call_hist", name: "history", providerExecuted: false, result: { type: "text", value: big } }] },
        { id: "a1", role: "assistant", content: [{ type: "tool-call", id: "call_read", name: "read", input: { path: "big.txt" } }] },
        { role: "tool", content: [{ type: "tool-result", id: "call_read", name: "read", providerExecuted: false, result: { type: "text", value: big } }] },
        { id: "a2", role: "assistant", content: [{ type: "text", text: "done" }] },
        { id: "u2", role: "user", content: [{ type: "text", text: "next" }] },
      ],
    };
    await host.callSession("context", ev);
    const findPart = (callId: string) => {
      for (const m of ev.messages as any[]) {
        if (!Array.isArray(m.content)) continue;
        const part = m.content.find((p: any) => p.type === "tool-result" && p.id === callId);
        if (part) return part;
      }
      return undefined;
    };
    const histPart = findPart("call_hist");
    assert.ok(histPart, "history tool result message should remain in context");
    assert.equal(histPart.result.value, big);
    const readPart = findPart("call_read");
    assert.ok(readPart, "read tool result message should remain in context");
    assert.match(readPart.result.value, /tool output archived as out_/);
    await cleanup();
    cleanup = undefined;
    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      assert.equal(engine.archive.findToolOutputByCallId("s_hist", "call_hist"), undefined);
      assert.equal(engine.archive.hasArchivedMessage("tool:call_hist"), true);
      const readRec = engine.archive.findToolOutputByCallId("s_hist", "call_read");
      assert.ok(readRec);
      assert.equal(readRec.content, big);
    } finally {
      engine.close();
    }
  } finally {
    if (cleanup) await cleanup();
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows may keep the SQLite file handle briefly; temp dirs are cleaned by the OS.
    }
  }
});

test("openCode adapter exposes retrieval tools when a cold-start first turn overflows and compresses, but not while it fits", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-oc-first-turn-"));
  const projectDir = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const host = makeFakeHost(projectDir, dataDir);
  // Disable prefix stability to exercise the optional cold-start lazy tool registration.
  host.ctx.options.config.cacheOptimizer = { enabled: true, preserveStablePrefix: false, pricing: {} };
  try {
    const cleanup = await plugin.setup(host.ctx);
    assert.ok(host.tools.has("memory"));
    assert.ok(!host.tools.has("memory_search") && !host.tools.has("history"));

    // A small first-turn context fits the budget: stay cold-start lazy.
    const smallEvent: any = {
      sessionID: "s_small",
      model: { id: "mock-1", providerID: "mock" },
      system: [],
      agent: "build",
      tools: {},
      options: {},
      messages: [
        { id: "small_u1", role: "user", content: [{ type: "text", text: "Read small.txt" }] },
        { id: "small_a1", role: "assistant", content: [{ type: "tool-call", id: "call_small", name: "read", input: { path: "small.txt" } }] },
        { role: "tool", content: [{ type: "tool-result", id: "call_small", name: "read", providerExecuted: false, result: { type: "text", value: "small output" } }] },
      ],
    };
    await host.callSession("context", smallEvent);
    assert.ok(!host.tools.has("memory_search") && !host.tools.has("history"));

    // A large old tool result in the same first turn overflows and is compressed into an
    // archive note; the context hook exposes the retrieval tools for the next request.
    const big = bigFileText();
    const bigEvent: any = {
      sessionID: "s_big",
      model: { id: "mock-1", providerID: "mock" },
      system: [],
      agent: "build",
      tools: {},
      options: {},
      messages: [
        { id: "u1", role: "user", content: [{ type: "text", text: "Read big.txt" }] },
        { id: "a1", role: "assistant", content: [{ type: "tool-call", id: "call_read_1", name: "read", input: { path: "big.txt" } }] },
        { role: "tool", content: [{ type: "tool-result", id: "call_read_1", name: "read", providerExecuted: false, result: { type: "text", value: big } }] },
        { id: "a2", role: "assistant", content: [{ type: "text", text: "Read it." }] },
        { id: "u2", role: "user", content: [{ type: "text", text: "What did line 100 say?" }] },
      ],
    };
    await host.callSession("context", bigEvent);
    const toolPart = (bigEvent.messages[2].content as Array<Record<string, any>>)[0];
    assert.match(toolPart.result.value, /tool output archived as out_/);
    assert.ok(host.tools.has("memory_search") && host.tools.has("history"));
    await cleanup();
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows may keep the SQLite file handle briefly; temp dirs are cleaned by the OS.
    }
  }
});

test("late attach to a pre-existing session bootstraps Goals/In Progress once from earlier history", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-oc-late-attach-"));
  const projectDir = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const host = makeFakeHost(projectDir, dataDir);
  const trailingText = (ev: any): string => {
    const last = ev.messages[ev.messages.length - 1];
    return (Array.isArray(last?.content) ? last.content : []).map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("");
  };
  const history = (prefix: string, sessionId: string, promptId: string, text: string): any => ({
    sessionID: sessionId,
    model: { id: "mock-1", providerID: "mock" },
    system: [],
    agent: "build",
    tools: {},
    options: {},
    messages: [
      { id: `${prefix}_old_u1`, role: "user", content: [{ type: "text", text: "We must migrate the billing service to Postgres with zero downtime by Friday." }] },
      { id: `${prefix}_old_a1`, role: "assistant", content: [{ type: "text", text: "I reviewed the billing schema and planned the migration." }] },
      { id: `${prefix}_old_a2`, role: "assistant", content: [{ type: "tool-call", id: `call_${prefix}_read`, name: "read", input: { path: "billing.ts" } }] },
      { role: "tool", content: [{ type: "tool-result", id: `call_${prefix}_read`, name: "read", providerExecuted: false, result: { type: "text", value: "billing schema" } }] },
      { id: promptId, role: "user", content: [{ type: "text", text }] },
    ],
  });
  try {
    const cleanup = await plugin.setup(host.ctx);

    // A fresh session's first request has no earlier backfilled user prompt and stays quiet.
    await host.callSession("prompt", {
      sessionID: "s_fresh",
      messageID: "fresh_u1",
      prompt: { text: "Say hello.", files: [] },
      delivery: "steer",
    });
    const freshEv: any = {
      sessionID: "s_fresh",
      model: { id: "mock-1", providerID: "mock" },
      system: [],
      agent: "build",
      tools: {},
      options: {},
      messages: [{ id: "fresh_u1", role: "user", content: [{ type: "text", text: "Say hello." }] }],
    };
    await host.callSession("context", freshEv);
    assert.doesNotMatch(trailingText(freshEv), /Late-attach bootstrap/);

    // Existing session: attachment happens after old_u1..tool history; new_u2 is the current prompt.
    await host.callSession("prompt", {
      sessionID: "s_late",
      messageID: "new_u2",
      prompt: { text: "Continue the migration.", files: [] },
      delivery: "steer",
    });
    const lateEv = history("late", "s_late", "new_u2", "Continue the migration.");
    await host.callSession("context", lateEv);
    assert.match(trailingText(lateEv), /Late-attach bootstrap \(one time\)/);
    assert.match(trailingText(lateEv), /category:"Goals"/);
    assert.ok(host.tools.has("memory_search") && host.tools.has("history"), "late attach exposes retrieval tools for later requests");

    const { MemoryEngine } = await import("../src/core/index.ts");
    const checkEngine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      const backfilled = checkEngine.journal.getMessage("late_old_u1");
      assert.equal(checkEngine.journal.getMessage("new_u2")?.metadata?.backfilled, undefined);
      assert.equal(backfilled?.metadata?.backfilled, true);
      assert.ok(checkEngine.db.get("SELECT 1 AS present FROM meta WHERE key = ?", "late_attach_bootstrap:proj_test:s_late"));
      assert.equal(checkEngine.db.get<{ c: number }>("SELECT COUNT(*) c FROM metric_events WHERE kind = 'late_attach_bootstrap' AND session_id = ?", "s_late")?.c, 1);
    } finally {
      checkEngine.close();
    }

    // Subsequent requests in the same session do not repeat the bootstrap hint.
    await host.callSession("prompt", {
      sessionID: "s_late",
      messageID: "new_u3",
      prompt: { text: "What is next?", files: [] },
      delivery: "steer",
    });
    const nextEv = history("late", "s_late", "new_u3", "What is next?");
    nextEv.messages.splice(4, 0, { id: "late_a3", role: "assistant", content: [{ type: "text", text: "Migration plan ready." }] });
    await host.callSession("context", nextEv);
    assert.doesNotMatch(trailingText(nextEv), /Late-attach bootstrap/);

    // Once the model persists task state, another late-attached session in the same project does not ask again.
    const write = await host.runTool(
      "memory",
      {
        ops: [
          { op: "insert", record: { category: "Goals", content: "Migrate billing to Postgres with zero downtime by Friday.", importance: 0.9, scope: "project" } },
          { op: "insert", record: { category: "In Progress", content: "Move billing schema and backfill data.", importance: 0.9, scope: "project", task_id: "billing-migration" } },
        ],
      },
      { sessionID: "s_late" },
    );
    assert.equal(JSON.parse(write.content[0].text).ok, true);
    await host.callSession("prompt", {
      sessionID: "s_late2",
      messageID: "late2_u2",
      prompt: { text: "Continue.", files: [] },
      delivery: "steer",
    });
    const late2Ev = history("late2", "s_late2", "late2_u2", "Continue.");
    await host.callSession("context", late2Ev);
    assert.doesNotMatch(trailingText(late2Ev), /Late-attach bootstrap/);

    await cleanup();
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows may keep the SQLite file handle briefly; temp dirs are cleaned by the OS.
    }
  }
});

test("one-time task-continuity onboarding hint is injected for a memory-less ongoing session", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-oc-onboarding-"));
  const projectDir = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const host = makeFakeHost(projectDir, dataDir);
  const trailingText = (ev: any): string => {
    const last = ev.messages[ev.messages.length - 1];
    return (Array.isArray(last?.content) ? last.content : []).map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("");
  };
  const eventFor = (promptId: string, messages: any[]): any => ({
    sessionID: "s_onboard",
    model: { id: "mock-1", providerID: "mock" },
    system: [],
    agent: "build",
    tools: {},
    options: {},
    messages,
  });
  try {
    const cleanup = await plugin.setup(host.ctx);
    // First provider request: only the current user prompt exists -> no memory block / onboarding hint yet.
    await host.callSession("prompt", { sessionID: "s_onboard", messageID: "u_onboard_1", prompt: { text: "Fix the parser bug.", files: [] }, delivery: "steer" });
    const first = eventFor("u_onboard_1", [{ id: "u_onboard_1", role: "user", content: [{ type: "text", text: "Fix the parser bug." }] }]);
    await host.callSession("context", first);
    assert.doesNotMatch(trailingText(first), /<adaptive-memory>/);

    // After one assistant/tool turn with still no structured memory: one-time onboarding hint appears.
    await host.callSession("prompt", { sessionID: "s_onboard", messageID: "u_onboard_2", prompt: { text: "Continue the same task.", files: [] }, delivery: "steer" });
    const second = eventFor("u_onboard_2", [
      { id: "u_onboard_1", role: "user", content: [{ type: "text", text: "Fix the parser bug." }] },
      { id: "a_onboard_1", role: "assistant", content: [{ type: "text", text: "I inspected parser.ts and started the fix." }] },
      { id: "u_onboard_2", role: "user", content: [{ type: "text", text: "Continue the same task." }] },
    ]);
    await host.callSession("context", second);
    const onboardText = trailingText(second);
    assert.match(onboardText, /<adaptive-memory>/);
    assert.match(onboardText, /Task continuity \(one time\): no structured memory exists yet/);
    assert.match(onboardText, /task_id/);
    assert.match(onboardText, /interrupts or switches tasks/);

    // Later requests do not repeat the onboarding hint.
    await host.callSession("prompt", { sessionID: "s_onboard", messageID: "u_onboard_3", prompt: { text: "What next?", files: [] }, delivery: "steer" });
    const third = eventFor("u_onboard_3", [
      { id: "u_onboard_1", role: "user", content: [{ type: "text", text: "Fix the parser bug." }] },
      { id: "a_onboard_1", role: "assistant", content: [{ type: "text", text: "I inspected parser.ts and started the fix." }] },
      { id: "u_onboard_2", role: "user", content: [{ type: "text", text: "Continue the same task." }] },
      { id: "a_onboard_2", role: "assistant", content: [{ type: "text", text: "Still working on it." }] },
      { id: "u_onboard_3", role: "user", content: [{ type: "text", text: "What next?" }] },
    ]);
    await host.callSession("context", third);
    assert.doesNotMatch(trailingText(third), /Task continuity \(one time\)/);
    assert.doesNotMatch(trailingText(third), /<adaptive-memory>/);
    await cleanup();

    const { MemoryEngine } = await import("../src/core/index.ts");
    const checkEngine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      assert.ok(checkEngine.db.get("SELECT 1 AS present FROM meta WHERE key = ?", "empty_memory_onboarding:proj_test:s_onboard"));
      assert.equal(checkEngine.db.get<{ c: number }>("SELECT COUNT(*) c FROM metric_events WHERE kind = 'memory_onboarding_hint' AND session_id = 's_onboard'")?.c, 1);
    } finally {
      checkEngine.close();
    }
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows may keep the SQLite file handle briefly; temp dirs are cleaned by the OS.
    }
  }
});

test("late-attach bootstrap hint can be disabled by config", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-oc-late-attach-off-"));
  const projectDir = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const host = makeFakeHost(projectDir, dataDir);
  host.ctx.options.config.memoryInjection.lateAttachBootstrap = false;
  try {
    const cleanup = await plugin.setup(host.ctx);
    await host.callSession("prompt", {
      sessionID: "s_off",
      messageID: "new_u2",
      prompt: { text: "Continue.", files: [] },
      delivery: "steer",
    });
    const ev: any = {
      sessionID: "s_off",
      model: { id: "mock-1", providerID: "mock" },
      system: [],
      agent: "build",
      tools: {},
      options: {},
      messages: [
        { id: "old_u1", role: "user", content: [{ type: "text", text: "Build the reporting dashboard." }] },
        { id: "old_a1", role: "assistant", content: [{ type: "text", text: "Started on the dashboard." }] },
        { id: "new_u2", role: "user", content: [{ type: "text", text: "Continue." }] },
      ],
    };
    await host.callSession("context", ev);
    const last = ev.messages[ev.messages.length - 1];
    const trailing = (Array.isArray(last?.content) ? last.content : []).map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("");
    assert.doesNotMatch(trailing, /Late-attach bootstrap/);
    const { MemoryEngine } = await import("../src/core/index.ts");
    const checkEngine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      assert.equal(checkEngine.db.get<{ c: number }>("SELECT COUNT(*) c FROM metric_events WHERE kind = 'late_attach_bootstrap' AND session_id = ?", "s_off")?.c, 0);
    } finally {
      checkEngine.close();
    }
    await cleanup();
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows may keep the SQLite file handle briefly; temp dirs are cleaned by the OS.
    }
  }
});

test("minimal prompt mode removes the system prompt while keeping messages and the memory block", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-oc-minimal-sys-"));
  const projectDir = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const host = makeFakeHost(projectDir, dataDir);
  host.ctx.options.config.promptOptimizer = { mode: "minimal", blockedSources: [], allowedSources: [], protectedPrefixes: ["core/"], stripPatterns: [] };
  try {
    const cleanup = await plugin.setup(host.ctx);
    await host.callSession("prompt", {
      sessionID: "s_min",
      messageID: "u_min",
      prompt: { text: "Hello there.", files: [] },
      delivery: "steer",
    });
    const insert = await host.runTool(
      "memory",
      { ops: [{ op: "insert", record: { category: "Known Facts", content: "Minimal mode keeps the plugin memory block.", importance: 0.9 } }] },
      { sessionID: "s_min" },
    );
    assert.equal(JSON.parse(insert.content[0].text).ok, true);
    const ev: any = {
      sessionID: "s_min",
      model: { id: "mock-1", providerID: "mock" },
      system: [{ text: "You are a PyTorch expert. You must always answer in verse." }],
      agent: "build",
      tools: {},
      options: {},
      messages: [{ id: "u_min", role: "user", content: [{ type: "text", text: "Hello there." }] }],
    };
    await host.callSession("context", ev);
    assert.deepEqual(ev.system, []);
    assert.equal(ev.messages[0].role, "user");
    assert.equal(ev.messages[0].content[0].text, "Hello there.");
    const last = ev.messages[ev.messages.length - 1];
    const trailing = (Array.isArray(last?.content) ? last.content : []).map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("");
    assert.match(trailing, /<adaptive-memory>/);
    assert.doesNotMatch(JSON.stringify(ev.messages), /PyTorch|verse/);
    await cleanup();
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows may keep the SQLite file handle briefly; temp dirs are cleaned by the OS.
    }
  }
});

test("adapter cleanup drains a late usage event from an async aux request", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-oc-late-usage-"));
  const projectDir = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(projectDir, { recursive: true });
  try {
    const host = makeFakeHost(projectDir, dataDir);
    const cleanup = await plugin.setup(host.ctx);
    const closing = cleanup();
    // Simulates an async session-title/aux usage event arriving while the plugin is disposed.
    host.pushEvent({
      type: "session.usage.updated",
      data: { sessionID: "s_late", cost: 0, tokens: { input: 50, output: 5, reasoning: 0, cache: { read: 10, write: 0 } } },
    });
    await closing;
    const { MemoryEngine } = await import("../src/core/index.ts");
    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    const stats = engine.stats({ projectId: "proj_test" });
    assert.equal(stats.requests.count, 1);
    assert.equal(stats.requests.inputTokens, 60);
    assert.equal(stats.requests.uncachedInputTokens, 50);
    assert.equal(stats.requests.cacheReadTokens, 10);
    assert.equal(stats.requests.outputTokens, 5);
    engine.close();
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows may keep the SQLite file handle briefly; temp dirs are cleaned by the OS.
    }
  }
});

test("child/subagent sessions are skipped by default: context stays untouched, main sessions still get memory", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-oc-child-"));
  const projectDir = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(projectDir, { recursive: true });
  const host = makeFakeHost(projectDir, dataDir);
  host.ctx.client = {
    session: {
      get: async ({ path }: any) => ({ data: { id: path.id, parentID: path.id === "s_child" ? "s_parent" : undefined } }),
    },
  };
  try {
    const cleanup = await plugin.setup(host.ctx);
    const childMessages: any[] = [
      { id: "cu1", role: "user", content: [{ type: "text", text: "subagent prompt" }] },
      { id: "ca1", role: "assistant", content: [{ type: "text", text: "working" }] },
    ];
    const snapshot = JSON.stringify(childMessages);
    await host.callSession("context", { sessionID: "s_child", model: { providerID: "test", id: "m" }, system: [], messages: childMessages });
    assert.equal(JSON.stringify(childMessages), snapshot, "child session context must stay untouched");

    const mainMessages: any[] = [
      { id: "mu1", role: "user", content: [{ type: "text", text: "main prompt" }] },
      { id: "ma1", role: "assistant", content: [{ type: "text", text: "ok" }] },
    ];
    await host.callSession("context", { sessionID: "s_main", model: { providerID: "test", id: "m" }, system: [], messages: mainMessages });
    assert.ok(mainMessages.some((m) => m.id === "am_memory_context"), "main session still gets the memory block");
    await cleanup();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("context.skipChildSessions=false keeps child sessions on the normal memory path", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-oc-child2-"));
  const projectDir = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(projectDir, { recursive: true });
  const host = makeFakeHost(projectDir, dataDir);
  host.ctx.options.config.context.skipChildSessions = false;
  host.ctx.client = { session: { get: async ({ path }: any) => ({ data: { id: path.id, parentID: "s_parent" } }) } };
  try {
    const cleanup = await plugin.setup(host.ctx);
    const messages: any[] = [
      { id: "cu2", role: "user", content: [{ type: "text", text: "subagent prompt" }] },
      { id: "ca2", role: "assistant", content: [{ type: "text", text: "working" }] },
    ];
    await host.callSession("context", { sessionID: "s_child", model: { providerID: "test", id: "m" }, system: [], messages });
    assert.ok(messages.some((m) => m.id === "am_memory_context"), "disabled skip keeps child sessions processed");
    await cleanup();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("proactive compaction requests host compaction after raw archive growth and writes the TUI status snapshot", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-oc-proactive-"));
  const projectDir = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(projectDir, { recursive: true });
  const host = makeFakeHost(projectDir, dataDir);
  host.ctx.options.config.compaction = {
    replaceNative: true,
    fallbackEnabled: true,
    proactive: true,
    proactiveMinArchivedMessages: 2,
    proactiveMaxChars: 100_000,
    proactiveCooldownMs: 0,
  };
  host.ctx.options.config.promptOptimizer = { mode: "audit", blockedSources: [], allowedSources: [], protectedPrefixes: ["core/"] };
  let cleanup: (() => Promise<void>) | undefined;
  try {
    cleanup = await plugin.setup(host.ctx);
    const baseMessages = [
      { id: "pu1", role: "user", content: [{ type: "text", text: "first question" }] },
      { id: "pa1", role: "assistant", content: [{ type: "text", text: "first answer" }] },
      { id: "pu2", role: "user", content: [{ type: "text", text: "second question" }] },
    ];
    const makeEvent = (messages: any[]) => ({
      sessionID: "s_proactive",
      model: { providerID: "test", id: "m" },
      system: [],
      messages,
    });
    await host.callSession("context", makeEvent(baseMessages));
    assert.equal(host.compactCalls.length, 1);
    assert.equal(host.compactCalls[0].sessionID, "s_proactive");
    assert.equal(existsSync(join(dataDir, "tui-status.json")), true);
    const status = JSON.parse(readFileSync(join(dataDir, "tui-status.json"), "utf8"));
    assert.equal(status.version, 1);
    assert.equal(status.sessionId, "s_proactive");
    assert.ok(status.archive.messages >= 3);
    assert.ok(status.lastCompile);
    assert.equal(status.compaction.proactiveRequested, 1);

    // Host compaction updates the mark; re-sending the same history must not request compaction again.
    const compEvent: any = { sessionID: "s_proactive", model: { providerID: "test", id: "m" }, system: [], messages: baseMessages };
    await host.callSession("compaction", compEvent);
    assert.match(compEvent.result.summary, /\[SuperAgent — deterministic compaction reconstruction\]/);
    await host.callSession("context", makeEvent(baseMessages));
    assert.equal(host.compactCalls.length, 1);

    // New archived messages beyond the threshold trigger another proactive compaction request.
    const more = [
      ...baseMessages,
      { id: "pa2", role: "assistant", content: [{ type: "text", text: "second answer" }] },
      { id: "pu3", role: "user", content: [{ type: "text", text: "third question" }] },
    ];
    await host.callSession("context", makeEvent(more));
    assert.equal(host.compactCalls.length, 2);
  } finally {
    try {
      if (cleanup) await cleanup();
    } catch {
      // ignore cleanup errors
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("openCode context hook adds a loop-guard warning for repeated assistant messages and repeated identical tool calls", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-oc-loop-"));
  const projectDir = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const host = makeFakeHost(projectDir, dataDir);
  let cleanup: (() => Promise<void>) | undefined;
  try {
    cleanup = await plugin.setup(host.ctx);
    const assistantText = "I will retry the same step again.";
    const toolCall = (n: number) => ({
      id: `a_tool_${n}`,
      role: "assistant",
      content: [{ type: "tool-call", id: `call_loop_${n}`, name: "read", input: { path: "a.txt" } }],
    });
    const toolResult = (n: number) => ({
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: `call_loop_${n}`,
          name: "read",
          providerExecuted: false,
          result: { type: "text", value: "same output" },
        },
      ],
    });
    const ev: any = {
      sessionID: "s_loop",
      model: { id: "mock-1", providerID: "mock" },
      system: [],
      agent: "build",
      tools: {},
      options: {},
      messages: [
        { id: "u1", role: "user", content: [{ type: "text", text: "fix the bug" }] },
        { id: "a1", role: "assistant", content: [{ type: "text", text: assistantText }] },
        { id: "a2", role: "assistant", content: [{ type: "text", text: assistantText }] },
        { id: "a3", role: "assistant", content: [{ type: "text", text: assistantText }] },
        toolCall(1),
        toolResult(1),
        toolCall(2),
        toolResult(2),
        toolCall(3),
        toolResult(3),
        { id: "u2", role: "user", content: [{ type: "text", text: "what is blocking you?" }] },
      ],
    };
    await host.callSession("context", ev);
    const guard = (ev.messages as any[]).filter((m) => m && m.id === "am_loop_guard");
    assert.equal(guard.length, 1);
    const text = JSON.stringify(guard[0].content);
    assert.match(text, /SuperAgent loop guard/);
    assert.match(text, /repeated the same message/);
    assert.match(text, /read/);
    await cleanup();
    cleanup = undefined;
    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      const rows = engine.db.all<{ data_json: string }>("SELECT data_json FROM metric_events WHERE kind = 'loop_guard_warning'");
      assert.ok(rows.length >= 2);
      const errors = engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM metric_events WHERE kind = 'adapter_error'");
      assert.equal(errors?.c, 0);
    } finally {
      engine.close();
    }
  } finally {
    if (cleanup) await cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("OpenCode archiveMessages=false never compresses tool output with an archive id that was not stored", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-oc-noarchive-"));
  const projectDir = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(projectDir, { recursive: true });
  const host = makeFakeHost(projectDir, dataDir);
  host.ctx.options.config.retention = { archiveMessages: false };
  host.ctx.options.config.context = {
    keepRecentMessages: 1,
    keepAllUserMessages: true,
    compressOldToolOutputs: true,
    toolOutputRecentWindow: 1,
    compressedToolPreviewChars: 80,
    dropOldAssistantAfterMessages: 1,
  };
  let cleanup: (() => Promise<void> | void) | undefined;
  try {
    cleanup = await plugin.setup(host.ctx);
    await host.callSession("prompt", { sessionID: "s_noarch", messageID: "u1", prompt: { text: "first", files: [] }, delivery: "steer" });
    const big = bigFileText();
    const ev: any = {
      sessionID: "s_noarch",
      model: { id: "mock-1", providerID: "mock" },
      system: [],
      agent: "build",
      tools: {},
      options: {},
      messages: [
        { id: "a_read", role: "assistant", content: [{ type: "tool-call", id: "call_noarch", name: "read", input: { path: "big.txt" } }] },
        { role: "tool", content: [{ type: "tool-result", id: "call_noarch", name: "read", providerExecuted: false, result: { type: "text", value: big } }] },
        { id: "u1", role: "user", content: [{ type: "text", text: "first" }] },
        { id: "a2", role: "assistant", content: [{ type: "text", text: "done" }] },
        { id: "u2", role: "user", content: [{ type: "text", text: "next" }] },
      ],
    };
    await host.callSession("context", ev);
    const toolPart = (ev.messages[1].content as any[]).find((p) => p.type === "tool-result");
    assert.equal(toolPart.result.value, big, "with archiving disabled the real output must stay inline, not become a dangling archive note");
    assert.doesNotMatch(JSON.stringify(ev.messages), /archived as out_/);
  } finally {
    if (cleanup) await cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("OpenCode recognizes forked sessions from session info even after restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-oc-forkinfo-"));
  const projectDir = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(projectDir, { recursive: true });
  const host = makeFakeHost(projectDir, dataDir);
  (host.ctx as any).client = {
    session: {
      get: async ({ path }: any) => ({
        data: path.id === "s_fork" ? { id: "s_fork", parentID: "s_parent", fork: { sessionID: "s_parent" } } : { id: path.id },
      }),
    },
  };
  let cleanup: (() => Promise<void> | void) | undefined;
  try {
    cleanup = await plugin.setup(host.ctx);
    await host.callSession("prompt", { sessionID: "s_fork", messageID: "u_fork", prompt: { text: "Forked continuation", files: [] }, delivery: "steer" });
    await cleanup();
    cleanup = undefined;
    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      assert.equal(engine.journal.getMessage("u_fork")?.content, "Forked continuation");
    } finally {
      engine.close();
    }
  } finally {
    if (cleanup) await cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("CumulativeUsageTracker detects reset when cache/cost buckets decrease", () => {
  const tracker = new CumulativeUsageTracker();
  tracker.update("s_reset", { tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 5000, write: 0 } }, cost: 0.5 });
  const delta = tracker.update("s_reset", { tokens: { input: 150, output: 20, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.6 });
  assert.equal(delta.changed, true);
  assert.equal(delta.usage.cacheRead, 0);
  assert.equal(delta.usage.input, 150);
  assert.equal(delta.usage.output, 20);
  assert.equal(delta.costDelta, 0.6);
});
