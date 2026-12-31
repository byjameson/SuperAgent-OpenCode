#!/usr/bin/env node
/**
 * Multi-repetition A/B benchmark orchestrator for real-API task packs.
 *
 * Runs each (task, arm, repetition) job as an isolated `real-api-ab.mjs` process with
 * its own proxy port, resumes completed jobs, and writes a paired statistical summary
 * (`summary.json` + `analysis.md`). Works with the built-in local coding suite and with
 * external SWE-rebench-style JSON task packs (see docs/BENCHMARK_MULTI_REP.md).
 *
 * Costs real API tokens when not --dry-run. Mock/offline tests cost nothing.
 *
 * Usage:
 *   node benchmark/multi-rep-ab.mjs --auth-from-opencode --provider openscale \
 *     --suite local --tasks all --arms baseline,plugin,plugin-minimal \
 *     --reps 3 --concurrency 2 --out-dir benchmark/out/multi-rep-local
 *
 *   node benchmark/multi-rep-ab.mjs --auth-from-opencode --provider openscale \
 *     --suite pack --task-pack tasks.json --reps 3 --arms baseline,plugin \
 *     --out-dir benchmark/out/multi-rep-pack
 */
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildLocalCodingTasks } from "./local-coding-tasks.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const argv = process.argv.slice(2);
function arg(name, def) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
}
function has(name) {
  return argv.includes(`--${name}`);
}

const suite = arg("suite", "local");
if (!["standard", "local", "all", "pack"].includes(suite)) {
  console.error(`Unknown --suite "${suite}" (expected standard, local, all or pack)`);
  process.exit(2);
}
const provider = arg("provider", "openscale");
const model = arg("model", "");
const profile = arg("profile", "cache-stable");
const taskSelection = arg("task-selection", "focused");
const taskPackPath = arg("task-pack", "");
if (suite === "pack" && !taskPackPath) {
  console.error("--suite pack requires --task-pack <file.json>");
  process.exit(2);
}
const taskFilter = arg("tasks", "all")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s && s !== "all");
const arms = arg("arms", "baseline,plugin")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
for (const a of arms) {
  if (!["baseline", "plugin", "plugin-all", "plugin-minimal"].includes(a)) {
    console.error(`Unknown --arms entry "${a}"`);
    process.exit(2);
  }
}
const reps = Math.max(1, Number(arg("reps", "3")));
const concurrency = Math.max(1, Number(arg("concurrency", "2")));
const basePort = Number(arg("base-port", "4500"));
const outDir = resolve(process.cwd(), arg("out-dir", join("benchmark", "out", `multi-rep-${suite}-${new Date().toISOString().replace(/[:.]/g, "-")}`)));
const resume = has("resume");
const dryRun = has("dry-run");
const turnTimeoutMs = arg("turn-timeout-ms", "600000");
const maxRequests = arg("max-requests", "120");
const maxPromptTokens = arg("max-prompt-tokens", "1000000");
const maxCompletionTokens = arg("max-completion-tokens", "60000");
const authFromOpencode = has("auth-from-opencode");

function loadPackIds(file) {
  try {
    const parsed = JSON.parse(readFileSync(resolve(process.cwd(), file), "utf8"));
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.tasks) ? parsed.tasks : [];
    return list.map((t, i) => String(t?.id || `task-${i + 1}`));
  } catch (e) {
    console.error(`Invalid --task-pack "${file}": ${String(e?.message || e)}`);
    process.exit(2);
  }
}

let taskIds;
if (suite === "local") taskIds = buildLocalCodingTasks().map((t) => t.id);
else if (suite === "pack") taskIds = loadPackIds(taskPackPath);
else if (taskFilter.length) taskIds = taskFilter;
else {
  console.error("For --suite standard/all, pass an explicit --tasks comma list (or use --suite local/pack).");
  process.exit(2);
}
if (taskFilter.length) taskIds = taskIds.filter((id) => taskFilter.includes(id));
if (!taskIds.length) {
  console.error("No matching tasks.");
  process.exit(2);
}

const jobs = [];
for (let rep = 1; rep <= reps; rep++) {
  for (const task of taskIds) {
    for (const arm of arms) {
      const name = `rep${rep}-${task}-${arm}`;
      jobs.push({
        rep,
        task,
        arm,
        name,
        outFile: join(outDir, `${name}.json`),
        logFile: join(outDir, `${name}.log`),
      });
    }
  }
}

mkdirSync(outDir, { recursive: true });
console.log(`multi-rep: suite=${suite} provider=${provider} reps=${reps} tasks=${taskIds.length} arms=${arms.join(",")} jobs=${jobs.length} concurrency=${concurrency}`);
console.log(`outDir=${outDir}`);
if (dryRun) {
  for (const j of jobs) console.log(`  ${j.name}`);
  process.exit(0);
}

function jobDone(job) {
  if (!resume || !existsSync(job.outFile)) return false;
  try {
    const j = JSON.parse(readFileSync(job.outFile, "utf8"));
    return Array.isArray(j.tasks) && j.tasks.some((t) => t.id === job.task && t.arms && job.arm in t.arms);
  } catch {
    return false;
  }
}

function runJob(job, slot) {
  return new Promise((resolveJob) => {
    const args = [
      join(repoRoot, "benchmark", "real-api-ab.mjs"),
      "--provider", provider,
      "--profile", profile,
      "--task-selection", taskSelection,
      "--suite", suite,
      "--tasks", job.task,
      "--arms", job.arm,
      "--port", String(basePort + slot),
      "--out", job.outFile,
      "--max-requests", String(maxRequests),
      "--max-prompt-tokens", String(maxPromptTokens),
      "--max-completion-tokens", String(maxCompletionTokens),
      "--turn-timeout-ms", String(turnTimeoutMs),
    ];
    if (model) args.push("--model", model);
    if (authFromOpencode) args.push("--auth-from-opencode");
    if (suite === "pack") args.push("--task-pack", taskPackFile);
    const log = createWriteStream(job.logFile, { flags: "w" });
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", ...args], { cwd: repoRoot, windowsHide: true });
    child.stdout.pipe(log);
    child.stderr.pipe(log);
    const t0 = Date.now();
    child.on("exit", (code) => {
      log.end();
      resolveJob({ code: code ?? 1, ms: Date.now() - t0 });
    });
    child.on("error", (err) => {
      log.write(`\nspawn error: ${String(err?.message || err)}\n`);
      log.end();
      resolveJob({ code: 1, ms: Date.now() - t0 });
    });
  });
}

// Resolve pack path once (must be absolute for child processes with repoRoot cwd).
const taskPackFile = taskPackPath ? resolve(process.cwd(), taskPackPath) : "";

async function runQueue() {
  const pending = jobs.filter((j) => !jobDone(j));
  const skipped = jobs.length - pending.length;
  if (skipped) console.log(`resume: skipping ${skipped} completed jobs`);
  let next = 0;
  let done = 0;
  let failed = 0;
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, pending.length)) }, async (_, slot) => {
    while (true) {
      const idx = next++;
      if (idx >= pending.length) return;
      const job = pending[idx];
      const res = await runJob(job, slot);
      done++;
      if (res.code !== 0) failed++;
      console.log(`[${done}/${pending.length}] ${job.name} exit=${res.code} wall=${(res.ms / 1000).toFixed(1)}s${res.code !== 0 ? " (see " + job.logFile + ")" : ""}`);
    }
  });
  await Promise.all(workers);
  return { skipped, failed };
}

function loadRows() {
  const rows = [];
  for (const job of jobs) {
    if (!existsSync(job.outFile)) continue;
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(job.outFile, "utf8"));
    } catch {
      continue;
    }
    const task = (parsed.tasks || []).find((t) => t.id === job.task);
    const arm = task?.arms?.[job.arm];
    if (!arm) continue;
    const p = arm.provider || {};
    const checks = arm.checks || [];
    rows.push({
      rep: job.rep,
      task: job.task,
      arm: job.arm,
      ok: !!arm.ok,
      checksOk: checks.filter((c) => c.ok).length,
      checksTotal: checks.length,
      mainRequests: Number(p.mainRequests ?? 0),
      auxRequests: Number(p.auxRequests ?? 0),
      promptTokens: Number(p.promptTokens ?? 0),
      freshPromptTokens: Number(p.freshPromptTokens ?? 0),
      cachedTokens: Number(p.cachedTokens ?? 0),
      completionTokens: Number(p.completionTokens ?? 0),
      cacheHitRatio: p.cacheHitRatio ?? null,
      elapsedMs: (arm.turns || []).reduce((s, t) => s + Number(t.elapsedMs || 0), 0),
      failedRequests: Number(p.failedRequests ?? 0),
      aborted: arm.aborted || null,
    });
  }
  return rows;
}

function mean(xs) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}
function median(xs) {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function sum(xs) {
  return xs.reduce((a, b) => a + b, 0);
}
function fmt(n) {
  return new Intl.NumberFormat("en-US").format(Math.round(n));
}
function pct(x) {
  return `${x >= 0 ? "+" : ""}${x.toFixed(1)}%`;
}

// Approximate two-sided paired sign-test p-value (exact binomial, ignores ties).
function signTestP(diffs) {
  const nz = diffs.filter((d) => Math.abs(d) > 1e-9);
  const n = nz.length;
  if (!n) return 1;
  const k = nz.filter((d) => d > 0).length;
  const m = Math.min(k, n - k);
  let p = 0;
  for (let i = 0; i <= m; i++) {
    let c = 1;
    for (let j = 1; j <= i; j++) c = (c * (n - j + 1)) / j;
    p += c * Math.pow(0.5, n);
  }
  return Math.min(1, 2 * p);
}

function pairedStats(rows, arm, baselineArm = "baseline") {
  const key = (r) => `${r.rep}|${r.task}`;
  const byKey = new Map(rows.map((r) => [`${key(r)}|${r.arm}`, r]));
  const pairs = [];
  for (const r of rows.filter((x) => x.arm === arm)) {
    const b = byKey.get(`${key(r)}|${baselineArm}`);
    if (b) pairs.push({ task: r.task, rep: r.rep, a: r, b });
  }
  if (!pairs.length) return null;
  const metric = (m) => {
    const diffs = pairs.map((p) => m(p.a) - m(p.b));
    const aMean = mean(pairs.map((p) => m(p.a)));
    const bMean = mean(pairs.map((p) => m(p.b)));
    const diffMean = mean(diffs);
    const sd = diffs.length > 1 ? Math.sqrt(sum(diffs.map((d) => (d - diffMean) ** 2)) / (diffs.length - 1)) : 0;
    const se = diffs.length ? sd / Math.sqrt(diffs.length) : 0;
    return {
      armMean: aMean,
      baselineMean: bMean,
      diffMean,
      diffPct: bMean ? (diffMean / bMean) * 100 : null,
      ci95: [diffMean - 1.96 * se, diffMean + 1.96 * se],
      wins: diffs.filter((d) => d < 0).length,
      losses: diffs.filter((d) => d > 0).length,
      ties: diffs.filter((d) => Math.abs(d) <= 1e-9).length,
      signTestP: signTestP(diffs),
    };
  };
  return {
    pairs: pairs.length,
    promptTokens: metric((r) => r.promptTokens),
    freshPromptTokens: metric((r) => r.freshPromptTokens),
    completionTokens: metric((r) => r.completionTokens),
    mainRequests: metric((r) => r.mainRequests),
    elapsedMs: metric((r) => r.elapsedMs),
    correctness: {
      armChecksOk: sum(pairs.map((p) => p.a.checksOk)),
      armChecksTotal: sum(pairs.map((p) => p.a.checksTotal)),
      baselineChecksOk: sum(pairs.map((p) => p.b.checksOk)),
      baselineChecksTotal: sum(pairs.map((p) => p.b.checksTotal)),
      armFullyPassed: pairs.filter((p) => p.a.ok).length,
      baselineFullyPassed: pairs.filter((p) => p.b.ok).length,
    },
  };
}

function buildSummary(rows) {
  const armSummaries = {};
  for (const arm of arms) {
    const rs = rows.filter((r) => r.arm === arm);
    if (!rs.length) continue;
    const checksOk = sum(rs.map((r) => r.checksOk));
    const checksTotal = sum(rs.map((r) => r.checksTotal));
    const prompt = sum(rs.map((r) => r.promptTokens));
    const cached = sum(rs.map((r) => r.cachedTokens));
    armSummaries[arm] = {
      runs: rs.length,
      fullyPassed: rs.filter((r) => r.ok).length,
      checksOk,
      checksTotal,
      promptTokens: prompt,
      freshPromptTokens: sum(rs.map((r) => r.freshPromptTokens)),
      cachedTokens: cached,
      completionTokens: sum(rs.map((r) => r.completionTokens)),
      cacheHitRatio: prompt ? cached / prompt : null,
      mainRequests: sum(rs.map((r) => r.mainRequests)),
      elapsedMs: sum(rs.map((r) => r.elapsedMs)),
      failedRequests: sum(rs.map((r) => r.failedRequests)),
      perRunMeans: {
        promptTokens: mean(rs.map((r) => r.promptTokens)),
        freshPromptTokens: mean(rs.map((r) => r.freshPromptTokens)),
        completionTokens: mean(rs.map((r) => r.completionTokens)),
        mainRequests: mean(rs.map((r) => r.mainRequests)),
        elapsedMs: mean(rs.map((r) => r.elapsedMs)),
      },
    };
  }
  const comparisons = {};
  for (const arm of arms) {
    if (arm === "baseline") continue;
    comparisons[`${arm}_vs_baseline`] = pairedStats(rows, arm, "baseline");
  }
  return {
    generatedAt: new Date().toISOString(),
    suite,
    provider,
    model: model || "(preset default)",
    profile,
    taskSelection,
    reps,
    tasks: taskIds,
    arms,
    jobs: jobs.length,
    completedJobs: rows.length,
    armSummaries,
    comparisons,
    rows,
  };
}

function renderMarkdown(summary) {
  const lines = [];
  lines.push("# Multi-repetition A/B summary", "");
  lines.push(`- Generated: ${summary.generatedAt}`);
  lines.push(`- Suite: ${summary.suite} | Provider: ${summary.provider} | Model: ${summary.model} | Profile: ${summary.profile}`);
  lines.push(`- Repetitions: ${summary.reps} | Tasks: ${summary.tasks.length} | Arms: ${summary.arms.join(", ")} | Completed jobs: ${summary.completedJobs}/${summary.jobs}`, "");
  lines.push("## Arm aggregates", "");
  lines.push("| Arm | Runs | Fully passed | Checks | Prompt | Fresh prompt | Cached | Cache hit | Completion | Main req | Elapsed | Failed req |");
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const [arm, s] of Object.entries(summary.armSummaries)) {
    lines.push(
      `| ${arm} | ${s.runs} | ${s.fullyPassed} | ${s.checksOk}/${s.checksTotal} | ${fmt(s.promptTokens)} | ${fmt(s.freshPromptTokens)} | ${fmt(s.cachedTokens)} | ${(s.cacheHitRatio * 100).toFixed(1)}% | ${fmt(s.completionTokens)} | ${fmt(s.mainRequests)} | ${(s.elapsedMs / 1000).toFixed(1)}s | ${s.failedRequests} |`,
    );
  }
  lines.push("", "## Paired comparisons vs baseline", "");
  for (const [name, c] of Object.entries(summary.comparisons)) {
    if (!c) continue;
    lines.push(`### ${name} (${c.pairs} paired task-runs)`, "");
    lines.push("| Metric | Arm mean | Baseline mean | Diff | Diff % | 95% CI | Wins/Losses/Ties | Sign-test p |");
    lines.push("|---|---:|---:|---:|---:|---|---:|---:|");
    for (const key of ["promptTokens", "freshPromptTokens", "completionTokens", "mainRequests", "elapsedMs"]) {
      const m = c[key];
      lines.push(
        `| ${key} | ${fmt(m.armMean)} | ${fmt(m.baselineMean)} | ${fmt(m.diffMean)} | ${m.diffPct === null ? "n/a" : pct(m.diffPct)} | [${fmt(m.ci95[0])}, ${fmt(m.ci95[1])}] | ${m.wins}/${m.losses}/${m.ties} | ${m.signTestP.toFixed(4)} |`,
      );
    }
    lines.push(
      "",
      `Correctness: arm ${c.correctness.armChecksOk}/${c.correctness.armChecksTotal} checks (${c.correctness.armFullyPassed}/${c.pairs} fully passed) vs baseline ${c.correctness.baselineChecksOk}/${c.correctness.baselineChecksTotal} checks (${c.correctness.baselineFullyPassed}/${c.pairs} fully passed).`,
      "",
    );
  }
  lines.push("## Per-task means (arm vs baseline)", "");
  for (const task of summary.tasks) {
    lines.push(`### ${task}`, "");
    lines.push("| Arm | Runs | Prompt mean | Fresh mean | Completion mean | Main req mean | Elapsed mean | Checks |");
    lines.push("|---|---:|---:|---:|---:|---:|---:|---:|");
    for (const arm of summary.arms) {
      const rs = summary.rows.filter((r) => r.task === task && r.arm === arm);
      if (!rs.length) continue;
      lines.push(
        `| ${arm} | ${rs.length} | ${fmt(mean(rs.map((r) => r.promptTokens)))} | ${fmt(mean(rs.map((r) => r.freshPromptTokens)))} | ${fmt(mean(rs.map((r) => r.completionTokens)))} | ${mean(rs.map((r) => r.mainRequests)).toFixed(1)} | ${(mean(rs.map((r) => r.elapsedMs)) / 1000).toFixed(1)}s | ${sum(rs.map((r) => r.checksOk))}/${sum(rs.map((r) => r.checksTotal))} |`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

const runResult = await runQueue();
const rows = loadRows();
const summary = buildSummary(rows);
summary.orchestrator = runResult;
writeFileSync(join(outDir, "summary.json"), JSON.stringify(summary, null, 2), "utf8");
writeFileSync(join(outDir, "analysis.md"), renderMarkdown(summary), "utf8");
console.log(`\nwrote ${join(outDir, "summary.json")}`);
console.log(`wrote ${join(outDir, "analysis.md")}`);
console.log(`completed jobs: ${rows.length}/${jobs.length}${runResult.failed ? `, failed processes: ${runResult.failed}` : ""}`);
process.exit(runResult.failed ? 1 : 0);
