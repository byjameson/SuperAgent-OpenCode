#!/usr/bin/env node
/**
 * Concurrent-writer stress for the SQLite store (WAL + busy_timeout).
 *
 * Spawns several independent Node processes, each opening its own MemoryEngine on the
 * same database file (like multiple OpenCode processes sharing one project memory DB)
 * and writing archived messages, memory records and metric events concurrently.
 * Verifies no writer errors, expected row counts and PRAGMA integrity_check.
 *
 * Usage:
 *   node --disable-warning=ExperimentalWarning benchmark/perf-concurrency.ts [--workers 4] [--writes 100] [--out benchmark/results-perf-concurrency.json]
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { MemoryEngine } from "../src/core/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const selfPath = fileURLToPath(import.meta.url);
const args = process.argv.slice(2);
function arg(name: string, def: string): string {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
}
const PROJECT = "perf-concurrency";

if (args[0] === "--worker") {
  const dataDir = args[1];
  const workerId = Number(args[2]);
  const writes = Number(args[3]);
  const engine = new MemoryEngine({
    dataDir,
    overrides: { queue: { recoverOnOpen: false }, environment: { verifyOnIdle: false } },
  });
  try {
    for (let i = 0; i < writes; i++) {
      const text = `worker ${workerId} message ${i} payload ${"lorem ipsum dolor sit amet ".repeat(8)}`;
      engine.archive.archiveMessage({
        messageId: `w${workerId}-m${i}`,
        sessionId: `s-${workerId}`,
        projectId: PROJECT,
        role: i % 2 === 0 ? "user" : "assistant",
        text,
      });
      if (i % 5 === 0) {
        engine.memory.insert({
          projectId: PROJECT,
          category: "Known Facts",
          content: `worker ${workerId} fact ${i} unique marker ${workerId}-${i}`,
          importance: 0.5,
        });
      }
      if (i % 3 === 0) {
        engine.metrics.recordEvent("concurrency_event", { projectId: PROJECT, data: { worker: workerId, i } });
      }
    }
  } finally {
    engine.close();
  }
  process.exit(0);
}

const WORKERS = Math.max(1, Number(arg("workers", "4")) || 4);
const WRITES = Math.max(1, Number(arg("writes", "100")) || 100);
const outPath = arg("out", "") ? resolve(arg("out", "")) : join(repoRoot, "benchmark", "results-perf-concurrency.json");
const root = mkdtempSync(join(tmpdir(), "am-perf-concurrency-"));
const dataDir = join(root, "data");
mkdirSync(dataDir, { recursive: true });

function runWorker(workerId: number): Promise<{ code: number | null; stderr: string; elapsedMs: number }> {
  return new Promise((resolveWorker) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", selfPath, "--worker", dataDir, String(workerId), String(WRITES)], {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.on("close", (code) => resolveWorker({ code, stderr: stderr.slice(-2000), elapsedMs: Math.round(performance.now() - t0) }));
    child.on("error", (err) => resolveWorker({ code: -1, stderr: String(err), elapsedMs: Math.round(performance.now() - t0) }));
  });
}

const startedAt = new Date().toISOString();
const t0 = performance.now();
const workerResults = await Promise.all(Array.from({ length: WORKERS }, (_, i) => runWorker(i)));
const elapsedMs = Math.round(performance.now() - t0);

const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
let verify: {
  archivedMessages: number;
  memories: number;
  metricEvents: number;
  integrity: string;
  expectedArchivedMessages: number;
  expectedMemories: number;
};
try {
  const count = (table: string) => engine.db.get<{ c: number }>(`SELECT COUNT(*) c FROM ${table}`)?.c ?? 0;
  verify = {
    archivedMessages: count("archived_messages"),
    memories: count("memories"),
    metricEvents: count("metric_events"),
    integrity: engine.db.get<{ integrity_check: string }>("PRAGMA integrity_check")?.integrity_check ?? "unknown",
    expectedArchivedMessages: WORKERS * WRITES,
    expectedMemories: WORKERS * (Math.floor((WRITES - 1) / 5) + 1),
  };
} finally {
  engine.close();
}

const errors = workerResults.filter((r) => r.code !== 0).map((r, idx) => ({ worker: idx, code: r.code, stderr: r.stderr }));
const ok =
  errors.length === 0 &&
  verify.integrity === "ok" &&
  verify.archivedMessages === verify.expectedArchivedMessages &&
  verify.memories === verify.expectedMemories;
const result = {
  generatedAt: startedAt,
  platform: process.platform,
  arch: process.arch,
  node: process.version,
  workers: WORKERS,
  writesPerWorker: WRITES,
  elapsedMs,
  workerTimesMs: workerResults.map((r) => r.elapsedMs),
  transactionsApprox: WORKERS * (WRITES + Math.floor((WRITES - 1) / 5) + 1 + Math.floor((WRITES - 1) / 3) + 1),
  verify,
  errors,
  ok,
};
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n", "utf8");
console.log(`workers=${WORKERS} writes=${WRITES} elapsed=${elapsedMs}ms archived=${verify.archivedMessages}/${verify.expectedArchivedMessages} memories=${verify.memories}/${verify.expectedMemories} metrics=${verify.metricEvents} integrity=${verify.integrity} errors=${errors.length} ok=${ok}`);
if (errors.length) console.log(JSON.stringify(errors));
try {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
} catch {
  // Windows may keep a handle briefly.
}
process.exit(ok ? 0 : 1);
