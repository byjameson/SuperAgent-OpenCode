#!/usr/bin/env node
/**
 * Complex real-OpenCode E2E for the global plugin path + cross-project/session isolation.
 *
 * Isolated sandbox (XDG_CONFIG_HOME/XDG_DATA_HOME/HOME + local mock provider):
 *  - plugin bridge is placed ONLY in the global XDG config plugins directory
 *    (`$XDG_CONFIG_HOME/opencode/plugins/adaptive-memory-engine/index.ts`), no project plugin;
 *  - two projects (A, B) share the same isolated ADAPTIVE_MEMORY_DIR;
 *  - session A1 writes a project fact + a session-only note; fresh session A2 must see the
 *    project fact via injected memory block but NOT the session-only note;
 *  - project B session B1 writes a session-only note; fresh session B2 must see neither
 *    project A's fact nor its own session-only note;
 *  - fresh project A session A3 must still see the project fact, still not the session note.
 *
 * Usage: node benchmark/e2e-opencode-global-isolation.mjs [--keep] [--port 4294]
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
const arg = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 && i + 1 < args.length ? args[i + 1] : def; };
const port = Number(arg("port", process.env.E2E_PORT || "4294"));
const checks = [];
let failed = false;
function check(name, cond, detail) { checks.push({ name, ok: !!cond, detail }); if (!cond) failed = true; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail !== undefined ? `  [${typeof detail === "string" ? detail : JSON.stringify(detail)}]` : ""}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function findOpencode() {
  if (process.env.OPENCODE_BIN) return process.env.OPENCODE_BIN;
  if (process.platform === "win32") {
    const candidate = join(process.env.APPDATA || "", "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe");
    if (existsSync(candidate)) return candidate;
  }
  return "opencode";
}
const root = mkdtempSync(join(tmpdir(), "am-oc-e2e-global-"));
const projA = join(root, "proj-a");
const projB = join(root, "proj-b");
const cfgHome = join(root, "cfg");
const pluginDir = join(cfgHome, "opencode", "plugins", "adaptive-memory-engine");
const dataDir = join(root, "am-data");
const mockLog = join(root, "mock-requests.jsonl");
const mockScript = join(root, "mock-script.json");
const mockOut = join(root, "mock-out.log");
const mockErr = join(root, "mock-err.log");
for (const d of [projA, projB, pluginDir, dataDir]) mkdirSync(d, { recursive: true });
let mockProc;
function writeNoBom(path, content) { writeFileSync(path, content, { encoding: "utf8" }); }
function finish(code) {
  if (!keep && !failed) { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ } }
  else console.log(`Kept sandbox: ${root}`);
  process.exit(code);
}

async function main() {
  const adapterIndex = join(repoRoot, "src", "adapters", "opencode", "index.ts");
  let rel = relative(pluginDir, adapterIndex).split(sep).join("/");
  if (!rel.startsWith(".")) rel = "./" + rel;
  writeNoBom(join(pluginDir, "index.ts"), `export { default } from ${JSON.stringify(rel)};\n`);
  writeNoBom(join(dataDir, "config.json"), JSON.stringify({ promptOptimizer: { mode: "minimal" } }, null, 2));

  const env = {
    ...process.env,
    XDG_CONFIG_HOME: cfgHome,
    XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_STATE_HOME: join(root, "state"),
    HOME: join(root, "home"),
    USERPROFILE: join(root, "home"),
    MOCK_API_KEY: "test-key",
    ADAPTIVE_MEMORY_DIR: dataDir,
    ADAPTIVE_MEMORY_DEBUG: "",
  };
  for (const k of ["XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "HOME", "USERPROFILE"]) mkdirSync(env[k], { recursive: true });
  for (const dir of [projA, projB]) {
    writeNoBom(join(dir, "opencode.jsonc"), JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      model: "mock/mock-1",
      providers: { mock: { name: "Mock Provider", env: ["MOCK_API_KEY"], package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: `http://127.0.0.1:${port}/v1` }, models: { "mock-1": { name: "Mock 1", limit: { context: 1_000_000, input: 1_000_000 } } } } },
      compaction: { auto: false },
    }, null, 2));
  }

  const responses = [
    { tool_calls: [{ id: "call_a1", name: "memory", arguments: { ops: [
      { op: "insert", record: { category: "Known Facts", content: "Project A uses pnpm.", importance: 0.9, scope: "project" } },
      { op: "insert", record: { category: "Session Notes", content: "A_SESSION_ONLY", importance: 0.8, scope: "session" } },
    ] } }], usage: { prompt_tokens: 1000, completion_tokens: 20, cached_tokens: 0 } },
    { content: "SAVED_A", usage: { prompt_tokens: 1100, completion_tokens: 10, cached_tokens: 400 } },
    { content: "pnpm", usage: { prompt_tokens: 900, completion_tokens: 5, cached_tokens: 0 } },
    { tool_calls: [{ id: "call_b1", name: "memory", arguments: { ops: [
      { op: "insert", record: { category: "Session Notes", content: "SESSION_B_SECRET", importance: 0.8, scope: "session" } },
    ] } }], usage: { prompt_tokens: 1000, completion_tokens: 20, cached_tokens: 0 } },
    { content: "SAVED_B", usage: { prompt_tokens: 1100, completion_tokens: 10, cached_tokens: 400 } },
    { content: "NONE_B", usage: { prompt_tokens: 900, completion_tokens: 5, cached_tokens: 0 } },
    { content: "pnpm", usage: { prompt_tokens: 900, completion_tokens: 5, cached_tokens: 0 } },
  ];
  writeNoBom(mockScript, JSON.stringify({ auxContent: "Mock Title", responses }, null, 2));

  const out = (await import("node:fs")).openSync(mockOut, "w");
  const err = (await import("node:fs")).openSync(mockErr, "w");
  mockProc = spawn(process.execPath, [join(repoRoot, "benchmark", "mock-provider.mjs")], {
    env: { ...process.env, MOCK_PORT: String(port), MOCK_LOG: mockLog, MOCK_SCRIPT: mockScript },
    stdio: ["ignore", out, err], windowsHide: true,
  });
  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) { await sleep(100); try { ready = (await fetch(`http://127.0.0.1:${port}/v1/models`)).ok; } catch { /* wait */ } }
  if (!ready) throw new Error(`mock provider failed to start: ${readFileSync(mockErr, "utf8")}`);
  const opencode = findOpencode();
  const run = (cwd, prompt) => spawnSync(opencode, ["run", "--standalone", "--format", "json", "--auto", "-m", "mock/mock-1", prompt], { cwd, env, encoding: "utf8", timeout: 180_000, windowsHide: true });

  const a1 = run(projA, "Store the project fact that Project A uses pnpm and a session-only note A_SESSION_ONLY, then reply SAVED_A.");
  check("global-plugin run A1 (project fact + session note) exit 0 and SAVED_A", a1.status === 0 && a1.stdout.includes("SAVED_A"), { status: a1.status, stderr: (a1.stderr || "").slice(-300) });
  const a2 = run(projA, "What package manager does this project use? Reply only with the name.");
  check("fresh project A session A2 exit 0", a2.status === 0, { status: a2.status, stderr: (a2.stderr || "").slice(-300) });
  const b1 = run(projB, "Store a session-only note SESSION_B_SECRET, then reply SAVED_B.");
  check("global-plugin run B1 (different project) exit 0 and SAVED_B", b1.status === 0 && b1.stdout.includes("SAVED_B"), { status: b1.status, stderr: (b1.stderr || "").slice(-300) });
  const b2 = run(projB, "Say NONE_B.");
  check("fresh project B session B2 exit 0", b2.status === 0, { status: b2.status, stderr: (b2.stderr || "").slice(-300) });
  const a3 = run(projA, "What package manager does this project use? Reply only with the name.");
  check("fresh project A session A3 exit 0", a3.status === 0, { status: a3.status, stderr: (a3.stderr || "").slice(-300) });

  check("no project-local .opencode plugin was installed (bridge lives only in global XDG config)", !existsSync(join(projA, ".opencode")) && !existsSync(join(projB, ".opencode")));
  const log = existsSync(mockLog) ? readFileSync(mockLog, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.isMain) : [];
  const byN = new Map(log.map((r) => [r.n, JSON.stringify(r.messages ?? [])]));
  check("expected 7 main provider requests across 5 runs", log.length === 7, log.map((r) => r.n));
  const a2First = byN.get(2) ?? "";
  const b1First = byN.get(3) ?? "";
  const b2First = byN.get(5) ?? "";
  const a3First = byN.get(6) ?? "";
  check("A2 first request carries injected project fact in <adaptive-memory>, but NOT the session-only note", a2First.includes("Project A uses pnpm.") && a2First.includes("<adaptive-memory>") && !a2First.includes("A_SESSION_ONLY"));
  check("B1 first request does NOT contain project A's fact (different project isolation)", !b1First.includes("Project A uses pnpm."));
  check("B2 first request contains neither project A fact nor its own session-only note", !b2First.includes("Project A uses pnpm.") && !b2First.includes("SESSION_B_SECRET"));
  check("A3 fresh session still receives project fact, never A's session-only note", a3First.includes("Project A uses pnpm.") && !a3First.includes("A_SESSION_ONLY"));

  const dbPath = join(dataDir, "memory.db");
  if (!existsSync(dbPath)) { check("memory.db created by global plugin", false); return; }
  const db = new DatabaseSync(dbPath);
  try {
    const rows = db.prepare("SELECT project_id, scope, category, content FROM memories WHERE status = 'active' ORDER BY created_at").all();
    const fact = rows.find((r) => r.content === "Project A uses pnpm.");
    const sessionA = rows.find((r) => r.content === "A_SESSION_ONLY");
    const sessionB = rows.find((r) => r.content === "SESSION_B_SECRET");
    check("DB stores project fact as project scope and notes as session scope", fact?.scope === "project" && sessionA?.scope === "session" && sessionB?.scope === "session" && fact.project_id !== sessionB.project_id, rows);
    const errors = db.prepare("SELECT COUNT(*) c FROM metric_events WHERE kind = 'adapter_error'").get().c;
    check("no adapter errors recorded", errors === 0, errors);
  } finally { db.close(); }
}

main().then(() => finish(failed ? 1 : 0)).catch((err) => { console.error("E2E harness error:", err); finish(1); });
