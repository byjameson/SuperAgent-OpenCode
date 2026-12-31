#!/usr/bin/env node
/**
 * Real-harness E2E test for cold-start lazy tool exposure within a SINGLE first turn.
 *
 * One user prompt drives the scripted mock model through three large `read` calls in the
 * same turn. The engine compresses the first old tool output into an archive note while
 * the session is still on its first prompt (no memory write, no second user prompt yet).
 * The adapter must expose `memory_search`/`history` as soon as the compiled request
 * references archived data, so the model can call `history` in that same first turn and
 * recover the archived line.
 *
 * Costs nothing and needs no API key (MOCK_API_KEY=test-key).
 *
 * Usage:
 *   node benchmark/e2e-long-first-turn-mock.mjs [--keep] [--port 4293] [--report out.json]
 *
 * Env:
 *   OPENCODE_BIN  path to the opencode executable (auto-detected when omitted)
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const args = process.argv.slice(2);
const keep = args.includes("--keep");
const portIdx = args.indexOf("--port");
const port = Number(portIdx >= 0 ? args[portIdx + 1] : process.env.E2E_PORT || 4293);
const reportIdx = args.indexOf("--report");
const reportPath = reportIdx >= 0 ? args[reportIdx + 1] : "";

const checks = [];
let failed = false;
function check(name, cond, detail) {
  checks.push({ name, ok: !!cond, detail });
  if (!cond) failed = true;
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail !== undefined ? `  [${typeof detail === "string" ? detail : JSON.stringify(detail)}]` : ""}`);
}

function findOpencode() {
  if (process.env.OPENCODE_BIN) return process.env.OPENCODE_BIN;
  if (process.platform === "win32") {
    const candidate = join(process.env.APPDATA || "", "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe");
    if (existsSync(candidate)) return candidate;
  }
  return "opencode";
}

const root = mkdtempSync(join(tmpdir(), "am-oc-longturn-"));
const projectDir = join(root, "proj");
const pluginDir = join(projectDir, ".opencode", "plugins", "adaptive-memory-engine");
const dataDir = join(root, "am-data");
const mockLog = join(root, "mock-requests.jsonl");
const mockScript = join(root, "mock-script.json");
const mockOut = join(root, "mock-out.log");
const mockErr = join(root, "mock-err.log");
mkdirSync(pluginDir, { recursive: true });
mkdirSync(dataDir, { recursive: true });

const opencodeBin = findOpencode();
let mockProc;
let report = { root, checks, ok: false };

function writeNoBom(path, content) {
  writeFileSync(path, content, { encoding: "utf8" });
}

function finish(exitCode) {
  report.ok = !failed;
  report.checks = checks;
  if (reportPath) writeNoBom(reportPath, JSON.stringify(report, null, 2));
  if (mockProc && !mockProc.killed) {
    try {
      mockProc.kill();
    } catch {
      // ignore
    }
  }
  if (!keep && !failed) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows may keep handles briefly; ignore.
    }
  } else {
    console.log(`Kept sandbox: ${root}`);
  }
  process.exit(exitCode);
}

async function main() {
  // 1) plugin bridge inside the isolated project (imports this repository's adapter directly; no copy/drift)
  const adapterIndex = join(repoRoot, "src", "adapters", "opencode", "index.ts");
  let rel = relative(pluginDir, adapterIndex).split(sep).join("/");
  if (!rel.startsWith(".")) rel = "./" + rel;
  writeNoBom(join(pluginDir, "index.ts"), `export { default } from ${JSON.stringify(rel)};\n`);

  // 2) small-budget engine config: with keepRecentMessages=2 and 300-line files, the first
  // read result leaves the recent window on main request n=2 and must be compressed.
  writeNoBom(
    join(dataDir, "config.json"),
    JSON.stringify(
      {
        budgets: { minTokens: 500, maxTokens: 32000, defaultTokens: 4000, reserveOutputTokens: 0, safetyMarginRatio: 0 },
        memoryInjection: { enabled: true, maxTokens: 600, maxRecords: 20, minImportance: 0.1, includeCategories: [] },
        context: {
          keepRecentMessages: 2,
          keepAllUserMessages: true,
          compressOldToolOutputs: true,
          toolOutputRecentWindow: 1,
          compressedToolPreviewChars: 120,
          dropOldAssistantAfterMessages: 2,
        },
        promptOptimizer: { mode: "minimal", blockedSources: [], allowedSources: [], protectedPrefixes: ["core/"] },
        compaction: { replaceNative: true, fallbackEnabled: true },
        environment: { trackToolFiles: true, verifyOnIdle: true, idleVerifyMinIntervalMs: 0, maxFilesPerRevalidate: 50 },
        queue: { injectPending: true, recoverOnOpen: true },
      },
      null,
      2,
    ),
  );

  // 3) project config: local mock provider, no real network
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

  // 4) three ~300-line files (fit OpenCode's single read output, large enough to compress).
  const bigPaths = [];
  for (let fileNo = 1; fileNo <= 3; fileNo++) {
    const lines = Array.from({ length: 300 }, (_, i) => {
      if (fileNo === 1 && i === 149) return "FINAL_LINE_1: archived secret payload";
      return `big${fileNo} line ${String(i + 1).padStart(3, "0")} : ${"lorem ipsum dolor sit amet ".repeat(4)}`;
    });
    const p = join(projectDir, `big${fileNo}.txt`);
    writeNoBom(p, lines.join("\n"));
    bigPaths.push(p);
  }

  // 5) deterministic mock provider script: 5 main requests, all inside ONE user turn.
  const script = {
    auxContent: "Mock Title",
    responses: [
      { tool_calls: [{ id: "call_read_1", name: "read", arguments: { path: bigPaths[0] } }], usage: { prompt_tokens: 1000, completion_tokens: 20, cached_tokens: 0 } },
      { tool_calls: [{ id: "call_read_2", name: "read", arguments: { path: bigPaths[1] } }], usage: { prompt_tokens: 1100, completion_tokens: 20, cached_tokens: 400 } },
      { tool_calls: [{ id: "call_read_3", name: "read", arguments: { path: bigPaths[2] } }], usage: { prompt_tokens: 1200, completion_tokens: 20, cached_tokens: 500 } },
      { tool_calls: [{ id: "call_hist_1", name: "history", arguments: { action: "search", query: "FINAL_LINE_1" } }], usage: { prompt_tokens: 1300, completion_tokens: 20, cached_tokens: 600 } },
      { content: "FINAL_LINE_1: archived secret payload", usage: { prompt_tokens: 1400, completion_tokens: 25, cached_tokens: 700 } },
    ],
  };
  writeNoBom(mockScript, JSON.stringify(script, null, 2));

  // 6) isolated OpenCode environment (never touches real config/service on port 28894)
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
    ADAPTIVE_MEMORY_DEBUG: process.env.ADAPTIVE_MEMORY_DEBUG ?? "",
  };
  for (const k of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "HOME", "USERPROFILE"]) mkdirSync(env[k], { recursive: true });

  // 7) start mock provider
  const out = (await import("node:fs")).openSync(mockOut, "w");
  const err = (await import("node:fs")).openSync(mockErr, "w");
  mockProc = spawn(process.execPath, [join(repoRoot, "benchmark", "mock-provider.mjs")], {
    env: { ...process.env, MOCK_PORT: String(port), MOCK_LOG: mockLog, MOCK_SCRIPT: mockScript },
    stdio: ["ignore", out, err],
    windowsHide: true,
  });
  let listening = false;
  for (let i = 0; i < 60 && !listening; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/models`);
      listening = res.ok;
    } catch {
      // not ready yet
    }
  }
  if (!listening) throw new Error(`mock provider failed to start: ${readFileSync(mockErr, "utf8")}`);
  console.log(`sandbox=${root}`);
  console.log(`opencode=${opencodeBin} mock=http://127.0.0.1:${port}`);

  // 8) run ONE real OpenCode turn; the scripted model does 3 reads + 1 history call + final answer
  const turn = spawnSync(
    opencodeBin,
    [
      "run",
      "--standalone",
      "--format",
      "json",
      "--auto",
      "-m",
      "mock/mock-1",
      "Read big1.txt, then big2.txt, then big3.txt with the read tool. Then search history for FINAL_LINE_1 and reply with the exact final line.",
    ],
    { cwd: projectDir, env, encoding: "utf8", timeout: 180_000, windowsHide: true },
  );
  writeNoBom(join(root, "turn.out.txt"), turn.stdout || "");
  writeNoBom(join(root, "turn.err.txt"), turn.stderr || "");
  const events = [];
  for (const line of String(turn.stdout || "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      events.push(JSON.parse(t));
    } catch {
      // ignore non-JSON noise
    }
  }
  check("single-turn exit code 0", turn.status === 0, { status: turn.status, stderr: String(turn.stderr || "").slice(-600) });
  const sessionID = (events.find((e) => typeof e.sessionID === "string") || {}).sessionID;
  check("turn produced a session id", typeof sessionID === "string" && sessionID.startsWith("ses_"), sessionID);
  const texts = events.filter((e) => e.type === "text").map((e) => e.part?.text ?? "");
  check("final assistant text present", texts.some((t) => t.includes("FINAL_LINE_1")), texts.slice(-3));

  // 9) inspect what the mock provider actually received
  const logLines = existsSync(mockLog) ? readFileSync(mockLog, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : [];
  const mainReqs = logLines.filter((r) => r.isMain);
  const auxReqs = logLines.filter((r) => !r.isMain);
  console.log(`provider requests: main=${mainReqs.length} aux=${auxReqs.length}`);
  const memoryTools = (r) => ["memory", "memory_search", "history"].filter((t) => (r?.toolNames ?? []).includes(t));
  console.log("memory tools by request:", JSON.stringify(mainReqs.map((r) => ({ n: r.n, tools: memoryTools(r) }))));
  check("5 main model requests reached the mock provider in one turn", mainReqs.length === 5, mainReqs.map((r) => r.n));
  const req0 = mainReqs[0];
  const req1 = mainReqs[1];
  const req2 = mainReqs[2];
  const req3 = mainReqs[3];
  const req4 = mainReqs[4];
  const allTools = ["memory", "memory_search", "history"];
  check(
    "cache-stable prefix: request n=0 already exposes all three memory tools in fixed order",
    JSON.stringify(memoryTools(req0)) === JSON.stringify(allTools),
    memoryTools(req0),
  );
  check(
    "before any compression request n=1 keeps the exact same stable tool list",
    JSON.stringify(memoryTools(req1)) === JSON.stringify(memoryTools(req0)),
    { tools: memoryTools(req1), hasNote: JSON.stringify(req1?.messages ?? []).includes("tool output archived as out_") },
  );
  const req2Json = JSON.stringify(req2?.messages ?? []);
  const noteInReq2 = req2Json.includes("tool output archived as out_");
  check("first archive note appears while still in the first turn", noteInReq2 && req2Json.includes("FINAL_LINE_1"), {
    promptChars: req2?.promptChars,
    compressedRefs: (req2?.messages ?? []).filter((m) => JSON.stringify(m).includes("tool output archived as out_")).length,
  });
  check(
    "the request that first contains an archive note also exposes memory_search and history",
    memoryTools(req2).includes("memory_search") && memoryTools(req2).includes("history"),
    memoryTools(req2),
  );
  check("the history tool is called mid-turn and exposes all three memory tools", memoryTools(req3).includes("history") && memoryTools(req3).includes("memory_search"), memoryTools(req3));
  const req4Json = JSON.stringify(req4?.messages ?? []);
  check("history search returned the archived secret to the model", req4Json.includes("FINAL_LINE_1") && req4Json.includes("call_hist_1"), {
    promptChars: req4?.promptChars,
    historyResultChars: (JSON.stringify(req4?.messages ?? []).match(/FINAL_LINE_1/g) ?? []).length,
  });

  // 10) inspect the engine database
  const { MemoryEngine, formatMetricsReport } = await import(pathToFileURL(join(repoRoot, "src", "core", "index.ts")).href);
  const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
  try {
    const jmsgs = engine.journal.listMessages(sessionID);
    const projectId = jmsgs[0]?.projectId ?? "";
    check("exactly one user prompt was journaled (same turn)", jmsgs.length === 1 && jmsgs[0].content.includes("Read big1.txt"), jmsgs.map((m) => ({ seq: m.seq, state: m.state })));
    check("the user prompt reached processed state", jmsgs.every((m) => m.state === "processed"), jmsgs.map((m) => m.state));
    check("all three read tool outputs were archived losslessly", engine.archive.sessionMessageCount(sessionID) >= 7, engine.archive.sessionMessageCount(sessionID));
    const stats = engine.stats({ projectId });
    check("history tool call was recorded", (stats.events.memory_tool_call ?? 0) >= 1, stats.events.memory_tool_call);
    check("context compilation ran for each main request", (stats.events.context_compile ?? 0) >= 5, stats.events.context_compile);
    check("no adapter errors were recorded", !stats.events.adapter_error, stats.events.adapter_error);
    const mockMainSum = mainReqs.reduce((s, r) => s + (r.usage?.prompt_tokens ?? 0), 0);
    const mockAllSum = logLines.reduce((s, r) => s + (r.usage?.prompt_tokens ?? 0), 0);
    const mockAllOutput = logLines.reduce((s, r) => s + (r.usage?.completion_tokens ?? 0), 0);
    const mockAllCached = logLines.reduce((s, r) => s + (r.usage?.cached_tokens ?? 0), 0);
    check(
      "recorded tokens match provider-reported usage exactly",
      stats.requests.inputTokens === mockAllSum && stats.requests.outputTokens === mockAllOutput && stats.requests.cacheReadTokens === mockAllCached,
      { recordedInput: stats.requests.inputTokens, mockAllSum, recordedOutput: stats.requests.outputTokens, mockAllOutput, recordedCacheRead: stats.requests.cacheReadTokens, mockAllCached, mockMainSum },
    );
    check("one usage record per provider request", stats.requests.count === logLines.length, { recorded: stats.requests.count, providerRequests: logLines.length });
    report.metricsReport = formatMetricsReport(stats);
    report.service = { sessionID, projectId, mainRequests: mainReqs.length, auxRequests: auxReqs.length, mockMainSum, mockAllSum };
    console.log("\n" + report.metricsReport + "\n");
  } finally {
    engine.close();
  }
}

main()
  .then(() => finish(failed ? 1 : 0))
  .catch((err) => {
    console.error("E2E harness error:", err);
    report.error = String(err && err.stack ? err.stack : err);
    finish(1);
  });
