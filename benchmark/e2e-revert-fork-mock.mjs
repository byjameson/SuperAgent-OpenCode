#!/usr/bin/env node
/**
 * Real-harness end-to-end test for OpenCode session revert + fork via the v2 HTTP API.
 *
 * Starts the real installed OpenCode CLI (`opencode serve`) in an isolated sandbox with
 * the bundled mock provider and this repository's plugin loaded via `.opencode/plugins`.
 * Drives two prompts through the API, then calls `POST /api/session/{id}/fork` and the
 * staged revert/commit endpoints, and verifies the engine DB:
 *   - project memory survives revert; the session-scoped record added in turn 2 is
 *     archived in the parent and restored/kept active in the forked child's branch;
 *   - checkpoints and `revert_rollback` metric exist; fork copy exists;
 *   - provider requests / engine usage accounting is sane.
 *
 * Costs nothing (mock provider, no API key, isolated XDG/HOME sandbox).
 *
 * Usage:
 *   node benchmark/e2e-revert-fork-mock.mjs [--keep] [--port 4297] [--serve-port 4598] [--report out.json]
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const port = Number(arg("port", process.env.E2E_PORT || "4297"));
const servePort = Number(arg("serve-port", process.env.E2E_SERVE_PORT || "4598"));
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

const root = mkdtempSync(join(tmpdir(), "am-oc-e2e-rf-"));
const projectDir = join(root, "proj");
const pluginDir = join(projectDir, ".opencode", "plugins", "adaptive-memory-engine");
const dataDir = join(root, "am-data");
const mockLog = join(root, "mock-requests.jsonl");
const mockScript = join(root, "mock-script.json");
const mockOut = join(root, "mock-out.log");
const mockErr = join(root, "mock-err.log");
mkdirSync(pluginDir, { recursive: true });
mkdirSync(dataDir, { recursive: true });
let mockProc;
let serveProc;
let report = { root, checks, ok: false };

function writeNoBom(path, content) {
  writeFileSync(path, content, { encoding: "utf8" });
}

function finish(exitCode) {
  report.ok = !failed;
  report.checks = checks;
  if (reportPath) writeNoBom(reportPath, JSON.stringify(report, null, 2));
  killTree(serveProc);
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
  return readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean).map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return null;
    }
  }).filter(Boolean);
}

async function main() {
  const adapterIndex = join(repoRoot, "src", "adapters", "opencode", "index.ts");
  let rel = relative(pluginDir, adapterIndex).split(sep).join("/");
  if (!rel.startsWith(".")) rel = "./" + rel;
  writeNoBom(join(pluginDir, "index.ts"), `export { default } from ${JSON.stringify(rel)};\n`);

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

  // Scripted mock model: turn 1 writes project fact (2 requests), turn 2 writes session note (2 requests).
  // Extra requests (e.g. if API drives differently) fall back to the last response with a short text.
  const script = {
    auxContent: "Mock Title",
    responses: [
      {
        tool_calls: [
          {
            id: "call_mem_proj",
            name: "memory",
            arguments: { ops: [{ op: "insert", record: { category: "Known Facts", content: "This project uses bun instead of npm.", importance: 0.9, scope: "project" } }] },
          },
        ],
        usage: { prompt_tokens: 1000, completion_tokens: 20, cached_tokens: 0 },
      },
      { content: "SAVED", usage: { prompt_tokens: 1100, completion_tokens: 15, cached_tokens: 500 } },
      {
        tool_calls: [
          {
            id: "call_mem_sess",
            name: "memory",
            arguments: { ops: [{ op: "insert", record: { category: "Session Notes", content: "TEMPORARY_SESSION_NOTE", importance: 0.8, scope: "session" } }] },
          },
        ],
        usage: { prompt_tokens: 1200, completion_tokens: 20, cached_tokens: 600 },
      },
      { content: "DONE", usage: { prompt_tokens: 1300, completion_tokens: 15, cached_tokens: 700 } },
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
  serveProc = spawn(opencodeBin, ["serve", "--hostname", "127.0.0.1", "--port", String(servePort)], {
    cwd: projectDir,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serveOut = "";
  let serveErr = "";
  serveProc.stdout.on("data", (d) => (serveOut += String(d)));
  serveProc.stderr.on("data", (d) => (serveErr += String(d)));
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
    if (serveProc.exitCode !== null) break;
  }
  if (!baseUrl || !password) throw new Error(`opencode serve failed to start (exit=${serveProc.exitCode}): ${(serveErr || serveOut).slice(-800)}`);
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

  // wait until OpenAPI is reachable with auth
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(baseUrl + "/openapi.json", { headers: { authorization: authHeader } });
      if (r.ok) break;
    } catch {
      // retry
    }
    await sleep(100);
  }

  const created = await api("POST", "/api/session", { location: { directory: projectDir }, model: { id: "mock-1", providerID: "mock" } });
  const sessionID = created?.data?.id;
  check("session created via v2 API", typeof sessionID === "string" && sessionID.startsWith("ses_"), sessionID);

  const listMessages = async (sid) => (await api("GET", `/api/session/${sid}/message?order=asc&limit=200`))?.data ?? [];
  const textOf = (m) => {
    if (typeof m?.text === "string") return m.text;
    if (Array.isArray(m?.content)) {
      return m.content
        .map((p) => (typeof p?.text === "string" ? p.text : ""))
        .join("");
    }
    return "";
  };
  const waitForAssistantText = async (sid, needle, timeoutMs = 45000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const msgs = await listMessages(sid);
      const found = msgs.some((m) => m?.type === "assistant" && textOf(m).includes(needle));
      if (found) return msgs;
      await sleep(150);
    }
    return await listMessages(sid);
  };

  const p1 = await api("POST", `/api/session/${sessionID}/prompt`, { text: "Store that this project uses bun instead of npm as a project Known Facts memory, then reply with only: SAVED" });
  const msgsAfter1 = await waitForAssistantText(sessionID, "SAVED");
  check("turn1 prompt reached model and final SAVED returned", msgsAfter1.some((m) => m?.type === "assistant" && textOf(m).includes("SAVED")));
  const p2 = await api("POST", `/api/session/${sessionID}/prompt`, { text: "Store a session-only note TEMPORARY_SESSION_NOTE with scope session, then reply with only: DONE" });
  const msgsAfter2 = await waitForAssistantText(sessionID, "DONE");
  check("turn2 prompt reached model and final DONE returned", msgsAfter2.some((m) => m?.type === "assistant" && textOf(m).includes("DONE")));
  const userMsgs = msgsAfter2.filter((m) => m?.type === "user");
  const user2 = userMsgs[1]?.id ?? p2?.data?.id ?? p2?.data?.messageID;
  check("two user messages recorded with ids", userMsgs.length >= 2 && typeof user2 === "string" && user2.startsWith("msg_"), msgsAfter2.map((m) => ({ id: m.id, type: m.type })).slice(-10));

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
  const sleepUntil = async (fn, timeoutMs = 6000) => {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      try {
        last = fn();
        if (last) return last;
      } catch {
        // DB may be busy during a write; retry
      }
      await sleep(120);
    }
    return false;
  };
  const memRows = (db) => db.prepare("SELECT id, scope, session_id, branch_id, status, content FROM memories WHERE content LIKE '%bun instead of npm%' OR content LIKE '%TEMPORARY_SESSION_NOTE%' ORDER BY created_at").all();
  const before = await sleepUntil(() => {
    const rows = queryDb(memRows);
    const fact = rows.find((r) => r.content.includes("bun instead of npm") && r.status === "active" && r.scope === "project");
    const note = rows.find((r) => r.content === "TEMPORARY_SESSION_NOTE" && r.status === "active" && r.scope === "session" && r.session_id === sessionID);
    return fact && note ? rows : null;
  });
  check("project fact and session-scoped note stored before fork/revert", !!before, before && before.length);

  // Fork the session (no boundary => through the current end); then check the child branch copy.
  const forked = await api("POST", `/api/session/${sessionID}/fork`, {});
  const childID = forked?.data?.id;
  check("fork API returned a child session", typeof childID === "string" && childID.startsWith("ses_") && childID !== sessionID, { parent: sessionID, child: childID });
  const afterFork = await sleepUntil(() => {
    const rows = queryDb(memRows);
    const childNote = rows.find((r) => r.content === "TEMPORARY_SESSION_NOTE" && r.status === "active" && r.scope === "session" && r.session_id === childID);
    const parentNote = rows.find((r) => r.content === "TEMPORARY_SESSION_NOTE" && r.status === "active" && r.scope === "session" && r.session_id === sessionID);
    return childNote && parentNote ? { rows, childNote, parentNote } : null;
  });
  check("fork event copied the session-scoped note into the child branch", !!afterFork && afterFork.childNote.branch_id === childID, afterFork && { child: afterFork.childNote, parent: afterFork.parentNote });

  // Stage and commit revert to the turn-2 user message: the checkpoint for u2 is before the turn-2 write,
  // so the session-scoped note created during turn 2 must be archived in the parent, while project fact stays.
  const staged = await api("POST", `/api/session/${sessionID}/revert/stage`, { messageID: user2 });
  check("revert stage accepted the user message id", !!staged && (staged.data?.messageID === user2 || JSON.stringify(staged).includes(user2)), staged);
  await api("POST", `/api/session/${sessionID}/revert/commit`);
  const afterRevert = await sleepUntil(() => {
    const rows = queryDb(memRows);
    const parentNote = rows.find((r) => r.content === "TEMPORARY_SESSION_NOTE" && r.scope === "session" && r.session_id === sessionID);
    const childNote = rows.find((r) => r.content === "TEMPORARY_SESSION_NOTE" && r.scope === "session" && r.session_id === childID);
    const fact = rows.find((r) => r.content.includes("bun instead of npm") && r.scope === "project");
    const revertEvents = queryDb((db) => db.prepare("SELECT COUNT(*) AS c FROM metric_events WHERE kind = 'revert_rollback'").get().c);
    return parentNote?.status === "archived" && childNote?.status === "active" && fact?.status === "active" && revertEvents >= 1
      ? { parentNote, childNote, fact, revertEvents }
      : null;
  });
  check(
    "revert rolled back parent session note while fork copy stayed active and project fact survived",
    !!afterRevert,
    {
      parent: afterRevert?.parentNote && { status: afterRevert.parentNote.status, branch: afterRevert.parentNote.branch_id },
      child: afterRevert?.childNote && { status: afterRevert.childNote.status, branch: afterRevert.childNote.branch_id },
      fact: afterRevert?.fact?.status,
      revertEvents: afterRevert?.revertEvents ?? queryDb((db) => db.prepare("SELECT COUNT(*) AS c FROM metric_events WHERE kind = 'revert_rollback'").get().c),
    },
  );

  // Fork-boundary parent/child metadata is recorded and the child is visible through the API.
  const child = await api("GET", `/api/session/${childID}`);
  check("child session is readable via API and references the parent/boundary", child?.data?.id === childID && (child?.data?.parentID === sessionID || child?.data?.fork?.sessionID === sessionID), { id: child?.data?.id, parentID: child?.data?.parentID, fork: child?.data?.fork });

  const logLines = readJsonLines(mockLog);
  const mainReqs = logLines.filter((r) => r.isMain);
  const auxReqs = logLines.filter((r) => !r.isMain);
  const stats = queryDb((db) => ({
    journal: db.prepare("SELECT COUNT(*) AS c FROM messages WHERE session_id = ?").get(sessionID).c,
    processed: db.prepare("SELECT COUNT(*) AS c FROM messages WHERE session_id = ? AND state = 'processed'").get(sessionID).c,
    checkpoints: db.prepare("SELECT COUNT(*) AS c FROM checkpoints WHERE session_id = ?").get(sessionID).c,
    adapterErrors: db.prepare("SELECT COUNT(*) AS c FROM metric_events WHERE kind = 'adapter_error'").get().c,
    totalRevert: db.prepare("SELECT COUNT(*) AS c FROM metric_events WHERE kind = 'revert_rollback'").get().c,
  }));
  check("both real user prompts journaled and processed", stats.journal === 2 && stats.processed === 2, stats);
  check("two memory checkpoints created (one per accepted prompt)", stats.checkpoints >= 2, stats.checkpoints);
  check("plugin recorded a revert_rollback event", stats.totalRevert >= 1, stats.totalRevert);
  check("no adapter errors recorded", stats.adapterErrors === 0, stats.adapterErrors);
  check("4 main model requests and title aux only (no extra summary/tool loop)", mainReqs.length === 4 && auxReqs.length <= 2, { main: mainReqs.map((r) => r.n), aux: auxReqs.length });

  const mockMainSum = mainReqs.reduce((s, r) => s + (r.usage?.prompt_tokens ?? 0), 0);
  const mockAllSum = logLines.reduce((s, r) => s + (r.usage?.prompt_tokens ?? 0), 0);
  const recorded = queryDb((db) => {
    const rows = db.prepare("SELECT input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM metric_events WHERE kind = 'request'").all();
    return rows.reduce((acc, r) => ({ input: acc.input + r.input_tokens, output: acc.output + r.output_tokens, cacheRead: acc.cacheRead + r.cache_read_tokens }), { input: 0, output: 0, cacheRead: 0 });
  });
  const mockAllOutput = logLines.reduce((s, r) => s + (r.usage?.completion_tokens ?? 0), 0);
  const mockAllCached = logLines.reduce((s, r) => s + (r.usage?.cached_tokens ?? 0), 0);
  check("recorded usage matches provider-reported totals", recorded.input === mockAllSum && recorded.output === mockAllOutput && recorded.cacheRead === mockAllCached, { recorded, mockAllSum, mockAllOutput, mockAllCached, mockMainSum });
  check(
    "follow-up provider requests contain the stored project fact / session note in the memory block",
    JSON.stringify(mainReqs[1]?.messages ?? []).includes("This project uses bun instead of npm.") &&
      JSON.stringify(mainReqs[3]?.messages ?? []).includes("TEMPORARY_SESSION_NOTE"),
  );

  report.service = { sessionID, childID, mainRequests: mainReqs.length, auxRequests: auxReqs.length, mockMainSum, mockAllSum };
}

main()
  .then(() => finish(failed ? 1 : 0))
  .catch((err) => {
    console.error("E2E harness error:", err);
    report.error = String(err && err.stack ? err.stack : err);
    finish(1);
  });
