#!/usr/bin/env node
/**
 * Real-harness end-to-end integration test for the OpenCode adapter.
 *
 * It starts the bundled deterministic mock OpenAI-compatible provider, runs the
 * REAL installed OpenCode CLI in a fully isolated XDG/HOME sandbox (never the
 * user's config, sessions, service or API keys), loads this repository's plugin
 * through a project-local `.opencode/plugins` bridge, drives two turns of a
 * tool-using conversation, and verifies both the requests OpenCode actually
 * sent to the provider and the resulting memory-engine database.
 *
 * Costs nothing and needs no API key (MOCK_API_KEY=test-key).
 *
 * Usage:
 *   node benchmark/e2e-opencode-mock.mjs [--keep] [--global-plugin] [--port 4291] [--report out.json]
 *
 * `--global-plugin` writes the bridge under the isolated XDG_CONFIG_HOME's global
 * `opencode/plugins/` directory instead of the project-local `.opencode/plugins/`,
 * verifying the global OpenCode plugin loading path without touching the real config.
 *
 * `--package-plugin` skips the bridge file and adds the repository package directory to
 * `plugins` in the isolated project's opencode.jsonc, verifying the package.json exports
 * (`./server`) loading path used by npm-installed plugins (run `npm run build` first).
 *
 * Env:
 *   OPENCODE_BIN  path to the opencode executable (auto-detected when omitted)
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const args = process.argv.slice(2);
const keep = args.includes("--keep");
const globalPlugin = args.includes("--global-plugin");
const packagePlugin = args.includes("--package-plugin");
const proactive = args.includes("--proactive");
const portIdx = args.indexOf("--port");
const port = Number(portIdx >= 0 ? args[portIdx + 1] : process.env.E2E_PORT || 4291);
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

const root = mkdtempSync(join(tmpdir(), "am-oc-e2e-"));
const projectDir = join(root, "proj");
const pluginDir = globalPlugin
  ? join(root, "cfg", "opencode", "plugins", "adaptive-memory-engine")
  : join(projectDir, ".opencode", "plugins", "adaptive-memory-engine");
const dataDir = join(root, "am-data");
const mockLog = join(root, "mock-requests.jsonl");
const mockScript = join(root, "mock-script.json");
const mockOut = join(root, "mock-out.log");
const mockErr = join(root, "mock-err.log");
mkdirSync(projectDir, { recursive: true });
if (!packagePlugin) mkdirSync(pluginDir, { recursive: true });
mkdirSync(dataDir, { recursive: true });

const opencodeBin = findOpencode();
let mockProc;
let report = { root, checks, ok: false };

function writeNoBom(path, content) {
  writeFileSync(path, content, { encoding: "utf8" });
  // writeFileSync never adds a BOM; explicit for clarity.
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
  //    or, in --package-plugin mode, load the built package directory through its package.json exports.
  if (!packagePlugin) {
    const adapterIndex = join(repoRoot, "src", "adapters", "opencode", "index.ts");
    let rel = relative(pluginDir, adapterIndex).split(sep).join("/");
    if (!rel.startsWith(".")) rel = "./" + rel;
    writeNoBom(join(pluginDir, "index.ts"), `export { default } from ${JSON.stringify(rel)};\n`);
  }

  // 2) engine config in the isolated data dir
  writeNoBom(
    join(dataDir, "config.json"),
    JSON.stringify(
      {
        budgets: { minTokens: 500, maxTokens: 32000, defaultTokens: 8000, reserveOutputTokens: 0, safetyMarginRatio: 0 },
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
        compaction: {
          replaceNative: true,
          fallbackEnabled: true,
          ...(proactive || process.env.E2E_PROACTIVE_MIN_MESSAGES
            ? {
                proactive: true,
                proactiveMinArchivedMessages: Number(process.env.E2E_PROACTIVE_MIN_MESSAGES || 12),
                proactiveMaxChars: 100000,
                proactiveCooldownMs: 0,
              }
            : {}),
        },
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
            models: { "mock-1": { name: "Mock 1", limit: { context: 1_000_000, input: 1_000_000 } } },
          },
        },
        compaction: { auto: false },
        ...(packagePlugin ? { plugins: [repoRoot] } : {}),
      },
      null,
      2,
    ),
  );

  // 4) big file so old tool output compression is exercised
  const bigLines = Array.from({ length: 400 }, (_, i) => `line ${i + 1} : lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua`);
  const bigPath = join(projectDir, "big.txt");
  writeNoBom(bigPath, bigLines.join("\n"));

  // 5) deterministic mock provider script (5 main requests across 2 turns)
  const script = {
    auxContent: "Mock Title",
    responses: [
      {
        tool_calls: [
          {
            id: "call_mem_1",
            name: "memory",
            arguments: {
              ops: [
                {
                  op: "insert",
                  record: {
                    category: "Known Facts",
                    content: "This project uses bun instead of npm.",
                    importance: 0.9,
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 1000, completion_tokens: 20, cached_tokens: 0 },
      },
      {
        tool_calls: [{ id: "call_read_1", name: "read", arguments: { path: bigPath } }],
        usage: { prompt_tokens: 1100, completion_tokens: 30, cached_tokens: 800 },
      },
      { content: "I saved the note and read big.txt.", usage: { prompt_tokens: 1300, completion_tokens: 40, cached_tokens: 900 } },
      {
        tool_calls: [{ id: "call_search_1", name: "memory_search", arguments: { query: "bun" } }],
        usage: { prompt_tokens: 900, completion_tokens: 15, cached_tokens: 700 },
      },
      {
        content: "This project uses bun instead of npm. big.txt has 400 lines.",
        usage: { prompt_tokens: 950, completion_tokens: 25, cached_tokens: 650 },
      },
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

  const runTurn = (args, label) => {
    const res = spawnSync(opencodeBin, args, { cwd: projectDir, env, encoding: "utf8", timeout: 180_000, windowsHide: true });
    writeNoBom(join(root, `${label}.out.txt`), res.stdout || "");
    writeNoBom(join(root, `${label}.err.txt`), res.stderr || "");
    const events = [];
    for (const line of String(res.stdout || "").split(/\r?\n/)) {
      const t = line.trim();
      if (!t.startsWith("{")) continue;
      try {
        events.push(JSON.parse(t));
      } catch {
        // ignore non-JSON noise
      }
    }
    return { status: res.status, stdout: res.stdout || "", stderr: res.stderr || "", events };
  };

  // Turn 1
  const turn1 = runTurn(
    ["run", "--standalone", "--format", "json", "--auto", "-m", "mock/mock-1", "Remember: this project uses bun instead of npm. Then read big.txt."],
    "turn1",
  );
  check("turn1 exit code 0", turn1.status === 0, { status: turn1.status, stderr: turn1.stderr.slice(-600) });
  const sessionID = (turn1.events.find((e) => typeof e.sessionID === "string") || {}).sessionID;
  check("turn1 produced a session id", typeof sessionID === "string" && sessionID.startsWith("ses_"), sessionID);
  const turn1Texts = turn1.events.filter((e) => e.type === "text").map((e) => e.part?.text ?? "");
  check("turn1 final assistant text present", turn1Texts.some((t) => t.includes("I saved the note and read big.txt")), turn1Texts);

  // Turn 2 continues the same session (a new plugin process; tests cumulative usage baseline seeding)
  const turn2 = runTurn(
    ["run", "--standalone", "--format", "json", "--auto", "--session", String(sessionID), "-m", "mock/mock-1", "What do you remember about the project tooling? Search memory and tell me."],
    "turn2",
  );
  check("turn2 exit code 0", turn2.status === 0, { status: turn2.status, stderr: turn2.stderr.slice(-600) });
  const turn2Texts = turn2.events.filter((e) => e.type === "text").map((e) => e.part?.text ?? "");
  check("turn2 final assistant text present", turn2Texts.some((t) => t.includes("This project uses bun instead of npm")), turn2Texts);

  // 8) inspect what the provider actually received
  const logLines = existsSync(mockLog) ? readFileSync(mockLog, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : [];
  const mainReqs = logLines.filter((r) => r.isMain);
  const auxReqs = logLines.filter((r) => !r.isMain);
  console.log(`provider requests: main=${mainReqs.length} aux=${auxReqs.length}`);
  check("5 main model requests reached the mock provider", mainReqs.length === 5, mainReqs.map((r) => r.n));
  const memoryToolSet = (r) => r.toolNames.filter((t) => t.startsWith("memory") || t === "history");
  check(
    "cache-stable tool prefix: every request exposes memory, memory_search and history from the first turn, in fixed order",
    mainReqs.length > 1 &&
      mainReqs.every((r) => ["memory", "memory_search", "history"].every((t) => r.toolNames.includes(t))) &&
      mainReqs.every((r) => JSON.stringify(memoryToolSet(r)) === JSON.stringify(memoryToolSet(mainReqs[0]))),
    mainReqs.map((r) => ({ n: r.n, tools: memoryToolSet(r) })),
  );
  const req0 = mainReqs[0];
  const reqTurn1Final = mainReqs[2];
  const reqTurn2First = mainReqs[3];
  const reqTurn2Final = mainReqs[4];
  check("memory tool call returned ok:true to the model", JSON.stringify(reqTurn1Final?.messages ?? []).includes('\\"ok\\":true') || JSON.stringify(reqTurn1Final?.messages ?? []).includes('"ok":true'));
  const turn1FinalJson = JSON.stringify(reqTurn1Final?.messages ?? []);
  check("read tool result was delivered in full on turn 1", turn1FinalJson.includes("line 100 :") && (reqTurn1Final?.promptChars ?? 0) > 40_000, { promptChars: reqTurn1Final?.promptChars });
  check("memory tools were not called through Code Mode tool-repair workaround", !turn1FinalJson.includes("<tool-repair>"));
  // turn 2 first request: compressed old read result + memory block on last user message
  const t2msgs = reqTurn2First?.messages ?? [];
  const systemMsgs = t2msgs.filter((m) => m.role === "system" || m.role === "developer");
  const systemJson = JSON.stringify(systemMsgs);
  check("memory block is NOT injected into the system prompt (cache-stable system)", !systemJson.includes("Adaptive Memory") && !systemJson.includes("This project uses bun"));
  const lastMsg = t2msgs[t2msgs.length - 1];
  const lastMsgJson = JSON.stringify(lastMsg ?? {});
  check(
    "memory block is sent as a trailing user-role message after the real user message",
    lastMsg?.role === "user" && lastMsgJson.includes("<adaptive-memory>") && lastMsgJson.includes("Adaptive Memory") && lastMsgJson.includes("This project uses bun instead of npm."),
    { chars: lastMsgJson.length },
  );
  const realUser = [...t2msgs].reverse().find((m) => m.role === "user" && !JSON.stringify(m).includes("<adaptive-memory>"));
  check(
    "real user message is unmodified so earlier history keeps a stable cache prefix",
    !!realUser && JSON.stringify(realUser).includes("What do you remember") && !JSON.stringify(realUser).includes("adaptive-memory"),
    realUser ? JSON.stringify(realUser).slice(0, 160) : null,
  );
  const toolMsgs = t2msgs.filter((m) => m.role === "tool");
  const archivedToolMsg = toolMsgs.find((m) => m.tool_call_id === "call_read_1") ?? toolMsgs.find((m) => JSON.stringify(m).includes("tool output archived as out_"));
  check("old big tool output was compressed into an archive note", !!archivedToolMsg && JSON.stringify(archivedToolMsg).includes("tool output archived as out_") && JSON.stringify(archivedToolMsg).length < 3000, archivedToolMsg ? JSON.stringify(archivedToolMsg).length : null);
  check(
    "turn 2 request is much smaller than turn 1 final request",
    (reqTurn2First?.promptChars ?? 0) < (reqTurn1Final?.promptChars ?? 0) - 30_000,
    { turn1Final: reqTurn1Final?.promptChars, turn2First: reqTurn2First?.promptChars },
  );
  check("memory_search tool result returned the stored fact", JSON.stringify(reqTurn2Final?.messages ?? []).includes("bun instead of npm"));
  check("read tool call was archived by call id", JSON.stringify(reqTurn2First?.messages ?? []).includes("archived as out_"));

  // 9) inspect the engine database
  const { MemoryEngine, formatMetricsReport } = await import(pathToFileURL(join(repoRoot, "src", "core", "index.ts")).href);
  const { toolOutputArchiveId } = await import(pathToFileURL(join(repoRoot, "src", "adapters", "opencode", "messages.ts")).href);
  const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
  try {
    const projectId = engine.journal.listMessages(sessionID).length ? engine.journal.listMessages(sessionID)[0].projectId : "";
    const jmsgs = engine.journal.listMessages(sessionID);
    check("both user prompts were journaled", jmsgs.length === 2 && jmsgs[0].content.includes("bun instead of npm") && jmsgs[1].content.includes("What do you remember"), jmsgs.map((m) => ({ seq: m.seq, state: m.state })));
    check("journal messages reached processed state", jmsgs.every((m) => m.state === "processed"), jmsgs.map((m) => m.state));
    const memories = engine.memory.list({ projectId, statuses: ["active"] }, { limit: 50 });
    const fact = memories.find((m) => m.content.includes("This project uses bun instead of npm."));
    check("memory tool insert persisted as project-scoped record", !!fact && fact.scope === "project" && fact.trust === "model", fact ? { id: fact.id, scope: fact.scope, trust: fact.trust } : null);
    check("memory record points at the source journal message", !!fact && (fact.sourceMessageId === jmsgs[0].messageId || fact.originSeq === jmsgs[0].seq), fact ? { sourceMessageId: fact.sourceMessageId, originSeq: fact.originSeq } : null);
    const expectedOutId = toolOutputArchiveId(sessionID, "call_read_1");
    const readOut = engine.archive.getToolOutput(expectedOutId) ?? engine.archive.findToolOutputByCallId(sessionID, "call_read_1");
    check("full read tool output archived losslessly under deterministic id", !!readOut && readOut.content.includes("line 100 :") && readOut.id === expectedOutId, readOut ? { id: readOut.id, bytes: readOut.bytes } : null);
    check("archived tool output id is the one referenced in the compressed note", JSON.stringify(archivedToolMsg ?? {}).includes(`tool:${expectedOutId}`), expectedOutId);
    const cps = engine.checkpoints.list(sessionID);
    check("a memory checkpoint was created per accepted prompt", cps.length >= 2, cps.length);
    check("raw messages were archived for history search", engine.archive.sessionMessageCount(sessionID) >= 4, engine.archive.sessionMessageCount(sessionID));
    const stats = engine.stats({ projectId });
    check("context compilation ran for each main request", (stats.events.context_compile ?? 0) >= 5, stats.events.context_compile);
    check("memory tool calls were recorded", (stats.events.memory_tool_call ?? 0) >= 2, stats.events.memory_tool_call);
    check("tool output archive metric recorded", (stats.events.tool_output_archived ?? 0) >= 1, stats.events.tool_output_archived);
    if (proactive || process.env.E2E_PROACTIVE_MIN_MESSAGES) {
      check("proactive compaction requested host compaction", (stats.events.proactive_compaction_requested ?? 0) >= 1, stats.events.proactive_compaction_requested ?? 0);
      check("proactive compaction was replaced deterministically", (stats.events.compaction_replaced ?? 0) >= 1, stats.events.compaction_replaced ?? 0);
      check("TUI status snapshot was written", existsSync(join(dataDir, "tui-status.json")));
    }
    check("no adapter errors were recorded", !stats.events.adapter_error, stats.events.adapter_error);
    const mockMainSum = mainReqs.reduce((s, r) => s + (r.usage?.prompt_tokens ?? 0), 0);
    const mockAllSum = logLines.reduce((s, r) => s + (r.usage?.prompt_tokens ?? 0), 0);
    const mockAllOutput = logLines.reduce((s, r) => s + (r.usage?.completion_tokens ?? 0), 0);
    const mockAllCached = logLines.reduce((s, r) => s + (r.usage?.cached_tokens ?? 0), 0);
    check("usage was recorded as per-request deltas", stats.requests.count >= 5 && stats.requests.inputTokens >= 5250, { count: stats.requests.count, input: stats.requests.inputTokens, output: stats.requests.outputTokens, cacheRead: stats.requests.cacheReadTokens });
    check(
      "recorded tokens match provider-reported usage exactly (no cumulative double counting across plugin restarts)",
      stats.requests.inputTokens === mockAllSum && stats.requests.outputTokens === mockAllOutput && stats.requests.cacheReadTokens === mockAllCached,
      { recordedInput: stats.requests.inputTokens, mockAllSum, recordedOutput: stats.requests.outputTokens, mockAllOutput, recordedCacheRead: stats.requests.cacheReadTokens, mockAllCached, mockMainSum },
    );
    check("one usage record per provider request", stats.requests.count === logLines.length, { recorded: stats.requests.count, providerRequests: logLines.length });
    report.metricsReport = formatMetricsReport(stats);
    report.service = { sessionID, projectId, mainRequests: mainReqs.length, auxRequests: auxReqs.length, mockMainSum, mockAllSum };
    console.log("\n" + report.metricsReport + "\n");
    console.log(`turn1Final promptChars=${reqTurn1Final?.promptChars} turn2First promptChars=${reqTurn2First?.promptChars} (${(100 - (100 * (reqTurn2First?.promptChars ?? 0)) / (reqTurn1Final?.promptChars ?? 1)).toFixed(1)}% smaller)`);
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
