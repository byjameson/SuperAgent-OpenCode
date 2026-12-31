#!/usr/bin/env node
/**
 * Real-harness E2E for late attach to a pre-existing OpenCode session.
 *
 * Phase 1 starts an isolated `opencode serve` WITHOUT the plugin and drives one prompt
 * through the local mock provider. Phase 2 stops the server, installs the project-local
 * plugin bridge, restarts the server on the same sandbox/session, and sends a follow-up
 * prompt. Verifies:
 *   - phase-1 provider request has no adaptive-memory injection;
 *   - phase-2 first provider request carries the one-time late-attach bootstrap hint and
 *     only the lazy `memory` tool; the next request exposes `memory_search`/`history`;
 *   - the earlier user prompt is backfilled into the durable journal while the new prompt
 *     is journaled by the prompt hook;
 *   - the scripted model's `memory` tool call persists Goals/In Progress and they appear
 *     in the next request's memory block;
 *   - `late_attach_bootstrap` metric and the persisted one-time marker exist; no adapter errors.
 *
 * Costs nothing (mock provider, no API key, isolated XDG/HOME sandbox).
 *
 * Usage:
 *   node benchmark/e2e-late-attach-mock.mjs [--keep] [--port 4298] [--serve-port 4597] [--serve-port-2 4596] [--report out.json]
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const args = process.argv.slice(2);
const keep = args.includes("--keep");
const arg = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
};
const port = Number(arg("port", process.env.E2E_PORT || "4298"));
const servePort = Number(arg("serve-port", process.env.E2E_SERVE_PORT || "4597"));
const servePort2 = Number(arg("serve-port-2", process.env.E2E_SERVE_PORT_2 || "4596"));
const reportPath = arg("report", "");

const checks = [];
let failed = false;
function check(name, cond, detail) {
  checks.push({ name, ok: !!cond, detail });
  if (!cond) failed = true;
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail !== undefined ? `  [${typeof detail === "string" ? detail : JSON.stringify(detail)}]` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findOpencode() {
  if (process.env.OPENCODE_BIN) return process.env.OPENCODE_BIN;
  if (process.platform === "win32") {
    const candidate = join(process.env.APPDATA || "", "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe");
    if (existsSync(candidate)) return candidate;
  }
  return "opencode";
}
function killTree(proc) {
  if (!proc || proc.killed) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { windowsHide: true, timeout: 5000 });
    else proc.kill("SIGTERM");
  } catch {
    // ignore
  }
}
async function stopProc(proc) {
  if (!proc || proc.exitCode !== null) return;
  killTree(proc);
  for (let i = 0; i < 50 && proc.exitCode === null; i++) await sleep(100);
}

const root = mkdtempSync(join(tmpdir(), "am-oc-e2e-la-"));
const projectDir = join(root, "proj");
const pluginDir = join(projectDir, ".opencode", "plugins", "adaptive-memory-engine");
const dataDir = join(root, "am-data");
const mockLog = join(root, "mock-requests.jsonl");
const mockScript = join(root, "mock-script.json");
const mockOut = join(root, "mock-out.log");
const mockErr = join(root, "mock-err.log");
mkdirSync(projectDir, { recursive: true });
mkdirSync(dataDir, { recursive: true });
let mockProc;
const serveProcs = [];
let report = { root, checks, ok: false };

function writeNoBom(path, content) {
  writeFileSync(path, content, { encoding: "utf8" });
}
function finish(exitCode) {
  report.ok = !failed;
  report.checks = checks;
  if (reportPath) writeNoBom(reportPath, JSON.stringify(report, null, 2));
  for (const proc of serveProcs) killTree(proc);
  killTree(mockProc);
  if (!keep && !failed) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows may keep handles briefly.
    }
  } else {
    console.log(`Kept sandbox: ${root}`);
  }
  process.exit(exitCode);
}
function readJsonLines(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

async function main() {
  writeNoBom(
    join(dataDir, "config.json"),
    JSON.stringify(
      {
        budgets: { minTokens: 500, maxTokens: 32000, defaultTokens: 8000, reserveOutputTokens: 0, safetyMarginRatio: 0 },
        memoryInjection: { enabled: true, maxTokens: 600, maxRecords: 20, minImportance: 0.1, includeCategories: [] },
        context: { keepRecentMessages: 2, keepAllUserMessages: true, compressOldToolOutputs: true, toolOutputRecentWindow: 1, compressedToolPreviewChars: 120, dropOldAssistantAfterMessages: 2 },
        promptOptimizer: { mode: "minimal", blockedSources: [], allowedSources: [], protectedPrefixes: ["core/"] },
        compaction: { replaceNative: true, fallbackEnabled: true },
        environment: { trackToolFiles: true, verifyOnIdle: true, idleVerifyMinIntervalMs: 0, maxFilesPerRevalidate: 50 },
        queue: { injectPending: true, recoverOnOpen: true },
      },
      null,
      2,
    ),
  );
  writeNoBom(
    join(projectDir, "opencode.jsonc"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        model: "mock/mock-1",
        providers: {
          mock: {
            name: "Mock Provider",
            env: ["MOCK_API_KEY"],
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: `http://127.0.0.1:${port}/v1` },
            models: { "mock-1": { name: "Mock 1" } },
          },
        },
        compaction: { auto: false },
      },
      null,
      2,
    ),
  );

  // n=0: phase 1 (no plugin) plain reply. n=1: phase 2 attached request writes Goals + In Progress
  // through the memory tool per the late-attach hint. n=2: final reply after tool execution.
  const script = {
    auxContent: "Mock Title",
    responses: [
      { content: "ACK_OLD_TURN", usage: { prompt_tokens: 900, completion_tokens: 10, cached_tokens: 0 } },
      {
        tool_calls: [
          {
            id: "call_mem_bootstrap",
            name: "memory",
            arguments: {
              ops: [
                {
                  op: "insert",
                  record: {
                    category: "Goals",
                    content: "Billing migration goal from old history: move billing to Postgres with zero downtime by Friday.",
                    importance: 0.9,
                    scope: "project",
                  },
                },
                {
                  op: "insert",
                  record: {
                    category: "In Progress",
                    content: "Continue the billing migration from the pre-existing session.",
                    importance: 0.9,
                    scope: "project",
                    task_id: "billing-migration",
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 1300, completion_tokens: 60, cached_tokens: 0 },
      },
      { content: "BOOTSTRAPPED", usage: { prompt_tokens: 1500, completion_tokens: 15, cached_tokens: 700 } },
    ],
  };
  writeNoBom(mockScript, JSON.stringify(script, null, 2));

  const env = {
    ...process.env,
    XDG_CONFIG_HOME: join(root, "cfg"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_STATE_HOME: join(root, "state"),
    HOME: join(root, "home"),
    USERPROFILE: join(root, "home"),
    MOCK_API_KEY: "test-key",
    ADAPTIVE_MEMORY_DIR: dataDir,
    ADAPTIVE_MEMORY_DEBUG: "",
  };
  for (const k of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "HOME", "USERPROFILE"]) mkdirSync(env[k], { recursive: true });

  const out = (await import("node:fs")).openSync(mockOut, "w");
  const err = (await import("node:fs")).openSync(mockErr, "w");
  mockProc = spawn(process.execPath, [join(repoRoot, "benchmark", "mock-provider.mjs")], {
    env: { ...process.env, MOCK_PORT: String(port), MOCK_LOG: mockLog, MOCK_SCRIPT: mockScript },
    stdio: ["ignore", out, err],
    windowsHide: true,
  });
  let mockListening = false;
  for (let i = 0; i < 60 && !mockListening; i++) {
    await sleep(100);
    try {
      mockListening = (await fetch(`http://127.0.0.1:${port}/v1/models`)).ok;
    } catch {
      // not ready
    }
  }
  if (!mockListening) throw new Error(`mock provider failed to start: ${readFileSync(mockErr, "utf8")}`);

  const opencodeBin = findOpencode();
  const startServe = async (listenPort) => {
    const proc = spawn(opencodeBin, ["serve", "--hostname", "127.0.0.1", "--port", String(listenPort)], {
      cwd: projectDir,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    serveProcs.push(proc);
    let serveOut = "";
    let serveErr = "";
    proc.stdout.on("data", (d) => (serveOut += String(d)));
    proc.stderr.on("data", (d) => (serveErr += String(d)));
    let baseUrl = "";
    let password = "";
    for (let i = 0; i < 150; i++) {
      await sleep(100);
      const m = serveOut.match(/http:\/\/127\.0\.0\.1:\d+/);
      const pm = serveOut.match(/server password\s+(\S+)/);
      if (m && pm) {
        baseUrl = m[0];
        password = pm[1];
        break;
      }
      if (proc.exitCode !== null) break;
    }
    if (!baseUrl || !password) throw new Error(`opencode serve failed to start (exit=${proc.exitCode}): ${(serveErr || serveOut).slice(-800)}`);
    const authHeader = "Basic " + Buffer.from(`opencode:${password}`).toString("base64");
    const api = async (method, path, body) => {
      const res = await fetch(baseUrl + path, {
        method,
        headers: { authorization: authHeader, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 500)}`);
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    };
    for (let i = 0; i < 50; i++) {
      try {
        const r = await fetch(baseUrl + "/openapi.json", { headers: { authorization: authHeader } });
        if (r.ok) break;
      } catch {
        // retry
      }
      await sleep(100);
    }
    return { proc, api };
  };

  const listMessages = async (server, sid) => (await server.api("GET", `/api/session/${sid}/message?order=asc&limit=200`))?.data ?? [];
  const textOf = (m) => {
    if (typeof m?.text === "string") return m.text;
    if (Array.isArray(m?.content)) return m.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("");
    return "";
  };
  const waitForAssistantText = async (server, sid, needle, timeoutMs = 45000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const msgs = await listMessages(server, sid);
      if (msgs.some((m) => m?.type === "assistant" && textOf(m).includes(needle))) return msgs;
      await sleep(150);
    }
    return await listMessages(server, sid);
  };

  // ---------------------------------------------------------------- phase 1: no plugin
  const oldPrompt = "We must migrate the billing service from MySQL to Postgres with zero downtime by Friday. Inspect the schema and keep that goal in mind.";
  const server1 = await startServe(servePort);
  const created = await server1.api("POST", "/api/session", { location: { directory: projectDir }, model: { id: "mock-1", providerID: "mock" } });
  const sessionID = created?.data?.id;
  check("session created before plugin install", typeof sessionID === "string" && sessionID.startsWith("ses_"), sessionID);
  await server1.api("POST", `/api/session/${sessionID}/prompt`, { text: oldPrompt });
  const msgs1 = await waitForAssistantText(server1, sessionID, "ACK_OLD_TURN");
  check("phase1 model reply ACK_OLD_TURN without plugin", msgs1.some((m) => m?.type === "assistant" && textOf(m).includes("ACK_OLD_TURN")));
  await stopProc(server1.proc);

  const logAfterPhase1 = readJsonLines(mockLog).filter((r) => r.isMain);
  check("phase1 made one main provider request with no adaptive-memory injection", logAfterPhase1.length === 1 && !JSON.stringify(logAfterPhase1[0]?.messages ?? []).includes("<adaptive-memory>"), { main: logAfterPhase1.length });

  // ---------------------------------------------------------------- phase 2: install plugin and reattach
  const adapterIndex = join(repoRoot, "src", "adapters", "opencode", "index.ts");
  let rel = relative(pluginDir, adapterIndex).split(sep).join("/");
  if (!rel.startsWith(".")) rel = "./" + rel;
  mkdirSync(pluginDir, { recursive: true });
  writeNoBom(join(pluginDir, "index.ts"), `export { default } from ${JSON.stringify(rel)};\n`);

  const server2 = await startServe(servePort2);
  await server2.api("POST", `/api/session/${sessionID}/prompt`, { text: "Continue the migration. Set the current goal and task state in memory." });
  const msgs2 = await waitForAssistantText(server2, sessionID, "BOOTSTRAPPED");
  check("phase2 attached prompt reached model and final BOOTSTRAPPED returned", msgs2.some((m) => m?.type === "assistant" && textOf(m).includes("BOOTSTRAPPED")));

  const allLogs = readJsonLines(mockLog);
  const mainReqs = allLogs.filter((r) => r.isMain);
  check("phase2 made two main provider requests (memory tool call + final reply)", mainReqs.length === 3, mainReqs.map((r) => r.n));
  const attachedRequest = mainReqs[1];
  const attachedMessages = JSON.stringify(attachedRequest?.messages ?? []);
  check(
    "attached request carries the one-time late-attach bootstrap hint",
    attachedMessages.includes("<adaptive-memory>") &&
      attachedMessages.includes("Late-attach bootstrap (one time)") &&
      attachedMessages.includes("Goals/In Progress") &&
      attachedMessages.includes("category:"),
  );
  check("attached request exposes the lazy memory tool", Array.isArray(attachedRequest?.toolNames) && attachedRequest.toolNames.includes("memory"));
  const followupTools = Array.isArray(mainReqs[2]?.toolNames) ? mainReqs[2].toolNames : [];
  check("next request exposes memory_search and history after late attach", followupTools.includes("memory_search") && followupTools.includes("history"), followupTools);
  check("saved Goals/In Progress appear in the next request memory block", JSON.stringify(mainReqs[2]?.messages ?? []).includes("Billing migration goal from old history"));

  const dbPath = join(dataDir, "memory.db");
  const queryDb = (fn) => {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      return fn(db);
    } finally {
      db.close();
    }
  };
  const stats = queryDb((db) => {
    const journalRows = db.prepare("SELECT message_id, seq, content, metadata_json FROM messages WHERE session_id = ? ORDER BY seq").all(sessionID);
    const memories = db.prepare("SELECT category, content, status, task_id FROM memories WHERE status = 'active' ORDER BY category").all();
    const metrics = db.prepare("SELECT kind, COUNT(*) AS c FROM metric_events GROUP BY kind").all();
    const markers = db.prepare("SELECT key, value FROM meta WHERE key LIKE 'late_attach_bootstrap:%'").all();
    return { journalRows, memories, metrics, markers };
  });
  check("earlier user prompt backfilled into durable journal and new prompt journaled by plugin", stats.journalRows.some((r) => String(r.content).includes("migrate the billing service") && String(r.metadata_json).includes('"backfilled":true')) && stats.journalRows.some((r) => String(r.content).includes("Continue the migration") && !String(r.metadata_json).includes('"backfilled":true')), stats.journalRows.map((r) => ({ seq: r.seq, backfilled: String(r.metadata_json).includes('"backfilled":true'), text: String(r.content).slice(0, 40) })));
  check("scripted model persisted Goals and In Progress through the memory tool", stats.memories.some((m) => m.category === "Goals" && String(m.content).includes("Billing migration goal from old history")) && stats.memories.some((m) => m.category === "In Progress" && m.task_id === "billing-migration"), stats.memories.map((m) => ({ category: m.category, taskId: m.task_id })));
  const bootCount = stats.metrics.find((m) => m.kind === "late_attach_bootstrap")?.c ?? 0;
  const adapterErrors = stats.metrics.find((m) => m.kind === "adapter_error")?.c ?? 0;
  check("late_attach_bootstrap metric recorded once and marker persisted", bootCount === 1 && stats.markers.length === 1, { bootCount, markers: stats.markers.map((m) => m.key) });
  check("no adapter errors recorded", adapterErrors === 0, adapterErrors);

  report.service = { sessionID, mainRequests: mainReqs.length, providerRequestsPhase1: logAfterPhase1.length, providerRequestsTotal: mainReqs.length };
}

main()
  .then(() => finish(failed ? 1 : 0))
  .catch((err) => {
    console.error("E2E harness error:", err);
    report.error = String(err && err.stack ? err.stack : err);
    finish(1);
  });
