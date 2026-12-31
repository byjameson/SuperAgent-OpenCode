#!/usr/bin/env node
/**
 * Complex real-harness E2E: fill a pre-existing OpenCode session's context WITHOUT the
 * plugin, then attach the plugin mid-session and continue it.
 *
 * Phase 1 (`opencode serve` without plugin): two prompts read two 400-line (~50 KB) files,
 * filling the session history with ~100 KB of tool outputs; the files are then deleted.
 * Phase 2: stop the server, install the project-local plugin bridge, restart the server on
 * the same sandbox/session and send a follow-up prompt. Verifies the plugin takes over:
 *   - old tool outputs are archived and compressed into archive notes in the outgoing request,
 *     so the raw 100 KB outputs / secret lines are not re-sent;
 *   - earlier user prompts are backfilled into the journal; late-attach bootstrap hint appears;
 *   - the scripted model's `memory` call persists Goals/In Progress; next request exposes
 *     `memory_search`/`history`;
 *   - the scripted model calls `history retrieve` with the computed archive ref of the old
 *     big1 read and recovers the deleted file's line-100 secret; final answer RECOVERED;
 *   - late_attach_bootstrap metric=1, marker persisted, adapter_error=0.
 *
 * Costs nothing (mock provider, isolated XDG/HOME sandbox).
 *
 * Usage:
 *   node benchmark/e2e-late-attach-full-mock.mjs [--keep] [--port 4289] [--serve-port 4595] [--serve-port-2 4594] [--report out.json]
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
const port = Number(arg("port", process.env.E2E_PORT || "4289"));
const servePort = Number(arg("serve-port", process.env.E2E_SERVE_PORT || "4595"));
const servePort2 = Number(arg("serve-port-2", process.env.E2E_SERVE_PORT_2 || "4594"));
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
            models: { "mock-1": { name: "Mock 1", limit: { context: 1_000_000, input: 1_000_000 } } },
          },
        },
        compaction: { auto: false },
      },
      null,
      2,
    ),
  );

  // Two 400-line files (~100 KB total) fill the pre-plugin session context.
  const big1 = Array.from({ length: 400 }, (_, i) => (i === 99 ? "line 100 : BIG1_SECRET_9f3a" : `line ${i + 1} : lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua`)).join("\n");
  const big2 = Array.from({ length: 400 }, (_, i) => `line ${i + 1} : alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu`).join("\n");
  const big1Path = join(projectDir, "big1.txt");
  const big2Path = join(projectDir, "big2.txt");
  writeNoBom(big1Path, big1);
  writeNoBom(big2Path, big2);

  // Phase 1 (no plugin): n=0 read big1 -> n=1 READ_ONE_DONE -> n=2 read big2 -> n=3 READ_TWO_DONE.
  // Phase 2 responses (indices 4..6) are written after phase 1 with the computed archive ref.
  const phase1Responses = [
    { tool_calls: [{ id: "call_read_big1", name: "read", arguments: { path: big1Path } }], usage: { prompt_tokens: 1000, completion_tokens: 60, cached_tokens: 0 } },
    { content: "READ_ONE_DONE", usage: { prompt_tokens: 14000, completion_tokens: 10, cached_tokens: 0 } },
    { tool_calls: [{ id: "call_read_big2", name: "read", arguments: { path: big2Path } }], usage: { prompt_tokens: 15000, completion_tokens: 60, cached_tokens: 0 } },
    { content: "READ_TWO_DONE", usage: { prompt_tokens: 28000, completion_tokens: 10, cached_tokens: 9000 } },
  ];
  writeNoBom(mockScript, JSON.stringify({ auxContent: "Mock Title", responses: phase1Responses }, null, 2));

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

  // ---------------------------------------------------------------- phase 1: no plugin, fill context
  const server1 = await startServe(servePort);
  const created = await server1.api("POST", "/api/session", { location: { directory: projectDir }, model: { id: "mock-1", providerID: "mock" } });
  const sessionID = created?.data?.id;
  check("session created before plugin install", typeof sessionID === "string" && sessionID.startsWith("ses_"), sessionID);
  await server1.api("POST", `/api/session/${sessionID}/prompt`, { text: "Read big1.txt in full and remember line 100. Reply READ_ONE_DONE when done." });
  const msgs1 = await waitForAssistantText(server1, sessionID, "READ_ONE_DONE");
  check("phase1 turn1 read big1.txt (400 lines) without plugin", msgs1.some((m) => m?.type === "assistant" && textOf(m).includes("READ_ONE_DONE")));
  await server1.api("POST", `/api/session/${sessionID}/prompt`, { text: "Read big2.txt in full as well, then reply READ_TWO_DONE." });
  const msgs1b = await waitForAssistantText(server1, sessionID, "READ_TWO_DONE");
  check("phase1 turn2 read big2.txt (another 400 lines) without plugin", msgs1b.some((m) => m?.type === "assistant" && textOf(m).includes("READ_TWO_DONE")));
  await stopProc(server1.proc);

  const logAfterPhase1 = readJsonLines(mockLog).filter((r) => r.isMain);
  const phase1Messages = logAfterPhase1.length ? JSON.stringify(logAfterPhase1[logAfterPhase1.length - 1]?.messages ?? []) : "";
  check("phase1 accumulated two large reads in history with no adaptive-memory injection", logAfterPhase1.length === 4 && phase1Messages.includes("BIG1_SECRET_9f3a") && !phase1Messages.includes("<adaptive-memory>"), { main: logAfterPhase1.length, chars: phase1Messages.length });

  // Delete the files before attaching the plugin; recovery must come from the archive/history.
  rmSync(big1Path, { force: true });
  rmSync(big2Path, { force: true });

  // Phase 2 responses (main request counter continues at n=4):
  // n=4 memory write per late-attach hint; n=5 history retrieve old big1 archive; n=6 final recovery text.
  const archiveId = `out_${createHash("sha256").update(`${sessionID}|call_read_big1`, "utf8").digest("hex").slice(0, 20)}`;
  const phase2Responses = [
    ...phase1Responses,
    {
      tool_calls: [{ id: "call_mem_bootstrap", name: "memory", arguments: { ops: [
        { op: "insert", record: { category: "Goals", content: "Recover the deleted big1.txt secret after plugin late attach.", importance: 0.9, scope: "project" } },
        { op: "insert", record: { category: "In Progress", content: "Continue the pre-existing session after plugin attach.", importance: 0.9, scope: "project", task_id: "late-attach-recovery" } },
      ] } }],
      usage: { prompt_tokens: 4200, completion_tokens: 60, cached_tokens: 0 },
    },
    {
      tool_calls: [{ id: "call_hist_retrieve", name: "history", arguments: { action: "retrieve", ref: `tool:${archiveId}`, line_start: 95, line_end: 105 } }],
      usage: { prompt_tokens: 3800, completion_tokens: 25, cached_tokens: 0 },
    },
    { content: "RECOVERED: BIG1_SECRET_9f3a", usage: { prompt_tokens: 4300, completion_tokens: 12, cached_tokens: 0 } },
  ];
  writeNoBom(mockScript, JSON.stringify({ auxContent: "Mock Title", responses: phase2Responses }, null, 2));

  // ---------------------------------------------------------------- phase 2: install plugin and reattach
  const adapterIndex = join(repoRoot, "src", "adapters", "opencode", "index.ts");
  let rel = relative(pluginDir, adapterIndex).split(sep).join("/");
  if (!rel.startsWith(".")) rel = "./" + rel;
  mkdirSync(pluginDir, { recursive: true });
  writeNoBom(join(pluginDir, "index.ts"), `export { default } from ${JSON.stringify(rel)};\n`);

  const server2 = await startServe(servePort2);
  await server2.api("POST", `/api/session/${sessionID}/prompt`, { text: "Continue this session. big1.txt and big2.txt were deleted. Recover the exact secret from line 100 of big1.txt using history and reply with only RECOVERED: <secret>." });
  const msgs2 = await waitForAssistantText(server2, sessionID, "RECOVERED: BIG1_SECRET_9f3a");
  check("phase2 attached prompt continued the same session and final answer RECOVERED", msgs2.some((m) => m?.type === "assistant" && textOf(m).includes("RECOVERED: BIG1_SECRET_9f3a")));

  const allLogs = readJsonLines(mockLog);
  const mainReqs = allLogs.filter((r) => r.isMain);
  check("phase2 made three main provider requests (memory write + history retrieve + final)", mainReqs.length === 7, mainReqs.map((r) => r.n));
  const attachedRequest = mainReqs[4];
  const attachedMessages = JSON.stringify(attachedRequest?.messages ?? []);
  check(
    "attached request carries the one-time late-attach bootstrap hint and only memory tool",
    attachedMessages.includes("<adaptive-memory>") &&
      attachedMessages.includes("Late-attach bootstrap (one time)") &&
      attachedMessages.includes("Goals/In Progress") &&
      Array.isArray(attachedRequest?.toolNames) &&
      attachedRequest.toolNames.includes("memory"),
  );
  check("filled old context was compressed: archive notes present and raw 100 KB outputs/secret not re-sent", attachedMessages.includes("tool output archived as out_") && !attachedMessages.includes("BIG1_SECRET_9f3a"), { chars: attachedMessages.length });
  const followupTools = Array.isArray(mainReqs[5]?.toolNames) ? mainReqs[5].toolNames : [];
  check("next request exposes memory_search and history after late attach", followupTools.includes("memory_search") && followupTools.includes("history"), followupTools);
  check("saved Goals/In Progress appear in the next request memory block", JSON.stringify(mainReqs[5]?.messages ?? []).includes("Recover the deleted big1.txt secret"));
  const retrieveResultMessages = JSON.stringify(mainReqs[6]?.messages ?? []);
  check("history tool retrieved the deleted big1 line-100 secret from the archive", retrieveResultMessages.includes("BIG1_SECRET_9f3a") && retrieveResultMessages.includes("line 100"));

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
    const toolOutputs = db.prepare("SELECT id, bytes FROM tool_outputs WHERE session_id = ? ORDER BY bytes DESC").all(sessionID);
    const metrics = db.prepare("SELECT kind, COUNT(*) AS c FROM metric_events GROUP BY kind").all();
    const markers = db.prepare("SELECT key, value FROM meta WHERE key LIKE 'late_attach_bootstrap:%'").all();
    return { journalRows, memories, toolOutputs, metrics, markers };
  });
  check(
    "both earlier user prompts backfilled and the new prompt journaled by plugin",
    stats.journalRows.some((r) => String(r.content).includes("Read big1.txt") && String(r.metadata_json).includes('"backfilled":true')) &&
      stats.journalRows.some((r) => String(r.content).includes("Read big2.txt") && String(r.metadata_json).includes('"backfilled":true')) &&
      stats.journalRows.some((r) => String(r.content).includes("Continue this session") && !String(r.metadata_json).includes('"backfilled":true')),
    stats.journalRows.map((r) => ({ seq: r.seq, backfilled: String(r.metadata_json).includes('"backfilled":true'), text: String(r.content).slice(0, 35) })),
  );
  check("old 400-line tool outputs archived losslessly before compression", stats.toolOutputs.length >= 2 && stats.toolOutputs.filter((t) => t.id === archiveId || (t.bytes ?? 0) > 20000).length >= 2, stats.toolOutputs.map((t) => ({ id: t.id, bytes: t.bytes })));
  check("scripted model persisted Goals and In Progress through the memory tool", stats.memories.some((m) => m.category === "Goals" && String(m.content).includes("Recover the deleted big1.txt secret")) && stats.memories.some((m) => m.category === "In Progress" && m.task_id === "late-attach-recovery"), stats.memories.map((m) => ({ category: m.category, taskId: m.task_id })));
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
