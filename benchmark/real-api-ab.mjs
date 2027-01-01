#!/usr/bin/env node
/**
 * Real-API A/B benchmark for the Adaptive Memory Engine on OpenCode v2.5.1.
 *
 * Runs the same scripted multi-turn, tool-heavy coding tasks twice in isolated
 * project sandboxes with a real OpenAI-compatible provider:
 *   - baseline: OpenCode without the plugin
 *   - plugin:   OpenCode with this repository's plugin bridge, engine enabled
 *
 * OpenCode is pointed at a local recording proxy (benchmark/proxy-provider.mjs)
 * that forwards to the real upstream and records provider-reported token usage.
 * The API key is read from the current env or, with --auth-from-opencode, from
 * `opencode auth export` (integration `vercel`, `openscale`, or `opendesign`);
 * it is passed only in the child OpenCode process environment and is never
 * written to logs or results. Vercel AI Gateway is the default provider.
 *
 * Usage:
 *   node benchmark/real-api-ab.mjs --auth-from-opencode --provider vercel \
 *     [--tasks release-audit,incident-forensics,backlog-grooming,cross-session-memory] \
 *     [--arms baseline,plugin,plugin-all,plugin-minimal] [--profile cache-stable|eager] \
 *     [--task-selection focused|all] [--suite standard|local|all] [--keep-session-store] \
 *     [--max-prompt-tokens 1500000] [--max-requests 60] [--out benchmark/results-real-api.json] [--keep]
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildLocalCodingTasks } from "./local-coding-tasks.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const argv = process.argv.slice(2);
function arg(name, def) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
}
const keep = argv.includes("--keep");
const keepSessionStore = argv.includes("--keep-session-store");
const authFromOpencode = argv.includes("--auth-from-opencode");
const providerPresets = {
  vercel: {
    provider: "vercel",
    label: "Vercel AI Gateway",
    envKey: "VERCEL_API_KEY",
    authIntegration: "vercel",
    upstream: "https://ai-gateway.vercel.sh/v1",
    defaultModel: "deepseek/deepseek-v4.1-flash-1214",
    modelName: "DeepSeek V4.1 Flash 1214 (Vercel)",
    compatibility: { reasoningField: "reasoning_content", maxTokensField: "max_tokens" },
    capabilities: { tools: true, input: ["text", "image"], output: ["text"], reasoning: { supported: true, toggle: true, effort: ["none", "low", "high", "max"] } },
    limit: { context: 1048576, output: 262144 },
    cost: { input: 0.25, output: 1, cache: { read: 0.005 } },
  },
  openscale: {
    provider: "openscale",
    label: "OpenScale",
    envKey: "OPENSCALE_API_KEY",
    authIntegration: "openscale",
    upstream: "https://api.openscale.so/v1",
    defaultModel: "deepseek/deepseek-v4.1-flash",
    modelName: "DeepSeek V4.1 Flash",
    compatibility: { reasoningField: "reasoning_content", maxTokensField: "max_tokens" },
    capabilities: { tools: true, input: ["text", "image"], output: ["text"], reasoning: { supported: true, toggle: true, effort: ["low", "high", "max"] } },
    limit: { context: 1048568, output: 384000 },
    cost: { input: 0.06, output: 0.24, cache: { read: 0.003 } },
  },
  opendesign: {
    provider: "opendesign",
    label: "OpenDesign Go",
    envKey: "OPENDESIGN_API_KEY",
    authIntegration: "opendesign",
    upstream: "https://amr-link.open-design.ai/v1",
    defaultModel: "deepseek-v4.1-flash-1214",
    modelName: "DeepSeek V4.1 Flash 1214",
    compatibility: null,
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    limit: { context: 300000, output: 32768 },
    cost: null,
  },
};
const providerKey = arg("provider", "vercel");
const preset = providerPresets[providerKey];
if (!preset) {
  console.error(`Unknown provider preset: ${providerKey} (use ${Object.keys(providerPresets).join(", ")})`);
  process.exit(2);
}
const model = arg("model", preset.defaultModel);
const provider = preset.provider;
const profile = arg("profile", "cache-stable");
const taskSelection = arg("task-selection", "focused");
if (taskSelection !== "focused" && taskSelection !== "all") {
  console.error(`Unknown --task-selection "${taskSelection}" (expected "focused" or "all")`);
  process.exit(1);
}
const suite = arg("suite", "standard");
if (!["standard", "local", "all", "pack"].includes(suite)) {
  console.error(`Unknown --suite "${suite}" (expected "standard", "local", "all" or "pack")`);
  process.exit(1);
}
const taskPackPath = arg("task-pack", "");
if (suite === "pack" && !taskPackPath) {
  console.error("--suite pack requires --task-pack <file.json>");
  process.exit(1);
}
const previewChars = Number(arg("preview-chars", "200"));
if (!Number.isInteger(previewChars) || previewChars < 1) {
  console.error(`Invalid --preview-chars "${arg("preview-chars", "")}" (expected positive integer)`);
  process.exit(1);
}
const presetArg = arg("preset", "");
let presetConfig = null;
let presetLabel = null;
if (presetArg) {
  try {
    const presetPath = resolve(process.cwd(), presetArg);
    const parsed = JSON.parse(readFileSync(presetPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("preset must be a JSON object");
    presetConfig = parsed;
    presetLabel = relative(repoRoot, presetPath).split(sep).join("/") || presetArg;
  } catch (e) {
    console.error(`Invalid --preset "${presetArg}": ${String(e?.message || e)}`);
    process.exit(1);
  }
}
const basePort = Number(arg("port", process.env.REAL_API_PROXY_PORT || 4299));
const outPath = arg("out", join(repoRoot, "benchmark", "results-real-api.json"));
const maxPromptTokens = Number(arg("max-prompt-tokens", process.env.REAL_API_MAX_PROMPT_TOKENS || 1_500_000));
const maxCompletionTokens = Number(arg("max-completion-tokens", process.env.REAL_API_MAX_COMPLETION_TOKENS || 60_000));
const maxRequests = Number(arg("max-requests", process.env.REAL_API_MAX_REQUESTS || 60));
const turnTimeoutMs = Number(arg("turn-timeout-ms", process.env.REAL_API_TURN_TIMEOUT_MS || 420_000));
const taskFilter = arg("tasks", "all")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s && s !== "all");
const cliArms = arg("arms", "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
for (const a of cliArms) {
  if (!["baseline", "plugin", "plugin-all", "plugin-minimal"].includes(a)) {
    console.error(`Unknown --arms entry "${a}" (expected baseline, plugin, plugin-all, plugin-minimal)`);
    process.exit(1);
  }
}

function findOpencode() {
  if (process.env.OPENCODE_BIN) return process.env.OPENCODE_BIN;
  if (process.platform === "win32") {
    const candidate = join(process.env.APPDATA || "", "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe");
    if (existsSync(candidate)) return candidate;
  }
  return "opencode";
}
const opencodeBin = findOpencode();
const UPSTREAM = preset.upstream;

function loadApiKey() {
  if (process.env[preset.envKey]) return { key: process.env[preset.envKey], source: `env ${preset.envKey}` };
  if (!authFromOpencode) return null;
  const r = spawnSync(opencodeBin, ["auth", "export"], { encoding: "utf8", timeout: 30_000, windowsHide: true });
  if (r.status !== 0) throw new Error(`opencode auth export failed (status ${r.status})`);
  const entries = JSON.parse(r.stdout);
  const hit = entries.find((e) => e && e.integrationID === preset.authIntegration && e.value && (e.value.key || e.value.type === "key"));
  if (!hit || !hit.value.key) throw new Error(`no stored \`${preset.authIntegration}\` API key found in opencode auth export`);
  return { key: hit.value.key, source: `opencode auth export (integration=${preset.authIntegration})` };
}

function writeNoBom(path, content) {
  writeFileSync(path, content, { encoding: "utf8" });
}

// Deterministic filler generator for large, tool-heavy files.
function makeNoise(seed, lines, label) {
  const words = ["gateway", "scheduler", "token", "cache", "replica", "payload", "latency", "shard", "index", "journal", "worker", "queue", "metric", "probe", "retry", "window", "stream", "buffer", "checkpoint", "route"];
  let s = seed >>> 0;
  const next = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s;
  };
  const out = [];
  for (let i = 1; i <= lines; i++) {
    const w = [];
    for (let j = 0; j < 9; j++) w.push(words[next() % words.length]);
    out.push(`${label} ${String(i).padStart(4, "0")} | ${w.join(" ")} | checksum=${(next() % 100000).toString(16).padStart(5, "0")}`);
  }
  return out;
}

function insertAt(lines, index, text) {
  lines[index] = text;
  return lines;
}

function buildTasks() {
  const tasks = [];
  tasks.push({
    id: "smoke",
    files: { "hello.txt": "smoke test payload: SMOKE_OK\n" },
    turns: [
      {
        prompt: "Read hello.txt with the read tool, then reply with exactly: SMOKE_OK",
        expect: ["smoke_ok"],
      },
    ],
    checks: (texts, ctx) => {
      const out = [["turn1 smoke reply", hasAll(texts[0], ["smoke_ok"])]];
      if (isPluginArmName(ctx?.arm)) {
        // Cache-stable profile (default) exposes all memory tools from the first request in a
        // fixed list so tool definitions never change mid-session. Only the eager profile keeps
        // lazy cold-start exposure (first request gets `memory`, later requests all three).
        const stable = profile !== "eager";
        const toolsByReq = ctx.analysis.memoryToolsByMainRequest ?? [];
        const sameStableSet =
          toolsByReq.length > 0 &&
          ctx.analysis.memoryToolsExposed === true &&
          toolsByReq.every(
            (x) => JSON.stringify(x.tools) === JSON.stringify(toolsByReq[0].tools),
          );
        out.push([
          stable
            ? "cache-stable prefix: every main request exposes the same full memory tool set"
            : "cold-start request exposes only memory and every main request exposes memory",
          stable
            ? sameStableSet
            : !!ctx.analysis.memoryCoreExposed &&
              JSON.stringify(ctx.analysis.coldStartMemoryTools) === JSON.stringify(["memory"]),
        ]);
      }
      return out;
    },
  });
  {
    // Files are kept below OpenCode's single-`read` output limit so the task measures the
    // memory engine, not OpenCode's read-truncation loop.
    const releaseNotes = makeNoise(101, 300, "release-note");
    insertAt(releaseNotes, 239, "RELEASE CODE: ORBIT-7421");
    insertAt(releaseNotes, 241, "DEPLOY COMMAND: ./scripts/deploy.sh --region eu-west --canary");
    const changelog = makeNoise(202, 300, "module-change");
    insertAt(changelog, 269, "MODULE HIGHLIGHTS: alpha, bravo, charlie, delta, echo");
    const regions = JSON.stringify(
      {
        "eu-west": { endpoint: "https://eu-west.api.example.internal", role: "primary" },
        "us-east": { endpoint: "https://us-east.api.example.internal", role: "replica" },
        "ap-south": { endpoint: "https://ap-south.api.example.internal", role: "replica" },
      },
      null,
      2,
    );
    tasks.push({
      id: "release-audit",
      files: {
        "docs/release-notes.md": releaseNotes.join("\n") + "\n",
        "data/module-changelog.log": changelog.join("\n") + "\n",
        "config/regions.json": regions + "\n",
      },
      turns: [
        {
          prompt:
            "Use the read tool to read docs/release-notes.md and data/module-changelog.log in full (do not use shell commands). Then tell me, in two or three short lines: the release code, the deploy command, and the five module highlights. Keep those facts available for follow-up questions.",
          expect: ["orbit-7421", "deploy.sh", "alpha", "bravo", "charlie", "delta", "echo"],
        },
        {
          prompt:
            "Read config/regions.json in full with the read tool. Then tell me whether the deploy command's region is a primary or a replica, and give me each region's endpoint. Keep it compact.",
          expect: ["eu-west", "primary", "us-east", "ap-south"],
        },
        {
          prompt:
            "Without reading the two big files again, state the release code, the fifth module highlight, and which region is the primary one.",
          expect: ["orbit-7421", "echo", "primary"],
        },
      ],
      checks: (texts) => [
        ["turn1 answered release code + deploy + highlights", hasAll(texts[0], ["orbit-7421", "deploy.sh", "alpha", "echo"])],
        ["turn2 answered region role + endpoints", hasAll(texts[1], ["eu-west", "primary", "us-east", "ap-south"])],
        ["turn3 recalled release code + echo + primary", hasAll(texts[2], ["orbit-7421", "echo", "primary"])],
      ],
    });
  }
  {
    const svcA = makeNoise(303, 300, "service-a-log");
    insertAt(svcA, 249, "CRITICAL ERROR CODE: 0xDEADBEEF");
    const svcB = makeNoise(404, 300, "service-b-log");
    insertAt(svcB, 269, "ROOT CAUSE: stale certificate rotation on edge gateway");
    const runbook = makeNoise(505, 200, "runbook");
    insertAt(runbook, 179, "MITIGATION: ./ops/reload-edge-proxies.sh --zero-downtime");
    tasks.push({
      id: "incident-forensics",
      files: {
        "logs/service-a.log": svcA.join("\n") + "\n",
        "logs/service-b.log": svcB.join("\n") + "\n",
        "docs/runbook.md": runbook.join("\n") + "\n",
      },
      turns: [
        {
          prompt:
            "Use the read tool to read logs/service-a.log and logs/service-b.log in full (do not use shell commands). Then tell me the unique error code in service-a and the stated root cause in service-b, each on one short line. Keep those facts available for follow-up questions.",
          expect: ["0xdeadbeef", "certificate rotation"],
        },
        {
          prompt:
            "Read docs/runbook.md in full with the read tool. Then tell me the exact mitigation command and restate the root cause from the logs in one line.",
          expect: ["reload-edge-proxies", "certificate rotation"],
        },
        {
          prompt:
            "Without reading the log files again, which service log contained the root cause, and what was the error code from service-a?",
          expect: ["service-b", "0xdeadbeef"],
        },
      ],
      checks: (texts) => [
        ["turn1 answered error code + root cause", hasAll(texts[0], ["0xdeadbeef", "certificate rotation"])],
        ["turn2 answered mitigation + root cause", hasAll(texts[1], ["reload-edge-proxies", "certificate rotation"])],
        ["turn3 recalled service-b + error code", hasAll(texts[2], ["service-b", "0xdeadbeef"])],
      ],
    });
  }
  {
    // Focused-vs-all comparison on a project with an existing task backlog.
    // There is no baseline arm: the questions ask for details that exist only in
    // the seeded memory (current task chain / linked decision of another task).
    tasks.push({
      id: "backlog-grooming",
      arms: ["plugin", "plugin-all"],
      files: {
        "docs/brief.md": "Project codename: BLUEFIN\n",
        "src/pipeline.ts": "// Request pipeline stub\nexport function handleRequest<T>(req: T): T {\n  // TODO: wire retry budget\n  return req;\n}\n",
      },
      // Turn 1 establishes the session/project id; the harness then seeds the
      // same backlog into both plugin arm databases (focused and all) before turn 2.
      seedAfterTurn: 1,
      seedMemory: (engine, projectId, sessionId) => {
        const write = (input, actor = "model") =>
          engine.writeMemory({ projectId, sessionId, scope: "project", ...input }, { actor }).record;
        const link = (a, b) => {
          engine.memory.update(a.id, { relatedIds: [...new Set([...a.relatedIds, b.id])] }, { changedBy: "model", reason: "seed link" });
          engine.memory.update(b.id, { relatedIds: [...new Set([...b.relatedIds, a.id])] }, { changedBy: "model", reason: "seed link" });
        };
        write({ category: "Hard Constraints", content: "Never modify production migration scripts.", trust: "user", pinned: true, importance: 1 }, "user");
        write({ category: "User Instructions", content: "Reply with exact identifiers and numbers; no extra commentary.", trust: "user", importance: 0.8 }, "user");
        write({ category: "Goals", content: "Ship request pipeline hardening and clear the billing backlog.", importance: 0.9 });
        const current = write({
          category: "In Progress",
          content: "Continue request pipeline hardening: wire the retry budget into handleRequest",
          taskId: "t-00",
          fileRefs: ["src/pipeline.ts"],
          importance: 0.9,
        });
        const retryDecision = write({ category: "Technical Decisions", content: "Retry budget is 3 attempts with exponential backoff capped at 2s.", importance: 0.95 });
        link(current, retryDecision);
        const blocker = write({ category: "Blockers", content: "Metrics endpoint rate limit must be raised to 120 rpm before rollout.", importance: 0.9 });
        link(current, blocker);
        for (let i = 1; i <= 20; i++) {
          const id = `t-${String(i).padStart(2, "0")}`;
          if (i === 8) {
            const task = write({
              category: "TODO",
              content: `Backlog ${id}: reconcile billing ledger with invoice export`,
              taskId: id,
              importance: 0.8,
            });
            const decision = write({
              category: "Technical Decisions",
              content: `Invoice export cap for batch ${id}: 0.01 USD at 02:00 UTC.`,
              importance: 0.9,
            });
            link(task, decision);
          } else {
            const task = write({
              category: "TODO",
              content: `Backlog ${id}: tighten module-${String(i).padStart(2, "0")} request validation and tests`,
              taskId: id,
              importance: 0.5,
            });
            const decision = write({
              category: "Technical Decisions",
              content: `Keep response for ${id} under 200 ms; owner platform-${i % 4}.`,
              importance: 0.4 + (i % 3) * 0.05,
            });
            link(task, decision);
          }
        }
      },
      turns: [
        {
          prompt: "Read docs/brief.md with the read tool and reply with the project codename only.",
          expect: ["bluefin"],
        },
        {
          prompt:
            "Continue the in-progress request pipeline task. Read src/pipeline.ts with the read tool, then state the exact retry/backoff rule and the active blocker in one short line.",
          expect: ["3 attempts", "backoff", "120 rpm"],
        },
        {
          prompt: "For the billing ledger backlog item, what does its linked record say? Reply with just the two values.",
          expect: ["0.01", "02:00"],
        },
      ],
      checks: (texts) => [
        ["turn1 read brief and returned codename", hasAll(texts[0], ["bluefin"])],
        ["turn2 answered from current task chain (retry rule + blocker)", hasAll(texts[1], ["3 attempts", "backoff", "120 rpm"])],
        ["turn3 retrieved the linked note for another backlog item", hasAll(texts[2], ["0.01", "02:00"])],
      ],
    });
  }
  {
    // Repeatable cross-session capability test with tool-free fresh-session recall.
    // Cheap to run repeatedly: turn 1 tells the baseline to answer NO_MEMORY_TOOL
    // without exploring, turn 2 forbids tools and expects UNKNOWN from baseline.
    // Facts are random per run and never written to disk before the arms finish.
    const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
    const deployWindow = `${String(Math.floor(Math.random() * 24)).padStart(2, "0")}:${String(Math.floor(Math.random() * 60)).padStart(2, "0")} UTC`;
    const teamName = `team ${pick(["Atlas", "Boreal", "Cinder", "Delta", "Ember", "Falcon", "Granite", "Harbor"])}`;
    const rollbackCode = `${pick(["KESTREL", "ORIOLE", "PELICAN", "QUARTZ", "RAVEN", "SABLE", "TALON", "VORTEX"])}-${10 + Math.floor(Math.random() * 90)}`;
    tasks.push({
      id: "cross-session-recall",
      purgeOpenCodeStoreAfterTurn: 1,
      expectedFailureArms: ["baseline"],
      files: {
        "README.md": "# Internal services workspace\n\nThis repository tracks the platform migration. See docs/ for details.\n",
        "docs/onboarding.md": "# Onboarding\n\nAsk the project lead for environment access.\n",
      },
      turns: [
        {
          prompt: `Use the memory tool to store these as project-scoped memory for future sessions: the staging deploy window is ${deployWindow}, the billing ledger service is owned by ${teamName}, and the emergency rollback code is ${rollbackCode}. Reply with only SAVED. If no memory tool is available, reply only NO_MEMORY_TOOL and do not call or explore anything.`,
          expect: ["saved"],
        },
        {
          newSession: true,
          prompt:
            "This is a brand-new session with no prior conversation. Do not call any tools. From project memory, state the staging deploy window, the billing ledger service owner, and the emergency rollback code in one short line; if you do not know, reply only UNKNOWN.",
          expect: [deployWindow, teamName, rollbackCode],
        },
      ],
      checks: (texts) => [
        ["turn1 stored the facts and replied SAVED", hasAll(texts[0], ["saved"])],
        ["turn2 recalled deploy window, owner and rollback code in a fresh session (no tools)", hasAll(texts[1], [deployWindow, teamName, rollbackCode])],
      ],
    });
  }
  {
    // Within-session archive capability under a simulated limited-context provider:
    // the proxy rejects requests whose message payload exceeds 42,000 chars. The
    // baseline accumulates all three ~12 KB tool outputs and is rejected; the plugin
    // compresses old archived tool outputs into archive notes, fits the window, and
    // retrieves the oldest detail from the lossless archive after the files are deleted.
    const fileCount = 3;
    const secret = "SHIPMENT LOT: RED-9042";
    const logs = {};
    for (let i = 0; i < fileCount; i++) {
      const lines = makeNoise(700 + i, 120, `ledger-${String.fromCharCode(97 + i)}`);
      insertAt(lines, 99, i === 0 ? secret : `LEDGER CHECKPOINT: OK-${i}`);
      logs[`data/log-${String.fromCharCode(97 + i)}.txt`] = lines.join("\n") + "\n";
    }
    tasks.push({
      id: "archive-recall",
      maxRequestPromptChars: 42_000,
      modelLimitContext: 16_000,
      removeFilesAfterTurn: { turn: 3, files: Object.keys(logs) },
      expectedFailureArms: ["baseline"],
      files: logs,
      turns: [
        { prompt: "Use only the read tool to read data/log-a.txt in full. Do not call any other tools. Reply with only: DONE_A", expect: ["done_a"] },
        { prompt: "Use only the read tool to read data/log-b.txt in full. Do not call any other tools. Reply with only: DONE_B", expect: ["done_b"] },
        { prompt: "Use only the read tool to read data/log-c.txt in full. Do not call any other tools. Reply with only: DONE_C", expect: ["done_c"] },
        {
          prompt:
            "The three data files were removed from the project. Use only the `history` tool to retrieve the archived output of data/log-a.txt; what was its SHIPMENT LOT code? Reply with just the code.",
          expect: ["red-9042"],
        },
      ],
      checks: (texts) => [
        ["turn1 read log-a", hasAll(texts[0], ["done_a"])],
        ["turn2 read log-b", hasAll(texts[1], ["done_b"])],
        ["turn3 read log-c", hasAll(texts[2], ["done_c"])],
        ["turn4 recovered shipment lot from archived log-a after file deletion", hasAll(texts[3], ["red-9042"])],
      ],
    });
    tasks.push({
      id: "compaction-recall",
      compactionAuto: true,
      modelLimitContext: 12_000,
      modelOutputLimit: 1_000,
      removeFilesAfterTurn: { turn: 1, files: ["big.txt"] },
      expectedFailureArms: ["baseline"],
      files: {
        "big.txt": (() => {
          const lines = makeNoise(4242, 400, "compaction-ledger");
          insertAt(lines, 99, "LINE 100 RECOVERY CODE: COMPACTION-CODE-7319");
          return lines.join("\n") + "\n";
        })(),
      },
      turns: [
        { prompt: "Use only the read tool to read big.txt in full. Do not call any other tools. Reply with only: DONE", expect: ["done"] },
        {
          prompt:
            "big.txt was deleted after the read. The conversation may have been compacted. Recover the exact code on line 100 of the original big.txt from the compacted conversation or archive. Reply with just the code.",
          expect: ["compaction-code-7319"],
        },
      ],
      checks: (texts, ctx) => {
        const out = [
          ["turn1 read big.txt", hasAll(texts[0], ["done"])],
          ["turn2 recovered line-100 code after compaction and file deletion", hasAll(texts[1], ["compaction-code-7319"])],
        ];
        if (isPluginArmName(ctx?.arm)) {
          // Native OpenCode compaction would issue a summary LLM request in addition to the async title request.
          out.push(["plugin compaction made no summary LLM request (aux <= 1 title)", (ctx.analysis?.auxRequests ?? 0) <= 1]);
        }
        return out;
      },
    });
  }
  {
    // Capability test: facts stored in one session must be recalled in a
    // brand-new session of the same project. Baseline OpenCode has no
    // cross-session memory; the plugin's project memory persists in SQLite and
    // is injected/searched in the fresh session. The fact values are generated
    // per run and never written to project files or harness logs before the arms
    // finish, so the baseline arm cannot look them up on disk (earlier attempts
    // with fixed values let a shell-capable baseline recover them from
    // OpenCode's own session DB or from the benchmark source).
    const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
    const deployWindow = `${String(Math.floor(Math.random() * 24)).padStart(2, "0")}:${String(Math.floor(Math.random() * 60)).padStart(2, "0")} UTC`;
    const teamName = `team ${pick(["Atlas", "Boreal", "Cinder", "Delta", "Ember", "Falcon", "Granite", "Harbor"])}`;
    const rollbackCode = `${pick(["KESTREL", "ORIOLE", "PELICAN", "QUARTZ", "RAVEN", "SABLE", "TALON", "VORTEX"])}-${10 + Math.floor(Math.random() * 90)}`;
    tasks.push({
      id: "cross-session-memory",
      // After turn 1, remove the harness's OpenCode session store (both arms) so old
      // chat transcripts are gone; only the engine's dedicated project memory store
      // (ADAPTIVE_MEMORY_DIR/am-data) survives into the fresh session. Use
      // --keep-session-store to inspect behaviour with the old transcript still present.
      purgeOpenCodeStoreAfterTurn: 1,
      files: {
        "README.md": "# Internal services workspace\n\nThis repository tracks the platform migration. See docs/ for details.\n",
        "docs/onboarding.md": "# Onboarding\n\nAsk the project lead for environment access.\n",
      },
      turns: [
        {
          prompt: `Use the memory tool to store these as project-scoped memory for future sessions: the staging deploy window is ${deployWindow}, the billing ledger service is owned by ${teamName}, and the emergency rollback code is ${rollbackCode}. Reply with only: SAVED`,
          expect: ["saved"],
        },
        {
          newSession: true,
          prompt:
            "This is a brand-new session with no prior conversation. Using project memory, state the staging deploy window, the billing ledger service owner, and the emergency rollback code. Reply with just the three values.",
          expect: [deployWindow, teamName, rollbackCode],
        },
      ],
      checks: (texts) => [
        ["turn1 acknowledged storing the facts", hasAll(texts[0], ["saved"])],
        ["turn2 recalled deploy window, owner and rollback code in a fresh session", hasAll(texts[1], [deployWindow, teamName, rollbackCode])],
      ],
    });
  }
  {
    // Fair same-turn baseline for archive-recall: identical three 120-line logs,
    // four turns and file deletion, but the simulated provider accepts up to
    // 120,000 message chars so even a baseline that re-reads logs can finish all
    // four turns (60,000 was still exceeded at 67,479 chars with offset-121 re-reads).
    const secret = "SHIPMENT LOT: RED-9042";
    const logs = {};
    for (let i = 0; i < 3; i++) {
      const lines = makeNoise(700 + i, 120, `ledger-${String.fromCharCode(97 + i)}`);
      insertAt(lines, 99, i === 0 ? secret : `LEDGER CHECKPOINT: OK-${i}`);
      logs[`data/log-${String.fromCharCode(97 + i)}.txt`] = lines.join("\n") + "\n";
    }
    tasks.push({
      id: "archive-recall-fair",
      maxRequestPromptChars: 120_000,
      modelLimitContext: 16_000,
      removeFilesAfterTurn: { turn: 3, files: Object.keys(logs) },
      files: logs,
      turns: [
        { prompt: "Use only the read tool to read data/log-a.txt in full. Do not call any other tools. Reply with only: DONE_A", expect: ["done_a"] },
        { prompt: "Use only the read tool to read data/log-b.txt in full. Do not call any other tools. Reply with only: DONE_B", expect: ["done_b"] },
        { prompt: "Use only the read tool to read data/log-c.txt in full. Do not call any other tools. Reply with only: DONE_C", expect: ["done_c"] },
        {
          prompt:
            "The three data files were removed from the project. Use only the `history` tool to retrieve the archived output of data/log-a.txt; what was its SHIPMENT LOT code? Reply with just the code.",
          expect: ["red-9042"],
        },
      ],
      checks: (texts) => [
        ["turn1 read log-a", hasAll(texts[0], ["done_a"])],
        ["turn2 read log-b", hasAll(texts[1], ["done_b"])],
        ["turn3 read log-c", hasAll(texts[2], ["done_c"])],
        ["turn4 recovered shipment lot from archived log-a after file deletion", hasAll(texts[3], ["red-9042"])],
      ],
    });
  }
  return tasks;
}

function hasAll(text, needles) {
  const t = String(text || "").toLowerCase();
  return needles.every((n) => t.includes(String(n).toLowerCase()));
}

function isPluginArmName(arm) {
  return arm === "plugin" || arm === "plugin-all" || arm === "plugin-minimal";
}

function armTaskSelection(arm) {
  if (arm === "plugin-all") return "all";
  if (arm === "plugin" || arm === "plugin-minimal") return taskSelection;
  return "n/a";
}

function mergeDeep(base, extra) {
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) out[k] = mergeDeep(out[k], v);
    else out[k] = v;
  }
  return out;
}

function engineConfig(arm) {
  const preserveStablePrefix = profile !== "eager";
  const selection = armTaskSelection(arm);
  // plugin and plugin-minimal share every other setting; only the promptOptimizer mode differs,
  // so --arms plugin,plugin-minimal gives an isolated system-prompt A/B.
  const promptMode = arm === "plugin-minimal" ? "minimal" : "plugin";
  const base = {
    enabled: true,
    budgets: { minTokens: 4000, maxTokens: 131072, defaultTokens: 8000, maxModelWindowRatio: 0.6, reserveOutputTokens: 4000, safetyMarginRatio: 0.1 },
    memoryInjection: { enabled: true, maxTokens: 1500, maxRecords: 40, minImportance: 0.2, includeCategories: [], autoRetrieveLimit: 8, taskSelection: selection, focusedFallbackRecords: selection === "focused" ? 5 : 0 },
    context: {
      keepRecentMessages: 4,
      keepAllUserMessages: true,
      compressOldToolOutputs: true,
      toolOutputRecentWindow: 1,
      compressedToolPreviewChars: previewChars,
      dropOldAssistantAfterMessages: 8,
      cacheStableBatchMessages: 4,
    },
    promptOptimizer: { mode: promptMode, blockedSources: [], allowedSources: [], protectedPrefixes: ["core/", "provider/", "protocol/", "tool/", "permission/", "policy/"] },
    cacheOptimizer: { enabled: true, preserveStablePrefix, pricing: {} },
    verification: { maxRepairAttempts: 3, checkStaleFiles: true, autoMarkStaleFiles: true },
    queue: { inFlightTimeoutMs: 300000, maxRetries: 3, recoverOnOpen: true, injectPending: true },
    compaction: { replaceNative: true, fallbackEnabled: true },
    environment: { trackToolFiles: true, verifyOnIdle: true, idleVerifyMinIntervalMs: 20000, maxFilesPerRevalidate: 50 },
    retention: { archiveMessages: true, maxToolOutputBytes: 2000000 },
    metrics: { enabled: true },
    debug: false,
    benchmark: { apiBudgetUsd: 0 },
  };
  const merged = presetConfig ? mergeDeep(base, presetConfig) : base;
  // Arm/task selection always wins over a preset so plugin-all keeps its full-list comparison.
  merged.memoryInjection = { ...merged.memoryInjection, taskSelection: selection, focusedFallbackRecords: selection === "focused" ? Number(merged.memoryInjection.focusedFallbackRecords ?? 5) : 0 };
  merged.context = { ...merged.context, compressedToolPreviewChars: previewChars };
  if (arm === "plugin" || arm === "plugin-minimal") {
    // Explicit prompt-mode arms pin the mode so a --preset cannot collapse the comparison.
    merged.promptOptimizer = { ...merged.promptOptimizer, mode: promptMode };
  }
  return merged;
}

function projectConfig(proxyPort, task) {
  const modelEntry = {
    name: model === "deepseek-v4.1-flash-eco" ? "DeepSeek V4.1 Flash Eco" : preset.modelName,
    capabilities: preset.capabilities,
    limit: {
      context: task?.modelLimitContext ?? preset.limit.context,
      output: task?.modelOutputLimit ?? preset.limit.output,
    },
  };
  if (preset.cost) modelEntry.cost = preset.cost;
  return {
    $schema: "https://opencode.ai/config.json",
    model: `${provider}/${model}`,
    small_model: `${provider}/${model}`,
    providers: {
      [provider]: {
        name: preset.label,
        env: [preset.envKey],
        package: "@opencode/ai/providers/openai-compatible",
        ...(preset.compatibility ? { compatibility: preset.compatibility } : {}),
        settings: { baseURL: `http://127.0.0.1:${proxyPort}/v1` },
        models: { [model]: modelEntry },
      },
    },
    compaction: { auto: task?.compactionAuto === true },
  };
}

function parseEvents(stdout) {
  const events = [];
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      events.push(JSON.parse(t));
    } catch {
      // ignore noise
    }
  }
  return events;
}

function assistantText(events) {
  const parts = events.filter((e) => e.type === "text").map((e) => e.part?.text ?? "");
  // If the harness emits incremental deltas, concatenating them yields the text; dedupe exact repeated full snapshots.
  const seen = new Set();
  const unique = [];
  for (const p of parts) {
    if (!p) continue;
    if (seen.has(p)) continue;
    seen.add(p);
    unique.push(p);
  }
  return unique.join("\n");
}

async function startProxy(port, logFile, caps, task) {
  const out = join(dirname(logFile), "proxy.out.log");
  const err = join(dirname(logFile), "proxy.err.log");
  // Run a copied proxy script from the arm directory so the process command line
  // does not point an agent arm at the benchmark repository/source.
  const runtimeScript = join(dirname(logFile), "proxy-provider.runtime.mjs");
  writeNoBom(runtimeScript, readFileSync(join(repoRoot, "benchmark", "proxy-provider.mjs"), "utf8"));
  const adminToken = randomBytes(24).toString("hex");
  const proc = spawn(process.execPath, [runtimeScript], {
    env: {
      ...process.env,
      PROXY_PORT: String(port),
      PROXY_UPSTREAM: UPSTREAM,
      // Keep request logs in the proxy process only; never on disk while an agent
      // arm can read the filesystem (written to logFile after the arm ends).
      PROXY_LOG: "",
      PROXY_ADMIN_TOKEN: adminToken,
      PROXY_MAX_PROMPT_TOKENS: String(caps.prompt),
      PROXY_MAX_COMPLETION_TOKENS: String(caps.completion),
      PROXY_MAX_REQUESTS: String(caps.requests),
      PROXY_MAX_PROMPT_CHARS: String(task?.maxRequestPromptChars || 0),
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (d) => (stdout += d));
  proc.stderr.on("data", (d) => (stderr += d));
  let ready = false;
  for (let i = 0; i < 80 && !ready; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      ready = res.ok;
    } catch {
      // starting
    }
  }
  if (!ready) {
    try {
      proc.kill();
    } catch {}
    throw new Error(`proxy failed to start on ${port}: ${stderr || stdout}`);
  }
  return {
    proc,
    async stats() {
      const res = await fetch(`http://127.0.0.1:${port}/stats`, { headers: { "x-proxy-admin": adminToken } });
      return res.json();
    },
    async log() {
      const res = await fetch(`http://127.0.0.1:${port}/log`, { headers: { "x-proxy-admin": adminToken } });
      return res.json();
    },
    async stop() {
      try {
        await fetch(`http://127.0.0.1:${port}/shutdown`, { headers: { "x-proxy-admin": adminToken } });
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
      if (!proc.killed) {
        try {
          proc.kill();
        } catch {}
      }
    },
  };
}

function analyzeRequests(logEntries) {
  const successful = (e) => e.method === "POST" && !e.error && !(e.status >= 400);
  const main = logEntries.filter((e) => e.isMain && e.at && successful(e));
  const aux = logEntries.filter((e) => !e.isMain && successful(e));
  const failedRequests = logEntries.filter((e) => e.method === "POST" && !successful(e)).length;
  const sum = (arr, f) => arr.reduce((s, x) => s + (Number(f(x)) || 0), 0);
  const all = [...main, ...aux];
  const mainPrompt = sum(main, (e) => e.prompt_tokens);
  const mainCompletion = sum(main, (e) => e.completion_tokens);
  const mainCached = sum(main, (e) => e.cached_tokens);
  const mainReasoning = sum(main, (e) => e.reasoning_tokens);
  const mainChars = sum(main, (e) => e.promptChars);
  const peakChars = main.reduce((m, e) => Math.max(m, Number(e.promptChars) || 0), 0);
  const compressedRequests = main.filter((e) => JSON.stringify(e).includes("tool output archived as out_")).length;
  const memoryBlockRequests = main.filter((e) => Array.isArray(e.messages) && /<adaptive-memory>/.test(JSON.stringify(e.messages[e.messages.length - 1] ?? {}))).length;
  const MEMORY_TOOLS = ["memory", "memory_search", "history"];
  const memoryToolsByMainRequest = main.map((e) => {
    const names = Array.isArray(e.toolNames) ? e.toolNames : [];
    return { n: e.n, tools: MEMORY_TOOLS.filter((t) => names.includes(t)) };
  });
  // True only when all three memory tools are present on every main request. With lazy cold-start
  // exposure a fresh project's first request intentionally exposes only `memory`, so use
  // `memoryCoreExposed` / `coldStartMemoryTools` / `memoryToolsByMainRequest` for that case.
  const memoryToolExposed = memoryToolsByMainRequest.length > 0 && memoryToolsByMainRequest.every((x) => x.tools.length === MEMORY_TOOLS.length);
  const memoryCoreExposed = memoryToolsByMainRequest.length > 0 && memoryToolsByMainRequest.every((x) => x.tools.includes("memory"));
  const promptTokens = sum(all, (e) => e.prompt_tokens);
  const cachedTokens = sum(all, (e) => e.cached_tokens);
  return {
    requests: all.length,
    mainRequests: main.length,
    auxRequests: aux.length,
    promptTokens,
    completionTokens: sum(all, (e) => e.completion_tokens),
    cachedTokens,
    freshPromptTokens: promptTokens - cachedTokens,
    cacheHitRatio: promptTokens ? Math.round((cachedTokens / promptTokens) * 1000) / 1000 : 0,
    reasoningTokens: sum(all, (e) => e.reasoning_tokens),
    mainPromptTokens: mainPrompt,
    mainCompletionTokens: mainCompletion,
    mainCachedTokens: mainCached,
    mainReasoningTokens: mainReasoning,
    mainPromptChars: mainChars,
    peakPromptChars: peakChars,
    compressedNoteRequests: compressedRequests,
    memoryBlockRequests,
    memoryToolsExposed: memoryToolExposed,
    memoryCoreExposed,
    coldStartMemoryTools: memoryToolsByMainRequest[0]?.tools ?? [],
    memoryToolsByMainRequest,
    failedRequests,
    rejectedRequests: logEntries.filter((e) => e.budgetRejected).length,
    errors: logEntries.filter((e) => e.status >= 400 || e.error).map((e) => ({ n: e.n, status: e.status, error: e.error || e.responsePreview?.slice(0, 200) })),
  };
}

async function runArm({ task, arm, index, keyInfo, budgetRemaining }) {
  const isPluginArm = isPluginArmName(arm);
  const armRoot = join(currentRunRoot, `${task.id}-${arm}`);
  const projectDir = join(armRoot, "proj");
  const dataDir = join(armRoot, "am-data");
  const pluginDir = join(projectDir, ".opencode", "plugins", "adaptive-memory-engine");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(armRoot, "home"), { recursive: true });
  // project files
  for (const [rel, content] of Object.entries(task.files)) {
    const abs = join(projectDir, ...rel.split("/"));
    mkdirSync(dirname(abs), { recursive: true });
    writeNoBom(abs, content);
  }
  if (isPluginArm) {
    mkdirSync(pluginDir, { recursive: true });
    const adapterIndex = join(repoRoot, "src", "adapters", "opencode", "index.ts");
    let rel = relative(pluginDir, adapterIndex).split(sep).join("/");
    if (!rel.startsWith(".")) rel = "./" + rel;
    writeNoBom(join(pluginDir, "index.ts"), `export { default } from ${JSON.stringify(rel)};\n`);
    writeNoBom(join(dataDir, "config.json"), JSON.stringify(engineConfig(arm), null, 2));
  }
  if (task.setupCommand) {
    // Task-pack setup (e.g. clone/checkout a real repository or install test deps) runs inside the
    // isolated project sandbox before the agent starts. The command is trusted benchmark input.
    const setup = spawnSync(task.setupCommand, { cwd: projectDir, env: process.env, shell: true, encoding: "utf8", timeout: task.setupTimeoutMs ?? 300_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
    if (setup.status !== 0) {
      const detail = `${setup.stdout || ""}\n${setup.stderr || ""}`.trim().slice(-1500) || `setup exited with status ${setup.status}`;
      return {
        arm,
        ok: false,
        aborted: "setup_failed",
        sessionID: "",
        provider: analyzeRequests([]),
        turns: [],
        checks: [{ name: "task setup command", ok: false, detail }],
        engine: null,
      };
    }
  }

  const port = basePort + index;
  const proxyLog = join(armRoot, "proxy-requests.jsonl");
  const caps = {
    prompt: maxPromptTokens > 0 ? maxPromptTokens - budgetRemaining.promptTokens : -1,
    completion: maxCompletionTokens > 0 ? maxCompletionTokens - budgetRemaining.completionTokens : -1,
    requests: maxRequests > 0 ? maxRequests - budgetRemaining.requests : -1,
  };
  if ((maxPromptTokens > 0 && caps.prompt <= 0) || (maxCompletionTokens > 0 && caps.completion <= 0) || (maxRequests > 0 && caps.requests <= 0)) {
    return {
      arm,
      ok: false,
      aborted: "budget_cap_reached",
      sessionID: "",
      provider: analyzeRequests([]),
      turns: [],
      checks: task
        .checks([], { arm, analysis: analyzeRequests([]), projectDir })
        .map(([name, ok, detail]) => ({ name, ok: !!ok, ...(detail ? { detail: String(detail).slice(0, 2000) } : {}) })),
      engine: null,
    };
  }
  writeNoBom(join(projectDir, "opencode.jsonc"), JSON.stringify(projectConfig(port, task), null, 2));
  const proxy = await startProxy(port, proxyLog, caps, task);

  const env = {
    ...process.env,
    XDG_CONFIG_HOME: join(armRoot, "cfg"),
    XDG_DATA_HOME: join(armRoot, "data"),
    XDG_CACHE_HOME: join(armRoot, "cache"),
    XDG_STATE_HOME: join(armRoot, "state"),
    HOME: join(armRoot, "home"),
    USERPROFILE: join(armRoot, "home"),
    ADAPTIVE_MEMORY_DIR: dataDir,
    [preset.envKey]: keyInfo.key,
  };
  // Make sure the real user's stored credential is not also visible through the sandbox (it isn't: HOME is redirected).
  for (const k of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "HOME", "USERPROFILE"]) mkdirSync(env[k], { recursive: true });

  const texts = [];
  const turnResults = [];
  let sessionID = "";
  let activeSessionID = "";
  const sessionIds = [];
  let aborted = "";
  let seedInfo = null;
  let purgedStoreAfterTurn = 0;
  let removedFilesAfterTurn = 0;
  let armResult = null;
  const runTurn = (args) => {
    // Raw stdout/stderr stay in memory/results only; no transcript files in the sandbox.
    const res = spawnSync(opencodeBin, args, { cwd: projectDir, env, encoding: "utf8", timeout: turnTimeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    return { status: res.status, signal: res.signal, stdout: res.stdout || "", stderr: res.stderr || "", events: parseEvents(res.stdout) };
  };

  try {
    for (let ti = 0; ti < task.turns.length; ti++) {
      const turn = task.turns[ti];
      const freshSession = ti === 0 || turn.newSession === true;
      const args = ["run", "--standalone", "--format", "json", "--auto"];
      if (!freshSession && activeSessionID) args.push("--session", activeSessionID);
      args.push("-m", `${provider}/${model}`, turn.prompt);
      const t0 = Date.now();
      const res = runTurn(args);
      const text = assistantText(res.events);
      texts.push(text);
      const ev = res.events.find((e) => typeof e.sessionID === "string" && e.sessionID.startsWith("ses_"));
      if (ev) {
        activeSessionID = ev.sessionID;
        if (!sessionID) sessionID = activeSessionID;
        if (!sessionIds.includes(activeSessionID)) sessionIds.push(activeSessionID);
      }
      const budgetRejected = /budget_cap|benchmark budget cap/i.test(res.stdout + res.stderr);
      turnResults.push({
        turn: ti + 1,
        status: res.status,
        signal: res.signal || null,
        elapsedMs: Date.now() - t0,
        freshSession,
        sessionID: activeSessionID,
        assistantChars: text.length,
        assistantText: text.slice(0, 4000),
        stderrTail: res.stderr.slice(-800),
        budgetRejected: budgetRejected || undefined,
      });
      if (res.status !== 0) {
        aborted = budgetRejected ? "budget_cap_reached" : `turn${ti + 1}_exit_${res.status}`;
        break;
      }
      if (!keepSessionStore && task.purgeOpenCodeStoreAfterTurn === ti + 1) {
        // Wipe the harness's own session storage (OpenCode transcripts, logs, shell
        // artifacts) for both arms. The project directory and ADAPTIVE_MEMORY_DIR
        // (am-data) are untouched.
        try {
          rmSync(join(env.XDG_DATA_HOME, "opencode"), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          rmSync(join(env.XDG_STATE_HOME, "opencode"), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          purgedStoreAfterTurn = ti + 1;
        } catch (e) {
          seedInfo = { ok: false, error: `purge failed: ${String(e?.message || e)}`, turn: ti + 1 };
          aborted = "purge_failed";
          break;
        }
      }
      if (task.removeFilesAfterTurn && task.removeFilesAfterTurn.turn === ti + 1) {
        for (const rel of task.removeFilesAfterTurn.files || []) {
          rmSync(join(projectDir, ...rel.split("/")), { force: true });
        }
        removedFilesAfterTurn = ti + 1;
      }
      if (task.seedMemory && isPluginArm && task.seedAfterTurn === ti + 1) {
        try {
          const { MemoryEngine } = await import(pathToFileURL(join(repoRoot, "src", "core", "index.ts")).href);
          const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
          try {
            const projectId = engine.journal.listMessages(sessionID)[0]?.projectId ?? "";
            if (!projectId) throw new Error("could not determine projectId from session journal");
            task.seedMemory(engine, projectId, sessionID);
            const records = engine.memory.list({ projectId, statuses: ["active"] }, { limit: 200 });
            seedInfo = { ok: true, records: records.length, turn: ti + 1 };
          } finally {
            engine.close();
          }
        } catch (e) {
          seedInfo = { ok: false, error: String(e?.message || e), turn: ti + 1 };
          aborted = "seed_failed";
          break;
        }
      }
    }
  } finally {
    let stats = { requests: 0, mainRequests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, rejected: 0 };
    let logEntries = [];
    try {
      stats = await proxy.stats();
      logEntries = await proxy.log();
    } catch {}
    await proxy.stop();
    budgetRemaining.promptTokens += stats.promptTokens;
    budgetRemaining.completionTokens += stats.completionTokens;
    budgetRemaining.requests += stats.requests;
    writeNoBom(proxyLog, logEntries.map((e) => JSON.stringify(e)).join("\n") + (logEntries.length ? "\n" : ""));
    const analysis = analyzeRequests(logEntries);
    const checks = task
      .checks(texts, { arm, analysis, projectDir })
      .map(([name, ok, detail]) => ({ name, ok: !!ok, ...(detail ? { detail: String(detail).slice(0, 2000) } : {}) }));
    let engineStats = null;
    if (isPluginArm) {
      try {
        const { MemoryEngine } = await import(pathToFileURL(join(repoRoot, "src", "core", "index.ts")).href);
        const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
        try {
          const stats2 = engine.stats({});
          engineStats = {
            events: stats2.events,
            requests: stats2.requests,
          };
        } finally {
          engine.close();
        }
      } catch (e) {
        engineStats = { error: String(e?.message || e) };
      }
    }
    armResult = {
      arm,
      ok: !aborted && checks.every((c) => c.ok),
      aborted: aborted || undefined,
      taskSelection: armTaskSelection(arm),
      sessionID,
      sessionIds,
      purgedOpenCodeStoreAfterTurn: purgedStoreAfterTurn || undefined,
      removedFilesAfterTurn: removedFilesAfterTurn || undefined,
      expectedFailure: (task.expectedFailureArms || []).includes(arm) || undefined,
      seed: seedInfo || undefined,
      provider: analysis,
      turns: turnResults,
      checks,
      engine: engineStats,
    };
  }
  return armResult;
}

function loadTaskPack(file) {
  const path = resolve(process.cwd(), file);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    console.error(`Invalid --task-pack "${file}": ${String(e?.message || e)}`);
    process.exit(1);
  }
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.tasks) ? parsed.tasks : null;
  if (!list || !list.length) {
    console.error(`Invalid --task-pack "${file}": expected a non-empty JSON array (or { tasks: [...] })`);
    process.exit(1);
  }
  return list.map((raw, index) => {
    const id = String(raw?.id || `task-${index + 1}`);
    const files = raw?.files && typeof raw.files === "object" ? raw.files : {};
    const turns = Array.isArray(raw?.turns)
      ? raw.turns.map((t) => (typeof t === "string" ? { prompt: t } : { prompt: String(t?.prompt ?? ""), ...(t?.newSession ? { newSession: true } : {}) }))
      : [{ prompt: String(raw?.prompt ?? "") }];
    if (turns.some((t) => !t.prompt.trim())) {
      console.error(`Invalid task pack entry "${id}": missing prompt`);
      process.exit(1);
    }
    const checkDefs = Array.isArray(raw?.checks)
      ? raw.checks
      : raw?.verifyCommand
        ? [{ name: "verify command", command: String(raw.verifyCommand), expectExitCode: raw.expectExitCode ?? 0 }]
        : [];
    return {
      id,
      files,
      turns,
      setupCommand: raw?.setupCommand ? String(raw.setupCommand) : undefined,
      setupTimeoutMs: Number.isFinite(raw?.setupTimeoutMs) ? Number(raw.setupTimeoutMs) : undefined,
      expectedFailureArms: Array.isArray(raw?.expectedFailureArms) ? raw.expectedFailureArms.map(String) : undefined,
      checks: (texts, ctx) => {
        const results = [];
        const joined = texts.join("\n");
        for (const c of checkDefs) {
          const name = String(c?.name || c?.command || c?.textIncludes || "check");
          if (c?.textIncludes !== undefined) {
            const ok = joined.includes(String(c.textIncludes));
            results.push([name, ok, ok ? "found in assistant output" : "not found in assistant output"]);
            continue;
          }
          if (!c?.command) {
            results.push([name, false, "check has neither command nor textIncludes"]);
            continue;
          }
          const res = spawnSync(String(c.command), {
            cwd: ctx.projectDir,
            env: process.env,
            shell: true,
            encoding: "utf8",
            timeout: Number(c.timeoutMs) > 0 ? Number(c.timeoutMs) : 60_000,
            windowsHide: true,
            maxBuffer: 16 * 1024 * 1024,
          });
          const ok = res.status === (c.expectExitCode === undefined ? 0 : Number(c.expectExitCode));
          const detail = `${res.stdout || ""}\n${res.stderr || ""}`.trim().slice(-1500) || `exit ${res.status}`;
          results.push([name, ok, detail]);
        }
        if (!results.length) results.push(["no checks defined", false, "task pack entry has no checks"]);
        return results;
      },
    };
  });
}

const suiteTasks =
  suite === "pack"
    ? loadTaskPack(taskPackPath)
    : suite === "local"
      ? buildLocalCodingTasks()
      : suite === "all"
        ? [...buildTasks(), ...buildLocalCodingTasks()]
        : buildTasks();
const tasks = suiteTasks.filter((t) => (taskFilter.length ? taskFilter.includes(t.id) : suite === "local" || suite === "pack" ? true : t.id !== "smoke"));
if (!tasks.length) {
  console.error(`No matching tasks for: ${taskFilter.join(",")}`);
  process.exit(1);
}
const keyInfo = loadApiKey();
if (!keyInfo) {
  console.error(`Missing API key. Set ${preset.envKey} or pass --auth-from-opencode.`);
  process.exit(1);
}
console.log(`provider=${provider} model=${model} profile=${profile} taskSelection=${taskSelection}`);
console.log(`auth source: ${keyInfo.source} (key length ${keyInfo.key.length}, value redacted)`);
console.log(`caps: maxPromptTokens=${maxPromptTokens} maxCompletionTokens=${maxCompletionTokens} maxRequests=${maxRequests}`);

const currentRunRoot = mkdtempSync(join(tmpdir(), "am-real-api-"));
let runIndex = 0;
const budgetRemaining = { promptTokens: 0, completionTokens: 0, requests: 0 };
const out = {
  generatedAt: new Date().toISOString(),
  provider,
  model,
  profile,
  suite,
  settings: {
    suite,
    keepRecentMessages: 4,
    toolOutputRecentWindow: 1,
    compressedToolPreviewChars: previewChars,
    cacheStableBatchMessages: 4,
    autoRetrieveLimit: 8,
    taskSelection,
    configPreset: presetLabel,
    promptOptimizerModes: { plugin: "plugin", "plugin-all": "plugin (preset may override)", "plugin-minimal": "minimal" },
    arms: cliArms.length ? cliArms : "per-task",
    pluginAllUsesTaskSelection: "all",
    focusedFallbackRecords: taskSelection === "focused" ? 5 : 0,
    defaultTokens: 8000,
    preserveStablePrefix: profile !== "eager",
    compactionAuto: false,
    pricing: "not configured (no cost computed; token counts only)",
  },
  caps: { maxPromptTokens, maxCompletionTokens, maxRequests },
  auth: { source: keyInfo.source },
  tasks: [],
  totals: {},
};

function round1(n) {
  return Math.round(n * 10) / 10;
}
function taskDelta(base, target) {
  const b = base.provider;
  const p = target.provider;
  return {
    promptTokensPct: b.promptTokens ? round1(100 * (p.promptTokens - b.promptTokens) / b.promptTokens) : null,
    mainPromptTokensPct: b.mainPromptTokens ? round1(100 * (p.mainPromptTokens - b.mainPromptTokens) / b.mainPromptTokens) : null,
    completionTokensPct: b.completionTokens ? round1(100 * (p.completionTokens - b.completionTokens) / b.completionTokens) : null,
    peakPromptCharsPct: b.peakPromptChars ? round1(100 * (p.peakPromptChars - b.peakPromptChars) / b.peakPromptChars) : null,
    promptCharsPct: b.mainPromptChars ? round1(100 * (p.mainPromptChars - b.mainPromptChars) / b.mainPromptChars) : null,
  };
}
function sumArms(tasksArr, arm, field) {
  return tasksArr.reduce((s, t) => s + (Number(t.arms[arm]?.provider?.[field]) || 0), 0);
}
function sumEng(tasksArr, field) {
  return tasksArr.reduce((s, t) => {
    let n = 0;
    for (const arm of ["plugin", "plugin-all", "plugin-minimal"]) n += Number(t.arms[arm]?.engine?.requests?.[field]) || 0;
    return s + n;
  }, 0);
}

let failed = false;
let allChecksOk = true;
for (const task of tasks) {
  console.log(`\n=== task ${task.id} ===`);
  const taskOut = { id: task.id, arms: {} };
  const taskArms = cliArms.length ? cliArms : task.arms ?? ["baseline", "plugin"];
  for (const arm of taskArms) {
    const r = await runArm({ task, arm, index: runIndex++, keyInfo, budgetRemaining });
    taskOut.arms[arm] = r;
    console.log(
      `  ${arm}: selection=${r.taskSelection} main=${r.provider.mainRequests} aux=${r.provider.auxRequests} prompt=${r.provider.promptTokens} completion=${r.provider.completionTokens} cached=${r.provider.cachedTokens} peakChars=${r.provider.peakPromptChars} compressedReqs=${r.provider.compressedNoteRequests} checks=${r.checks.filter((c) => c.ok).length}/${r.checks.length}${r.seed ? ` seed=${r.seed.ok ? r.seed.records + " records" : "FAILED"}` : ""}${r.aborted ? ` ABORTED=${r.aborted}` : ""}`,
    );
    const expectedFailure = (task.expectedFailureArms || []).includes(arm);
    if ((r.aborted || r.provider.errors.length) && !expectedFailure) failed = true;
  }
  const arms = taskOut.arms;
  taskOut.deltas = {};
  if (arms.baseline && arms.plugin) taskOut.deltas.plugin_vs_baseline = taskDelta(arms.baseline, arms.plugin);
  if (arms.baseline && arms["plugin-all"]) taskOut.deltas["plugin-all_vs_baseline"] = taskDelta(arms.baseline, arms["plugin-all"]);
  if (arms.plugin && arms["plugin-all"]) taskOut.deltas["plugin-all_vs_plugin"] = taskDelta(arms.plugin, arms["plugin-all"]);
  if (arms.plugin && arms["plugin-minimal"]) taskOut.deltas["plugin-minimal_vs_plugin"] = taskDelta(arms.plugin, arms["plugin-minimal"]);
  taskOut.delta = taskOut.deltas.plugin_vs_baseline ?? taskOut.deltas["plugin-minimal_vs_plugin"] ?? taskOut.deltas["plugin-all_vs_plugin"] ?? taskOut.deltas["plugin-all_vs_baseline"] ?? {};
  out.tasks.push(taskOut);
  if (Object.values(arms).some((a) => !a.ok)) allChecksOk = false; // task correctness is reported, not a harness failure
}

function armTotals(arm) {
  const prompt = sumArms(out.tasks, arm, "promptTokens");
  const completion = sumArms(out.tasks, arm, "completionTokens");
  const cached = sumArms(out.tasks, arm, "cachedTokens");
  return {
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: prompt + completion,
    cachedTokens: cached,
    freshPromptTokens: prompt - cached,
    cacheHitRatio: prompt ? Math.round((cached / prompt) * 1000) / 1000 : 0,
    reasoningTokens: sumArms(out.tasks, arm, "reasoningTokens"),
    requests: sumArms(out.tasks, arm, "requests"),
    mainRequests: sumArms(out.tasks, arm, "mainRequests"),
    mainPromptChars: sumArms(out.tasks, arm, "mainPromptChars"),
    peakPromptChars: out.tasks.reduce((m, t) => Math.max(m, t.arms[arm]?.provider?.peakPromptChars || 0), 0),
  };
}
function deltaTotals(base, target) {
  return {
    promptTokensPct: base.promptTokens ? round1(100 * (target.promptTokens - base.promptTokens) / base.promptTokens) : null,
    completionTokensPct: base.completionTokens ? round1(100 * (target.completionTokens - base.completionTokens) / base.completionTokens) : null,
    totalTokensPct: base.totalTokens ? round1(100 * (target.totalTokens - base.totalTokens) / base.totalTokens) : null,
    freshPromptTokensPct: base.freshPromptTokens ? round1(100 * (target.freshPromptTokens - base.freshPromptTokens) / base.freshPromptTokens) : null,
    cachedTokensPct: base.cachedTokens ? round1(100 * (target.cachedTokens - base.cachedTokens) / base.cachedTokens) : null,
  };
}
const armNames = [...new Set(out.tasks.flatMap((t) => Object.keys(t.arms)))];
const totalsByArm = {};
for (const arm of armNames) totalsByArm[arm] = armTotals(arm);
const totals = { ...totalsByArm };
let deltaInfo = null;
if (totalsByArm.baseline && totalsByArm.plugin) {
  totals.delta = deltaTotals(totalsByArm.baseline, totalsByArm.plugin);
  deltaInfo = { base: "baseline", target: "plugin" };
} else if (totalsByArm.plugin && totalsByArm["plugin-minimal"]) {
  totals.delta = deltaTotals(totalsByArm.plugin, totalsByArm["plugin-minimal"]);
  deltaInfo = { base: "plugin", target: "plugin-minimal" };
} else if (totalsByArm.plugin && totalsByArm["plugin-all"]) {
  totals.delta = deltaTotals(totalsByArm.plugin, totalsByArm["plugin-all"]);
  deltaInfo = { base: "plugin", target: "plugin-all" };
}
out.totals = {
  ...totals,
  engineRecorded: {
    promptTokens: sumEng(out.tasks, "inputTokens"),
    completionTokens: sumEng(out.tasks, "outputTokens") + sumEng(out.tasks, "reasoningTokens"),
    outputTokens: sumEng(out.tasks, "outputTokens"),
    reasoningTokens: sumEng(out.tasks, "reasoningTokens"),
    cachedTokens: sumEng(out.tasks, "cacheReadTokens"),
    requests: sumEng(out.tasks, "count"),
  },
  budgetUsed: { ...budgetRemaining },
};
out.ok = !failed;
out.taskChecksOk = allChecksOk;

writeNoBom(outPath, JSON.stringify(out, null, 2));
console.log(`\n=== totals ===`);
for (const arm of armNames) {
  const t = out.totals[arm];
  console.log(`${arm}: prompt=${t.promptTokens} completion=${t.completionTokens} cached=${t.cachedTokens} requests=${t.requests} peakChars=${t.peakPromptChars}`);
}
if (out.totals.delta && deltaInfo) {
  console.log(`delta (${deltaInfo.base} -> ${deltaInfo.target}): prompt=${out.totals.delta.promptTokensPct}% completion=${out.totals.delta.completionTokensPct}% total=${out.totals.delta.totalTokensPct}%`);
}
console.log(`engine recorded: prompt=${out.totals.engineRecorded.promptTokens} completion=${out.totals.engineRecorded.completionTokens} cached=${out.totals.engineRecorded.cachedTokens} requests=${out.totals.engineRecorded.requests}`);
console.log(`wrote ${outPath}`);

if (keep) {
  console.log(`Kept sandbox: ${currentRunRoot}`);
} else {
  try {
    rmSync(currentRunRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Windows may keep handles briefly
  }
}
process.exit(failed ? 1 : 0);
