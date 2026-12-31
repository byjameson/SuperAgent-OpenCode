#!/usr/bin/env node
/**
 * Large-scale OFFLINE performance benchmark for the memory engine.
 *
 * Seeds one project with thousands of active memory records and a multi-megabyte
 * lossless archive (many archived messages + large tool outputs), then measures
 * the synchronous hot paths used on every request:
 *   - compileContext (memory-block selection/injection over the large store)
 *   - memory.list / memory.search (FTS5)
 *   - archive.searchHistory (FTS5 over messages + tool outputs)
 *   - archive.getToolOutput (large output retrieval)
 *   - cold-start project state checks used by lazy tool exposure
 *   - EXPLAIN QUERY PLAN for the project-scoped archive lookups
 *
 * No network, no keys, no LLM calls. Run:
 *   node --disable-warning=ExperimentalWarning benchmark/perf-large.ts
 *   node --disable-warning=ExperimentalWarning benchmark/perf-large.ts --no-write
 *
 * Args (optional): --records 3000 --other-records 2000 --messages 3000
 *   --tool-outputs 150 --tool-bytes 20000 --message-bytes 3000 --iterations 25
 */
import { existsSync, mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { MemoryEngine, contentHash, estimateTokens } from "../src/core/index.ts";
import type { ContextMessageLike } from "../src/core/types.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const args = process.argv.slice(2);
const writeFiles = !args.includes("--no-write");
function arg(name: string, def: string): string {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
}
const outPath = arg("out", "") ? resolve(arg("out", "")) : join(repoRoot, "benchmark", "results-perf-large.json");
const mdPath = arg("md", "") ? resolve(arg("md", "")) : join(repoRoot, "docs", "BENCHMARK_PERF.md");
const RECORDS = Math.max(50, Number(arg("records", "3000")) || 3000);
const OTHER_RECORDS = Math.max(0, Number(arg("other-records", "2000")) || 2000);
const MESSAGES = Math.max(0, Number(arg("messages", "3000")) || 3000);
const TOOL_OUTPUTS = Math.max(0, Number(arg("tool-outputs", "150")) || 150);
const TOOL_BYTES = Math.max(500, Number(arg("tool-bytes", "20000")) || 20000);
const MESSAGE_BYTES = Math.max(200, Number(arg("message-bytes", "3000")) || 3000);
const ITERATIONS = Math.max(5, Number(arg("iterations", "25")) || 25);

const MAIN = "perf-main";
const OTHER = "perf-other";
const WORDS = ["gateway", "scheduler", "token", "cache", "replica", "payload", "latency", "shard", "index", "journal", "worker", "queue", "metric", "probe", "retry", "window", "stream", "buffer", "checkpoint", "route", "billing", "ledger", "invoice", "export", "batch", "reconcile"];

function makeNoise(seed: number, bytes: number): string {
  let s = seed >>> 0;
  const next = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s;
  };
  const out: string[] = [];
  let len = 0;
  while (len < bytes) {
    const line = `${WORDS[next() % WORDS.length]} ${WORDS[next() % WORDS.length]} ${WORDS[next() % WORDS.length]} ${WORDS[next() % WORDS.length]} ${WORDS[next() % WORDS.length]} ${WORDS[next() % WORDS.length]} checksum=${(next() % 100000).toString(16)}`;
    out.push(line);
    len += line.length + 1;
  }
  return out.join("\n").slice(0, bytes);
}

interface Timing {
  iterations: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  meanMs: number;
}

function bench(fn: () => unknown, iterations: number, warmup = 2): Timing {
  for (let i = 0; i < warmup; i++) fn();
  const samples: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    fn();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  const round = (n: number) => Math.round(n * 1000) / 1000;
  return {
    iterations,
    minMs: round(samples[0]),
    p50Ms: round(samples[Math.floor(samples.length * 0.5)]),
    p95Ms: round(samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))]),
    meanMs: round(samples.reduce((a, b) => a + b, 0) / samples.length),
  };
}

const dataDir = mkdtempSync(join(tmpdir(), "am-perf-large-"));
const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false }, metrics: { enabled: true } } });
try {
  // ------------------------------------------------------------------ seed memory
  const seedStart = performance.now();
  // Bulk-seed memories with direct prepared INSERTs (same active rows + FTS entries the hot
  // paths read, without per-record dedupe/version/metric overhead) so large-scale runs are
  // dominated by the measured request paths rather than by fixture setup.
  const raw = engine.db.raw;
  const insertMemory = raw.prepare(
    `INSERT INTO memories(id, project_id, session_id, scope, branch_id, category, content, content_hash, source_message_id, source_ref, importance, confidence, trust, status, task_id, related_json, pinned, verification, version, created_at, updated_at, last_used_at, use_count, superseded_by, invalidated_reason, origin_session_id, origin_seq, file_refs_json)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertFts = raw.prepare("INSERT INTO memories_fts(memory_id, project_id, category, content) VALUES(?, ?, ?, ?)");
  const seedNow = Date.now();
  const insertSeedMemory = (input: {
    id: string;
    projectId: string;
    category: string;
    content: string;
    importance: number;
    taskId: string | null;
    relatedIds?: string[];
    trust?: string;
    pinned?: boolean;
    sourceMessageId?: string | null;
  }): void => {
    const rel = JSON.stringify(input.relatedIds ?? []);
    insertMemory.run(
      input.id,
      input.projectId,
      null,
      "project",
      "main",
      input.category,
      input.content,
      contentHash(input.content),
      input.sourceMessageId ?? null,
      input.sourceMessageId ? `message:${input.sourceMessageId}` : null,
      input.importance,
      0.5,
      input.trust ?? "model",
      "active",
      input.taskId,
      rel,
      input.pinned ? 1 : 0,
      "unverified",
      1,
      seedNow,
      seedNow,
      null,
      0,
      null,
      null,
      null,
      null,
      "[]",
    );
    insertFts.run(input.id, input.projectId, input.category, input.content);
  };
  const taskRecordIds: string[] = [];
  let memoryInserted = 0;
  engine.db.tx(() => {
    for (let i = 0; i < RECORDS; i++) {
      const taskIdx = Math.floor(i / 3);
      const slot = i % 3;
      const taskId = `t-${String(taskIdx).padStart(4, "0")}`;
      const id = `mem_main_${i}`;
      if (slot === 0) {
        const isBilling = taskIdx === 1 || taskIdx === 8;
        insertSeedMemory({
          id,
          projectId: MAIN,
          category: i === 0 ? "In Progress" : "TODO",
          content: isBilling
            ? `Backlog ${taskId}: reconcile billing ledger with invoice export for batch t-08`
            : `Task ${taskId}: harden service ${taskIdx} endpoint and add regression coverage`,
          importance: i === 0 ? 0.95 : 0.35 + (taskIdx % 5) * 0.05,
          taskId,
        });
        taskRecordIds.push(id);
      } else if (slot === 1) {
        insertSeedMemory({
          id,
          projectId: MAIN,
          category: taskIdx % 7 === 0 ? "Goals" : "Technical Decisions",
          content: taskIdx === 1
            ? `Invoice export cap for batch ${taskId}: 0.01 USD at 02:00 UTC; reconcile billing ledger with invoice export`
            : `Decision for ${taskId}: ${WORDS[taskIdx % WORDS.length]} uses bounded retries and deterministic ${WORDS[(taskIdx + 9) % WORDS.length]} ordering`,
          importance: 0.5 + (taskIdx % 4) * 0.08,
          taskId,
          relatedIds: [taskRecordIds[taskRecordIds.length - 1]],
        });
      } else {
        insertSeedMemory({
          id,
          projectId: MAIN,
          category: taskIdx % 4 === 0 ? "Blockers" : "Known Facts",
          content: taskIdx % 4 === 0
            ? `Blocker for ${taskId}: downstream ${WORDS[(taskIdx + 3) % WORDS.length]} fixture needs deterministic clock`
            : `Known fact ${taskIdx}: ${WORDS[(taskIdx * 3) % WORDS.length]} budget is ${10 + (taskIdx % 90)} ms for ${taskId}`,
          importance: 0.4 + (taskIdx % 3) * 0.1,
          taskId,
        });
      }
      memoryInserted++;
    }
    // Trusted guardrails + pinned goal in the main project.
    insertSeedMemory({
      id: "mem_main_guardrail_1",
      projectId: MAIN,
      category: "User Instructions",
      content: "Never modify production credentials; keep changes scoped to the repository.",
      importance: 1,
      taskId: null,
      trust: "user",
      pinned: true,
      sourceMessageId: "seed-user-msg",
    });
    insertSeedMemory({
      id: "mem_main_guardrail_2",
      projectId: MAIN,
      category: "Hard Constraints",
      content: "All timestamps are UTC and token budgets must never be exceeded.",
      importance: 0.95,
      taskId: null,
      trust: "user",
      pinned: true,
      sourceMessageId: "seed-user-msg",
    });
    memoryInserted += 2;
    for (let i = 0; i < OTHER_RECORDS; i++) {
      insertSeedMemory({
        id: `mem_other_${i}`,
        projectId: OTHER,
        category: i % 5 === 0 ? "TODO" : "Known Facts",
        content: `Other project record ${i}: ${WORDS[i % WORDS.length]} ${WORDS[(i * 7) % WORDS.length]} value ${i * 13}`,
        importance: 0.3 + (i % 5) * 0.1,
        taskId: i % 5 === 0 ? `o-${i}` : null,
      });
      memoryInserted++;
    }
  });
  const seedMemoryMs = performance.now() - seedStart;

  // ------------------------------------------------------------------ seed archive
  const seedArchiveStart = performance.now();
  const sessions = 40;
  for (let batchStart = 0; batchStart < MESSAGES; batchStart += 1000) {
    engine.db.tx(() => {
      for (let i = batchStart; i < Math.min(MESSAGES, batchStart + 1000); i++) {
        const sessionId = `perf-session-${i % sessions}`;
        const projectId = i % 7 === 0 ? OTHER : MAIN;
        const text = i === 1234
          ? `${makeNoise(i + 9000, MESSAGE_BYTES - 64)}\nunique_archival_marker_4242 archived billing ledger marker`
          : makeNoise(i + 1000, MESSAGE_BYTES);
        engine.archive.archiveMessage({
          messageId: `perf-msg-${i}`,
          sessionId,
          projectId,
          role: i % 2 === 0 ? "user" : "assistant",
          text,
          content: [{ type: "text", text }],
        });
      }
    });
  }
  for (let batchStart = 0; batchStart < TOOL_OUTPUTS; batchStart += 250) {
    engine.db.tx(() => {
      for (let i = batchStart; i < Math.min(TOOL_OUTPUTS, batchStart + 250); i++) {
        const content = i === 77
          ? `${makeNoise(i + 5000, TOOL_BYTES - 64)}\nunique_archival_marker_4242 archived tool output marker`
          : makeNoise(i + 5000, TOOL_BYTES);
        engine.archive.archiveToolOutput({
          id: `perf_out_${i}`,
          sessionId: `perf-session-${i % sessions}`,
          projectId: i % 11 === 0 ? OTHER : MAIN,
          tool: i % 2 === 0 ? "read" : "shell",
          callId: `call_${i}`,
          content,
        });
      }
    });
  }
  const seedArchiveMs = performance.now() - seedArchiveStart;

  // ------------------------------------------------------------------ hot paths
  const hotMessages: ContextMessageLike[] = [];
  hotMessages.push({ id: "perf-user-1", role: "user", tokens: estimateTokens("Investigate the billing ledger invoice export batch t-08 backlog task."), text: "Investigate the billing ledger invoice export batch t-08 backlog task." });
  for (let g = 0; g < 8; g++) {
    const text = makeNoise(4000 + g, 24000);
    hotMessages.push({ id: `perf-a-${g}`, role: "assistant", tokens: 40, text: `Checking step ${g}`, protocolGroup: `g${g}`, hasToolCalls: true });
    hotMessages.push({ id: `perf-t-${g}`, role: "tool", tokens: estimateTokens(text), text, protocolGroup: `g${g}`, isToolResult: true, archiveId: `perf_out_${g}` });
  }
  hotMessages.push({ id: "perf-user-2", role: "user", tokens: 20, text: "Now summarize the current billing export task plan." });
  const ctxReq = {
    sessionId: "perf-session-0",
    projectId: MAIN,
    branchId: "perf-session-0",
    system: [{ text: "You are a coding agent. Keep changes minimal and verify them." }],
    messages: hotMessages,
    pending: [],
    modelLimitTokens: 200_000,
    taskText: "billing ledger invoice export batch t-08",
    files: ["src/billing/invoice-export.ts"],
  };
  const compile = bench(() => engine.compileContext(ctxReq), ITERATIONS);
  const memoryList = bench(() => engine.memory.list({ projectId: MAIN, statuses: ["active"] }, { limit: 40 }), ITERATIONS * 2);
  const memoryList500 = bench(() => engine.memory.list({ projectId: MAIN, statuses: ["active"] }, { limit: 500 }), Math.max(8, Math.floor(ITERATIONS / 2)));
  const autoRetrieve = bench(
    () =>
      engine.retrieval.autoRetrieve({
        projectId: MAIN,
        sessionId: "perf-session-0",
        branchId: "perf-session-0",
        queryText: "billing ledger invoice export batch t-08",
        files: ["src/billing/invoice-export.ts"],
        limit: 8,
        taskSelection: "focused",
      }),
    ITERATIONS,
  );
  const memorySearch = bench(() => engine.memory.search("billing ledger invoice export", { projectId: MAIN, statuses: ["active"] }, { limit: 12, recordMetric: false }), ITERATIONS);
  const historySearchMarker = bench(() => engine.archive.searchHistory("unique_archival_marker_4242", { projectId: MAIN, limit: 10 }), Math.max(8, Math.floor(ITERATIONS / 2)));
  const historySearchBroad = bench(() => engine.archive.searchHistory("billing ledger invoice", { projectId: MAIN, limit: 10 }), Math.max(8, Math.floor(ITERATIONS / 2)));
  const toolRetrieve = bench(() => engine.archive.getToolOutput("perf_out_10"), ITERATIONS * 2);
  const coldStartState = bench(() => {
    engine.db.get("SELECT 1 AS present FROM memories WHERE project_id = ? LIMIT 1", MAIN);
    engine.db.get("SELECT 1 AS present FROM archived_messages WHERE project_id = ? LIMIT 1", MAIN);
    engine.db.get("SELECT 1 AS present FROM tool_outputs WHERE project_id = ? LIMIT 1", MAIN);
  }, ITERATIONS * 4, 5);

  const explain = (sql: string) => engine.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`).map((r) => r.detail);
  const queryPlans = {
    archivedProject: explain("SELECT 1 FROM archived_messages WHERE project_id = ? LIMIT 1"),
    toolOutputsProject: explain("SELECT 1 FROM tool_outputs WHERE project_id = ? LIMIT 1"),
    memoriesProjectStatus: explain("SELECT * FROM memories WHERE project_id = ? AND status = 'active' ORDER BY pinned DESC, importance DESC, updated_at DESC LIMIT 40"),
  };

  engine.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const dbPath = join(dataDir, "memory.db");
  const dbBytes = existsSync(dbPath) ? statSync(dbPath).size : 0;
  const totals = {
    memoriesMain: engine.memory.countActive({ projectId: MAIN }),
    memoriesOther: engine.memory.countActive({ projectId: OTHER }),
    archivedMessagesMain: engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM archived_messages WHERE project_id = ?", MAIN)?.c ?? 0,
    toolOutputsMain: engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM tool_outputs WHERE project_id = ?", MAIN)?.c ?? 0,
    archivedBytesMain: engine.db.get<{ s: number }>("SELECT COALESCE(SUM(LENGTH(text)),0) s FROM archived_messages WHERE project_id = ?", MAIN)?.s ?? 0,
    toolOutputBytesMain: engine.db.get<{ s: number }>("SELECT COALESCE(SUM(bytes),0) s FROM tool_outputs WHERE project_id = ?", MAIN)?.s ?? 0,
    dbBytes,
  };
  const seeds = { memoryInserted, seedMemoryMs: Math.round(seedMemoryMs), seedArchiveMs: Math.round(seedArchiveMs) };
  const result = {
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    params: { records: RECORDS, otherRecords: OTHER_RECORDS, messages: MESSAGES, toolOutputs: TOOL_OUTPUTS, toolBytes: TOOL_BYTES, messageBytes: MESSAGE_BYTES, iterations: ITERATIONS },
    totals,
    seeds,
    timingsMs: { compileContext: compile, memoryList, memoryList500, autoRetrieve, memorySearch, historySearchMarker, historySearchBroad, toolRetrieve, coldStartState },
    queryPlans,
  };

  // Human-readable summary
  const rows: Array<[string, Timing]> = [
    ["compileContext (focused block + 8 tool results)", compile],
    ["memory.list (project active, limit 40)", memoryList],
    ["memory.list (project active, limit 500; candidate scan)", memoryList500],
    ["retrieval.autoRetrieve (focused query + file)", autoRetrieve],
    ["memory.search (FTS5 billing ledger invoice export)", memorySearch],
    ["archive.searchHistory marker (FTS5, limit 10)", historySearchMarker],
    ["archive.searchHistory broad (FTS5, limit 10)", historySearchBroad],
    ["archive.getToolOutput (20 KB)", toolRetrieve],
    ["cold-start state check (3 project lookups)", coldStartState],
  ];
  const md = [
    "# Large-scale performance benchmark",
    "",
    `Generated: ${result.generatedAt} on \`${result.platform}/${result.arch}\`, Node ${result.node}.`,
    "",
    "Offline deterministic seed + real synchronous `MemoryEngine` hot paths (no network/LLM). `chars/4` token estimator; timings are wall-clock ms on the generating machine and vary by hardware.",
    "",
    "## Dataset",
    "",
    "| Item | Value |",
    "|---|---:|",
    `| Active memories in main project | ${totals.memoriesMain.toLocaleString("en-US")} |`,
    `| Active memories in other project | ${totals.memoriesOther.toLocaleString("en-US")} |`,
    `| Archived messages in main project | ${totals.archivedMessagesMain.toLocaleString("en-US")} (${(totals.archivedBytesMain / 1024 / 1024).toFixed(2)} MB text) |`,
    `| Tool outputs in main project | ${totals.toolOutputsMain.toLocaleString("en-US")} (${(totals.toolOutputBytesMain / 1024 / 1024).toFixed(2)} MB) |`,
    `| SQLite file size | ${(totals.dbBytes / 1024 / 1024).toFixed(2)} MB |`,
    `| Seeding | memory ${seeds.seedMemoryMs} ms; archive ${seeds.seedArchiveMs} ms |`,
    "",
    "## Hot-path timings",
    "",
    "| Operation | p50 ms | p95 ms | mean ms | min ms | iterations |",
    "|---|---:|---:|---:|---:|---:|",
    ...rows.map(([name, t]) => `| ${name} | ${t.p50Ms} | ${t.p95Ms} | ${t.meanMs} | ${t.minMs} | ${t.iterations} |`),
    "",
    "## Query plans (project-scoped lookups)",
    "",
    "```text",
    `archived_messages project: ${queryPlans.archivedProject.join(" | ")}`,
    `tool_outputs project: ${queryPlans.toolOutputsProject.join(" | ")}`,
    `memories project+status: ${queryPlans.memoriesProjectStatus.join(" | ")}`,
    "```",
    "",
    "## Focused compile context details",
    "",
    `The compile operation builds the focused memory block from ${totals.memoriesMain.toLocaleString("en-US")} active records, selects the current task chain (billing/invoice/exports), and compresses 8 old tool results into archive notes. It includes the real retrieval/ranking and FTS5 work, not a mocked selector.`,
    "",
    "Limits: single-machine timings; SQLite stays synchronous, no concurrency, no cold OS cache control; `chars/4` token estimates; results depend on CPU/disk and dataset shape. The benchmark is intended to catch order-of-magnitude regressions and verify index usage, not to promise production latency SLOs.",
    "",
  ].join("\n");

  if (writeFiles) {
    mkdirSync(dirname(outPath), { recursive: true });
    mkdirSync(dirname(mdPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n", "utf8");
    writeFileSync(mdPath, md, "utf8");
    console.log(`Wrote ${outPath} and ${mdPath}`);
  }
  console.log(`dataset: main memories=${totals.memoriesMain} other=${totals.memoriesOther} messages=${totals.archivedMessagesMain} toolOutputs=${totals.toolOutputsMain} dbMB=${(totals.dbBytes / 1024 / 1024).toFixed(2)}`);
  for (const [name, t] of rows) console.log(`${name}: p50=${t.p50Ms}ms p95=${t.p95Ms}ms mean=${t.meanMs}ms`);
  console.log(`plans: ${queryPlans.archivedProject.join(" | ")} || ${queryPlans.toolOutputsProject.join(" | ")}`);
} finally {
  engine.close();
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Windows may keep the SQLite handle briefly; temp dirs are cleaned by the OS.
  }
}
