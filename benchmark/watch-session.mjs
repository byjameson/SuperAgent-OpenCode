#!/usr/bin/env node
/**
 * Read-only hourly watcher for an OpenCode session using the Adaptive Memory Engine plugin.
 *
 * Logs a JSON line per sample (and latest status JSON) with session/plugin metrics,
 * deltas since the previous sample, and anomaly flags (adapter_error delta, over-budget
 * increase, integrity failure, missing DB, latest compile over budget).
 *
 * Usage:
 *   node benchmark/watch-session.mjs --session <ses_id> [--interval 3600] [--hours 12]
 *        [--once] [--out-dir <dir>] [--data-dir <dir>] [--opencode-db <file>]
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const flag = (name) => args.includes(`--${name}`);
const sessionID = arg("session");
if (!sessionID) {
  console.error("usage: watch-session.mjs --session <ses_id> [--interval 3600] [--hours 12] [--once]");
  process.exit(2);
}
const intervalSec = Math.max(5, Number(arg("interval", "3600")));
const hours = Math.max(0.01, Number(arg("hours", "12")));
const once = flag("once");
const outDir = arg("out-dir", join(homedir(), ".adaptive-memory", "watcher"));
const dataDir = arg("data-dir", join(homedir(), ".adaptive-memory", "engine"));
const opencodeDb = arg("opencode-db", join(homedir(), ".local", "share", "opencode", "opencode.db"));
const memoryDb = join(dataDir, "memory.db");
const logPath = join(outDir, `watch-${sessionID}.jsonl`);
const latestPath = join(outDir, `latest-${sessionID}.json`);
const alertsPath = join(outDir, `alerts-${sessionID}.log`);
mkdirSync(outDir, { recursive: true });

let previous = null;
try {
  if (existsSync(latestPath)) {
    const p = JSON.parse(readFileSync(latestPath, "utf8"));
    previous = { metrics: p.metrics ?? {}, totals: p.totals ?? {} };
  }
} catch {
  previous = null;
}

function safe(fn, fallback = null) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function sample() {
  const at = Date.now();
  const row = {
    at: new Date(at).toISOString(),
    ts: at,
    sessionID,
    opencode: { exists: existsSync(opencodeDb) },
    plugin: { exists: existsSync(memoryDb) },
    metrics: {},
    totals: {},
    latestCompile: null,
    memories: {},
    flags: [],
  };

  if (row.opencode.exists) {
    const db = new DatabaseSync(opencodeDb, { readOnly: true });
    try {
      const sess = safe(() => db.prepare("SELECT id,title,directory,time_updated FROM session_v2 WHERE id = ?").get(sessionID));
      row.session = sess ? { exists: true, title: sess.title, directory: sess.directory, timeUpdated: sess.time_updated } : { exists: false };
      const types = safe(() => db.prepare("SELECT type, COUNT(*) c FROM session_message WHERE session_id = ? GROUP BY type").all(sessionID), []);
      row.opencode.messages = Object.fromEntries(types.map((t) => [t.type, t.c]));
    } finally {
      db.close();
    }
  }

  if (row.plugin.exists) {
    row.plugin.bytes = safe(() => statSync(memoryDb).size, 0);
    row.plugin.walBytes = safe(() => (existsSync(`${memoryDb}-wal`) ? statSync(`${memoryDb}-wal`).size : 0), 0);
    const db = new DatabaseSync(memoryDb, { readOnly: true });
    try {
      const integrity = safe(() => db.prepare("PRAGMA integrity_check").get());
      row.plugin.integrity = integrity?.integrity_check ?? "unknown";
      if (row.plugin.integrity !== "ok") row.flags.push(`integrity=${row.plugin.integrity}`);
      const mrows = safe(() => db.prepare("SELECT kind, COUNT(*) c FROM metric_events WHERE session_id = ? GROUP BY kind").all(sessionID), []);
      row.metrics = Object.fromEntries(mrows.map((m) => [m.kind, m.c]));
      const totalRows = safe(() => db.prepare("SELECT kind, COUNT(*) c FROM metric_events GROUP BY kind").all(), []);
      row.totals = Object.fromEntries(totalRows.map((m) => [m.kind, m.c]));
      row.latestCompile = safe(
        () => JSON.parse(db.prepare("SELECT data_json FROM metric_events WHERE session_id = ? AND kind = 'context_compile' ORDER BY id DESC LIMIT 1").get(sessionID)?.data_json ?? "null"),
        null,
      );
      row.memories = safe(
        () =>
          Object.fromEntries(
            db.prepare("SELECT category, COUNT(*) c FROM memories WHERE status = 'active' GROUP BY category").all().map((r) => [r.category, r.c]),
          ),
        {},
      );
      row.journalMessages = safe(() => db.prepare("SELECT COUNT(*) c FROM messages WHERE session_id = ?").get(sessionID)?.c ?? 0, 0);
      row.sessionMemories = safe(() => db.prepare("SELECT COUNT(*) c FROM memories WHERE session_id = ? AND status = 'active'").get(sessionID)?.c ?? 0, 0);
    } finally {
      db.close();
    }
  }

  // Deltas and anomaly flags (only compare when a previous sample exists).
  const hasPrev = previous !== null;
  const prev = previous?.metrics ?? {};
  const deltas = {};
  if (hasPrev) {
    for (const [k, v] of Object.entries(row.metrics)) {
      const before = typeof prev[k] === "number" ? prev[k] : 0;
      if (v > before) deltas[k] = v - before;
    }
  }
  row.deltas = deltas;
  if (hasPrev && ((row.metrics.adapter_error ?? 0) > (prev.adapter_error ?? 0) || (row.totals.adapter_error ?? 0) > (previous?.totals?.adapter_error ?? 0))) {
    row.flags.push("adapter_error_increased");
  }
  if (hasPrev && (row.metrics.context_over_budget ?? 0) > (prev.context_over_budget ?? 0)) row.flags.push("new_context_over_budget");
  if (row.latestCompile?.overBudget === true) row.flags.push("latest_compile_over_budget");
  if (!row.opencode?.exists) row.flags.push("opencode_session_missing");
  if (!row.plugin?.exists) row.flags.push("plugin_db_missing");
  if (row.opencode?.session && row.opencode.session.exists === false) row.flags.push("session_row_missing");
  previous = { metrics: row.metrics, totals: row.totals };
  return row;
}

function record() {
  const row = sample();
  appendFileSync(logPath, `${JSON.stringify(row)}\n`, "utf8");
  writeFileSync(latestPath, `${JSON.stringify(row, null, 2)}\n`, "utf8");
  if (row.flags.length) {
    appendFileSync(alertsPath, `${new Date(row.ts).toISOString()} ${row.flags.join(", ")}\n`, "utf8");
  }
  const c = row.latestCompile;
  const summary = [
    new Date(row.ts).toISOString(),
    `msgs=${row.opencode?.messages?.assistant ?? "?"}`,
    `compiles=${row.metrics.context_compile ?? 0}`,
    `overBudget=${row.metrics.context_over_budget ?? 0}`,
    `memWrites=${row.metrics.memory_write ?? 0}`,
    `archivedTools=${row.metrics.tool_output_archived ?? 0}`,
    `errors=${row.metrics.adapter_error ?? 0}`,
    `integrity=${row.plugin.integrity ?? "?"}`,
    c ? `lastCompile=${c.beforeTokens}->${c.afterTokens}/${c.budgetTokens}${c.overBudget ? "!" : ""}` : "lastCompile=-",
    row.flags.length ? `FLAGS=${row.flags.join(",")}` : "flags=none",
  ].join(" ");
  console.log(summary);
}

if (once) {
  record();
  process.exit(0);
}
const deadline = Date.now() + hours * 3600_000;
record();
const timer = setInterval(() => {
  if (Date.now() > deadline) {
    clearInterval(timer);
    console.log("watcher finished");
    process.exit(0);
  }
  record();
}, intervalSec * 1000);
process.on("SIGINT", () => {
  appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), event: "watcher_stopped" })}\n`, "utf8");
  process.exit(0);
});
