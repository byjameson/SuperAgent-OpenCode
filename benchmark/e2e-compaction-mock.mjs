#!/usr/bin/env node
/**
 * Real-harness end-to-end test for compaction replacement in the OpenCode adapter.
 *
 * A second isolated OpenCode sandbox uses a mock model with a deliberately small
 * context window (12000 tokens) and `compaction.auto: true`. Turn 1 inserts a memory
 * record and reads a ~51 KB file, which pushes the session over the window and makes
 * OpenCode v2.5.1 auto-compact. The adapter's `compaction` hook answers with the
 * deterministic structured-memory reconstruction, so OpenCode must NOT send a
 * summary request to the model provider. Turn 2 continues the session and verifies
 * the reconstructed summary reached the model while the original tool output is
 * still recoverable from the lossless archive.
 *
 * Costs nothing and needs no API key (MOCK_API_KEY=test-key).
 *
 * Usage:
 *   node benchmark/e2e-compaction-mock.mjs [--keep] [--port 4295] [--report out.json]
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const args = process.argv.slice(2);
const keep = args.includes("--keep");
const portIdx = args.indexOf("--port");
const port = Number(portIdx >= 0 ? args[portIdx + 1] : process.env.E2E_COMPACT_PORT || 4295);
const reportIdx = args.indexOf("--report");
const reportPath = reportIdx >= 0 ? args[reportIdx + 1] : "";

/** Small enough that the ~51 KB tool output overflows it, large enough that the first request does not. */
const CONTEXT_LIMIT = 12_000;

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

const root = mkdtempSync(join(tmpdir(), "am-oc-compact-"));
const projectDir = join(root, "proj");
const pluginDir = join(projectDir, ".opencode", "plugins", "adaptive-memory-engine");
const dataDir = join(root, "am-data");
const mockLog = join(root, "mock-requests.jsonl");
const mockScript = join(root, "mock-script.json");
mkdirSync(pluginDir, { recursive: true });
mkdirSync(dataDir, { recursive: true });

const opencodeBin = findOpencode();
let mockProc;
const report = { root, contextLimit: CONTEXT_LIMIT, checks, ok: false };

function finish(exitCode) {
  report.ok = !failed;
  report.checks = checks;
  if (reportPath) writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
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
  // 1) project-local plugin bridge importing this repository's adapter directly
  const adapterIndex = join(repoRoot, "src", "adapters", "opencode", "index.ts");
  let rel = relative(pluginDir, adapterIndex).split(sep).join("/");
  if (!rel.startsWith(".")) rel = "./" + rel;
  writeFileSync(join(pluginDir, "index.ts"), `export { default } from ${JSON.stringify(rel)};\n`, "utf8");

  // 2) engine config in the isolated data dir
  writeFileSync(
    join(dataDir, "config.json"),
    JSON.stringify(
      {
        budgets: { minTokens: 500, maxTokens: 32000, defaultTokens: 32000, reserveOutputTokens: 0, safetyMarginRatio: 0 },
        memoryInjection: { enabled: true, maxTokens: 600, maxRecords: 20, minImportance: 0.1, includeCategories: [] },
        context: {
          keepRecentMessages: 2,
          keepAllUserMessages: true,
          compressOldToolOutputs: true,
          toolOutputRecentWindow: 1,
          compressedToolPreviewChars: 120,
          dropOldAssistantAfterMessages: 2,
        },
        compaction: { replaceNative: true, fallbackEnabled: true },
        environment: { trackToolFiles: true, verifyOnIdle: true, idleVerifyMinIntervalMs: 0, maxFilesPerRevalidate: 50 },
      },
      null,
      2,
    ),
    "utf8",
  );

  // 3) project config: mock provider with a small declared context window + auto compaction
  writeFileSync(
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
            models: { "mock-1": { name: "Mock 1", limit: { context: CONTEXT_LIMIT, output: 1000 } } },
          },
        },
        compaction: { auto: true },
      },
      null,
      2,
    ),
    "utf8",
  );

  // 4) big file and deterministic provider script (4 main requests + 1 title request)
  const bigLines = Array.from(
    { length: 400 },
    (_, i) => `line ${i + 1} : lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua`,
  );
  const bigPath = join(projectDir, "big.txt");
  writeFileSync(bigPath, bigLines.join("\n"), "utf8");

  writeFileSync(
    mockScript,
    JSON.stringify(
      {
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
                      record: { category: "Known Facts", content: "This project uses bun instead of npm.", importance: 0.9 },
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
          { content: "After compaction I remember bun and big.txt.", usage: { prompt_tokens: 900, completion_tokens: 15, cached_tokens: 700 } },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );

  // 5) isolated OpenCode environment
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

  // 6) start mock provider
  const outFd = openSync(join(root, "mock.out.log"), "w");
  const errFd = openSync(join(root, "mock.err.log"), "w");
  mockProc = spawn(process.execPath, [join(repoRoot, "benchmark", "mock-provider.mjs")], {
    env: { ...process.env, MOCK_PORT: String(port), MOCK_LOG: mockLog, MOCK_SCRIPT: mockScript },
    stdio: ["ignore", outFd, errFd],
    windowsHide: true,
  });
  closeSync(outFd);
  closeSync(errFd);
  let listening = false;
  for (let i = 0; i < 60 && !listening; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      listening = (await fetch(`http://127.0.0.1:${port}/v1/models`)).ok;
    } catch {
      // not ready yet
    }
  }
  if (!listening) throw new Error(`mock provider failed to start: ${readFileSync(join(root, "mock.err.log"), "utf8")}`);
  console.log(`sandbox=${root}`);
  console.log(`opencode=${opencodeBin} mock=http://127.0.0.1:${port} contextLimit=${CONTEXT_LIMIT}`);

  const runTurn = (cliArgs, label) => {
    const res = spawnSync(opencodeBin, cliArgs, { cwd: projectDir, env, encoding: "utf8", timeout: 180_000, windowsHide: true });
    writeFileSync(join(root, `${label}.out.txt`), res.stdout || "", "utf8");
    writeFileSync(join(root, `${label}.err.txt`), res.stderr || "", "utf8");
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
    return { status: res.status, stderr: res.stderr || "", events };
  };

  // Turn 1: memory insert + large read -> OpenCode auto-compacts
  const turn1 = runTurn(
    ["run", "--standalone", "--format", "json", "--auto", "-m", "mock/mock-1", "Remember: this project uses bun instead of npm. Then read big.txt."],
    "turn1",
  );
  check("turn1 exit code 0", turn1.status === 0, { status: turn1.status, stderr: turn1.stderr.slice(-600) });
  const sessionID = (turn1.events.find((e) => typeof e.sessionID === "string") || {}).sessionID;
  check("turn1 produced a session id", typeof sessionID === "string" && sessionID.startsWith("ses_"), sessionID);
  const turn1Texts = turn1.events.filter((e) => e.type === "text").map((e) => e.part?.text ?? "");
  check("turn1 final assistant text present", turn1Texts.some((t) => t.includes("I saved the note and read big.txt")), turn1Texts);

  // Turn 2: continues after compaction
  const turn2 = runTurn(
    ["run", "--standalone", "--format", "json", "--auto", "--session", String(sessionID), "-m", "mock/mock-1", "Continue after compaction and tell me what you remember."],
    "turn2",
  );
  check("turn2 exit code 0", turn2.status === 0, { status: turn2.status, stderr: turn2.stderr.slice(-600) });
  const turn2Texts = turn2.events.filter((e) => e.type === "text").map((e) => e.part?.text ?? "");
  check("turn2 final assistant text present", turn2Texts.some((t) => t.includes("After compaction I remember bun and big.txt")), turn2Texts);

  // 7) inspect what the provider actually received
  const logLines = existsSync(mockLog)
    ? readFileSync(mockLog, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
  const mainReqs = logLines.filter((r) => r.isMain);
  const auxReqs = logLines.filter((r) => !r.isMain);
  console.log(`provider requests: main=${mainReqs.length} aux=${auxReqs.length}`);
  check(
    "no summary LLM call was made (4 main requests + 1 title request only)",
    mainReqs.length === 4 && auxReqs.length === 1,
    { main: mainReqs.map((r) => r.n), aux: auxReqs.length },
  );
  const summaryReqs = mainReqs.filter((r) => {
    const lastUser = [...(r.messages ?? [])].reverse().find((m) => m.role === "user");
    const text = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "");
    return /summari[sz]e (the )?conversation|conversation summar/i.test(text);
  });
  check("no main request asked the model for a conversation summary", summaryReqs.length === 0, summaryReqs.map((r) => r.n));

  const reqAfterCompaction = mainReqs[2];
  const reqTurn2 = mainReqs[3];
  // Sentinel: the read output arrives as a tool result only after the read call; the compaction
  // decision happens right after it, so no provider request should contain "line 100 :".
  check(
    "no provider request ever contained the raw 51 KB tool output (compaction happened before sending it again)",
    !logLines.some((r) => JSON.stringify(r.messages ?? []).includes("line 100 :")),
    logLines.map((r) => r.promptChars),
  );

  const afterMsgs = reqAfterCompaction?.messages ?? [];
  const checkpointUser = afterMsgs.find((m) => m.role === "user" && String(m.content ?? "").includes("<conversation-checkpoint>"));
  const checkpointText = String(checkpointUser?.content ?? "");
  check("auto-compaction ran and OpenCode injected the checkpoint summary into the next request", !!checkpointUser, checkpointUser ? { chars: checkpointText.length } : null);
  check("checkpoint summary is the engine's deterministic reconstruction", checkpointText.includes("[SuperAgent — deterministic compaction reconstruction]"), checkpointText.slice(0, 220));
  check("checkpoint summary contains the structured memory record written before compaction", checkpointText.includes("This project uses bun instead of npm.") && checkpointText.includes("[Known Facts]"));
  check("checkpoint summary lists the durable-journal user request", checkpointText.includes("Remember: this project uses bun instead of npm."));
  check("deterministic summary replaces native LLM summarization (no model-generated summary text)", !checkpointText.includes("Mock Title") && (reqAfterCompaction?.messages ?? []).filter((m) => m.role === "assistant").length === 0);
  const postSystemJson = JSON.stringify(afterMsgs.filter((m) => m.role === "system" || m.role === "developer"));
  check("compaction summary is not placed in the system prompt (cache-stable)", !postSystemJson.includes("deterministic compaction reconstruction") && !postSystemJson.includes("This project uses bun"));
  check(
    "post-compaction request is small (the 51 KB history is gone from the prompt)",
    (reqAfterCompaction?.promptChars ?? 0) < 15000,
    { promptChars: reqAfterCompaction?.promptChars },
  );
  check("turn 2 request still starts from the reconstructed checkpoint", JSON.stringify(reqTurn2?.messages ?? []).includes("deterministic compaction reconstruction"), { promptChars: reqTurn2?.promptChars });
  check("turn 2 request does not contain the raw archived tool output", !JSON.stringify(reqTurn2?.messages ?? []).includes("line 100 :"));
  const turn2Msgs = reqTurn2?.messages ?? [];
  const turn2Last = turn2Msgs[turn2Msgs.length - 1];
  check(
    "turn 2 still receives the cache-aware memory block as a trailing user-role message",
    turn2Last?.role === "user" && JSON.stringify(turn2Last).includes("<adaptive-memory>") && JSON.stringify(turn2Last).includes("This project uses bun instead of npm."),
    { chars: JSON.stringify(turn2Last ?? {}).length },
  );

  // 8) inspect the engine database
  const { MemoryEngine, formatMetricsReport } = await import(pathToFileURL(join(repoRoot, "src", "core", "index.ts")).href);
  const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
  try {
    const jmsgs = engine.journal.listMessages(sessionID);
    check(
      "only real user prompts were journaled; the synthetic checkpoint message was not",
      jmsgs.length === 2 && jmsgs[0].content.includes("bun instead of npm") && jmsgs[1].content.includes("Continue after compaction") && !jmsgs.some((m) => m.content.includes("<conversation-checkpoint>")),
      jmsgs.map((m) => ({ seq: m.seq, state: m.state, preview: m.content.slice(0, 40) })),
    );
    check("journal messages reached processed state", jmsgs.every((m) => m.state === "processed"), jmsgs.map((m) => m.state));
    const projectId = jmsgs[0]?.projectId ?? "";
    const stats = engine.stats({ projectId });
    const compactionEvents = engine.db.all("SELECT data_json FROM metric_events WHERE kind = 'compaction_replaced' AND session_id = ?", sessionID);
    check("adapter recorded exactly one replaced compaction", compactionEvents.length === 1, compactionEvents.length);
    const compactionData = compactionEvents.length ? JSON.parse(compactionEvents[0].data_json) : {};
    check("replaced compaction was built from >= 1 memory record", (compactionData.memoryRecords ?? 0) >= 1 && !!compactionData.memoryBlockVersion, compactionData);
    check("native fallback was never needed", !stats.events.compaction_native_fallback && !stats.events.adapter_error, { fallback: stats.events.compaction_native_fallback ?? 0, adapterError: stats.events.adapter_error ?? 0 });
    check("no native-allowed compaction was recorded", !stats.events.compaction_native_allowed, stats.events.compaction_native_allowed ?? 0);
    const expectedOutId = (await import(pathToFileURL(join(repoRoot, "src", "adapters", "opencode", "messages.ts")).href)).toolOutputArchiveId(sessionID, "call_read_1");
    const readOut = engine.archive.getToolOutput(expectedOutId) ?? engine.archive.findToolOutputByCallId(sessionID, "call_read_1");
    check("the 51 KB tool output is still recoverable losslessly from the archive after compaction", !!readOut && readOut.content.includes("line 100 :") && readOut.bytes > 40000, readOut ? { id: readOut.id, bytes: readOut.bytes } : null);
    check("checkpoint-archived messages were archived for history search", engine.archive.sessionMessageCount(sessionID) >= 3, engine.archive.sessionMessageCount(sessionID));

    const mockAllSum = logLines.reduce((s, r) => s + (r.usage?.prompt_tokens ?? 0), 0);
    const mockAllOutput = logLines.reduce((s, r) => s + (r.usage?.completion_tokens ?? 0), 0);
    const mockAllCached = logLines.reduce((s, r) => s + (r.usage?.cached_tokens ?? 0), 0);
    check(
      "recorded token usage matches provider-reported usage exactly",
      stats.requests.inputTokens === mockAllSum && stats.requests.outputTokens === mockAllOutput && stats.requests.cacheReadTokens === mockAllCached && stats.requests.count === logLines.length,
      { recordedInput: stats.requests.inputTokens, mockAllSum, recordedOutput: stats.requests.outputTokens, mockAllOutput, recordedCacheRead: stats.requests.cacheReadTokens, mockAllCached, count: stats.requests.count, providerRequests: logLines.length },
    );
    report.metricsReport = formatMetricsReport(stats);
    report.service = { sessionID, projectId, mainRequests: mainReqs.length, auxRequests: auxReqs.length, compactionData };
    console.log("\n" + report.metricsReport + "\n");
  } finally {
    engine.close();
  }
}

main()
  .then(() => finish(failed ? 1 : 0))
  .catch((err) => {
    console.error("E2E compaction harness error:", err);
    report.error = String(err && err.stack ? err.stack : err);
    finish(1);
  });
