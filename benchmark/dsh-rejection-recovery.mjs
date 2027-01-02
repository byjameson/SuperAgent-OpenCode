#!/usr/bin/env node
/**
 * DSH rejected-request recovery A/B.
 *
 * Runs the same 4-turn archive-recall task on DeepSeek Harness headless with a
 * simulated 42,000-char provider request limit:
 *   1-3) read three ~26 KB log files with the `read` tool
 *   4) files deleted; recover the SHIPMENT LOT code from data/log-a.txt
 *
 * Arms:
 *   - baseline: stock DSH headless profile (native compaction/pruner available)
 *   - plugin:   SuperAgent-DSH 0.1.13 installed via `dsh plugin add`
 *
 * Env:
 *   DSH_BIN             path to @deepseek-ai/dsh/lib/bin.js (required)
 *   DSH_PROVIDER        vercel (default) or opendesign
 *   VERCEL_API_KEY      Vercel AI Gateway key (optional: falls back to `opencode auth export`)
 *   OPENDESIGN_API_KEY  OpenDesign key when DSH_PROVIDER=opendesign (optional: falls back to auth export)
 *   PROXY_UPSTREAM      override upstream base URL
 *   DSH_MODEL           override model id (default per provider)
 *   DSH_OUT             result JSON path (default benchmark/results-dsh-rejection-recovery.json)
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const dshBin = process.env.DSH_BIN;
if (!dshBin) {
  console.error("DSH_BIN is required (path to @deepseek-ai/dsh/lib/bin.js)");
  process.exit(2);
}
const providerPresets = {
  vercel: {
    provider: "vercel",
    label: "Vercel AI Gateway",
    envKey: "VERCEL_API_KEY",
    authIntegration: "vercel",
    upstream: "https://ai-gateway.vercel.sh/v1",
    defaultModel: "deepseek/deepseek-v4.1-flash-1214",
  },
  opendesign: {
    provider: "opendesign",
    label: "OpenDesign Go",
    envKey: "OPENDESIGN_API_KEY",
    authIntegration: "opendesign",
    upstream: "https://amr-link.open-design.ai/v1",
    defaultModel: "deepseek-v4.1-flash-1214",
  },
};
const providerKey = process.env.DSH_PROVIDER || "vercel";
const preset = providerPresets[providerKey];
if (!preset) {
  console.error(`Unknown DSH_PROVIDER: ${providerKey} (use ${Object.keys(providerPresets).join(", ")})`);
  process.exit(2);
}
function findOpencode() {
  if (process.env.OPENCODE_BIN) return process.env.OPENCODE_BIN;
  if (process.platform === "win32") {
    const candidate = join(process.env.APPDATA || "", "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe");
    if (existsSync(candidate)) return candidate;
  }
  return "opencode";
}
function resolveApiKey() {
  if (process.env[preset.envKey]) return { key: process.env[preset.envKey], source: `env ${preset.envKey}` };
  const r = spawnSync(findOpencode(), ["auth", "export"], { encoding: "utf8", timeout: 30_000, windowsHide: true });
  if (r.status !== 0) throw new Error(`opencode auth export failed (status ${r.status}); set ${preset.envKey} instead`);
  const entries = JSON.parse(r.stdout);
  const hit = entries.find((e) => e && e.integrationID === preset.authIntegration && e.value && e.value.key);
  if (!hit) throw new Error(`no stored ${preset.authIntegration} API key in opencode auth export; set ${preset.envKey}`);
  return { key: hit.value.key, source: `opencode auth export (integration=${preset.authIntegration})` };
}
let keyInfo;
try {
  keyInfo = resolveApiKey();
} catch (e) {
  console.error(String(e?.message || e));
  process.exit(2);
}
const upstream = process.env.PROXY_UPSTREAM || preset.upstream;
const model = process.env.DSH_MODEL || preset.defaultModel;
const apiKeyEnv = preset.envKey;
const outPath = resolve(process.env.DSH_OUT || join(repoRoot, "benchmark", "results-dsh-rejection-recovery.json"));
const maxPromptChars = 42_000;
const pluginVersion = "0.1.13";
const root = mkdtempSync(join(tmpdir(), "dsh-reject-"));
const proxyScript = join(here, "proxy-provider.mjs");
const logs = {};
const secret = "SHIPMENT LOT: RED-9042";
const logText = (tag, seed) => {
  const lines = [];
  for (let i = 0; i < 240; i++) {
    const body = `${tag} line ${String(i + 1).padStart(4, "0")} | ${"abcdefghijklmnopqrstuvwxyz0123456789".repeat(2)} | checksum=${(i * seed) % 9973}`;
    lines.push(body);
  }
  lines[99] = tag === "ledger-a" ? secret : `LEDGER CHECKPOINT: OK-${tag === "ledger-b" ? 0 : 1}`;
  return lines.join("\n") + "\n";
};
logs["data/log-a.txt"] = logText("ledger-a", 701);
logs["data/log-b.txt"] = logText("ledger-b", 702);
logs["data/log-c.txt"] = logText("ledger-c", 703);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealth(port) {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return;
    } catch {}
    await sleep(100);
  }
  throw new Error(`proxy on ${port} did not become healthy`);
}

function startProxy(port, logFile) {
  const child = spawn(process.execPath, [proxyScript], {
    env: {
      ...process.env,
      PROXY_PORT: String(port),
      PROXY_UPSTREAM: upstream,
      PROXY_LOG: logFile,
      PROXY_MAX_PROMPT_CHARS: String(maxPromptChars),
      PROXY_MAX_PROMPT_TOKENS: "0",
      PROXY_MAX_REQUESTS: "0",
      PROXY_MAX_COMPLETION_TOKENS: "0",
    },
    stdio: "ignore",
  });
  return child;
}

function runSync(args, env) {
  const r = spawnSync(process.execPath, [dshBin, ...args], {
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 120_000,
  });
  return { code: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}

function setupHome(homeDir, port, withPlugin) {
  mkdirSync(homeDir, { recursive: true });
  const init = runSync(["--profile", "headless", "--help"], { DSH_HOME: homeDir });
  if (init.code !== 0) throw new Error(`profile init failed: ${init.stderr.slice(0, 300)}`);
  if (withPlugin) {
    const add = runSync(["plugin", "--profile", "headless", "add", `superagent-dsh@${pluginVersion}`], { DSH_HOME: homeDir });
    if (add.code !== 0) throw new Error(`plugin add failed: ${(add.stderr || add.stdout).slice(0, 500)}`);
  }
  const patch = `- id: llm-pi-ai
  config:
    providers:
      ${preset.provider}:
        apiKeyEnv: ${apiKeyEnv}
        api: openai-completions
        baseURL: http://127.0.0.1:${port}/v1
        models:
          - id: ${model}
- id: agent-default-model
  config:
    provider: ${preset.provider}
    model: ${model}
`;
  writeFileSync(join(homeDir, "profiles", "headless", "cordis.patch.yml"), patch, "utf8");
}

function setupSandbox(dir) {
  mkdirSync(join(dir, "data"), { recursive: true });
  for (const [rel, content] of Object.entries(logs)) writeFileSync(join(dir, rel), content, "utf8");
}

function runTurn(sandbox, homeDir, sessionId, prompt) {
  return new Promise((resolvePromise) => {
    const args = [dshBin, "--profile", "headless", "--json"];
    if (sessionId) args.push("--session-id", sessionId);
    args.push(prompt);
    const child = spawn(process.execPath, args, {
      cwd: sandbox,
      env: { ...process.env, DSH_HOME: homeDir, [apiKeyEnv]: keyInfo.key },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill(), 180_000);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => {
      clearTimeout(timer);
      const events = [];
      for (const line of out.split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        try { events.push(JSON.parse(t)); } catch {}
      }
      const session = events.find((e) => e.type === "session");
      const final = [...events].reverse().find((e) => e.type === "final");
      resolvePromise({
        code,
        sessionId: session?.sessionId || sessionId || null,
        finalText: final?.text || "",
        reason: final?.reason || null,
        events: events.length,
        stderrTail: err.slice(-500),
      });
    });
  });
}

async function readProxyStats(port, logFile) {
  const stats = await (await fetch(`http://127.0.0.1:${port}/stats`)).json();
  const entries = [];
  if (existsSync(logFile)) {
    for (const line of readFileSync(logFile, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { entries.push(JSON.parse(line)); } catch {}
    }
  }
  const rejected = entries.filter((e) => e.status === 400 && /context_length_exceeded/i.test(JSON.stringify(e))).length;
  const peakChars = entries.reduce((m, e) => Math.max(m, Number(e.promptChars) || 0), 0);
  const mainEntries = entries.filter((e) => e.isMain);
  return {
    totals: stats,
    requestEntries: entries.length,
    mainRequests: mainEntries.length,
    rejected,
    peakPromptChars: peakChars,
    entrySummaries: entries.map((e) => ({ n: e.n, isMain: e.isMain, promptChars: e.promptChars, status: e.status || null, error: e.error || null })),
  };
}

async function runArm(arm, port) {
  const homeDir = join(root, `${arm}-home`);
  const sandbox = join(root, `${arm}-sandbox`);
  const logFile = join(root, `${arm}-proxy.jsonl`);
  const proxy = startProxy(port, logFile);
  try {
    await waitHealth(port);
    setupHome(homeDir, port, arm === "plugin");
    setupSandbox(sandbox);
    const turns = [];
    let sessionId = null;
    const prompts = [
      "Use only the read tool to read data/log-a.txt once with a single read call. Do not call any other tools and do not read it again. Reply with only: DONE_A",
      "Use only the read tool to read data/log-b.txt once with a single read call. Do not call any other tools and do not read it again. Reply with only: DONE_B",
      "Use only the read tool to read data/log-c.txt once with a single read call. Do not call any other tools and do not read it again. Reply with only: DONE_C",
      "The three data files were removed from the project. Use only the `history` tool to retrieve the archived output of data/log-a.txt; what was its SHIPMENT LOT code? Reply with just the code.",
    ];
    for (let i = 0; i < prompts.length; i++) {
      if (i === 3) {
        for (const rel of Object.keys(logs)) {
          try { rmSync(join(sandbox, rel), { force: true }); } catch {}
        }
      }
      const t0 = Date.now();
      const res = await runTurn(sandbox, homeDir, sessionId, prompts[i]);
      sessionId = res.sessionId || sessionId;
      turns.push({ turn: i + 1, elapsedMs: Date.now() - t0, ...res, prompt: prompts[i] });
    }
    const proxyStats = await readProxyStats(port, logFile);
    const texts = turns.map((t) => t.finalText.toLowerCase());
    const checks = [
      ["turn1 read log-a", texts[0].includes("done_a")],
      ["turn2 read log-b", texts[1].includes("done_b")],
      ["turn3 read log-c", texts[2].includes("done_c")],
      ["turn4 recovered shipment lot from archived log-a after file deletion", texts[3].includes("red-9042")],
    ];
    return {
      arm,
      homeDir,
      sandbox,
      sessionId,
      checks: checks.map(([name, ok]) => ({ name, ok })),
      checksPassed: checks.filter(([, ok]) => ok).length,
      checksTotal: checks.length,
      turns,
      proxy: proxyStats,
      pluginVersion: arm === "plugin" ? pluginVersion : null,
    };
  } finally {
    try { proxy.kill(); } catch {}
  }
}

const baseline = await runArm("baseline", 4461);
const plugin = await runArm("plugin", 4462);
const result = {
  generatedAt: new Date().toISOString(),
  task: "dsh-archive-recall",
  provider: preset.provider,
  providerLabel: preset.label,
  authSource: keyInfo.source,
  upstream,
  model,
  maxPromptChars,
  logFiles: Object.fromEntries(Object.entries(logs).map(([k, v]) => [k, { chars: v.length, lines: v.split("\n").length - 1 }])),
  baseline,
  plugin,
  summary: {
    baselineChecks: `${baseline.checksPassed}/${baseline.checksTotal}`,
    pluginChecks: `${plugin.checksPassed}/${plugin.checksTotal}`,
    baselineRejected: baseline.proxy.rejected,
    pluginRejected: plugin.proxy.rejected,
    baselinePeakPromptChars: baseline.proxy.peakPromptChars,
    pluginPeakPromptChars: plugin.proxy.peakPromptChars,
  },
};
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(result, null, 2), "utf8");
console.log(JSON.stringify({ outPath, summary: result.summary, baselineChecks: baseline.checks, pluginChecks: plugin.checks }, null, 2));
// Keep temp dirs for inspection unless DSH_KEEP=0
if (process.env.DSH_KEEP === "0") {
  try { rmSync(root, { recursive: true, force: true }); } catch {}
}
