import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryEngine } from "../src/core/engine.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(repoRoot, "src", "cli.ts");

function runCli(args: string[], input?: string, env?: Record<string, string>) {
  const res = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args], {
    encoding: "utf8",
    input,
    timeout: 60_000,
    windowsHide: true,
    env: env ? { ...process.env, ...env } : process.env,
  });
  return { status: res.status, stdout: res.stdout || "", stderr: res.stderr || "" };
}

test("CLI reads metrics, memory, archive, checkpoints and supports backup/export/import/rollback", () => {
  const root = mkdtempSync(join(tmpdir(), "ame-cli-"));
  const dataDir = join(root, "data");
  const importDataDir = join(root, "data2");
  try {
    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false }, environment: { verifyOnIdle: false } } });
    let checkpointId = "";
    try {
      engine.journalMessage({ messageId: "m1", sessionId: "s1", projectId: "p1", content: "Deploy uses bun keyword zeta" });
      engine.markProcessed(["m1"]);
      checkpointId = engine.checkpoints.create({ sessionId: "s1", projectId: "p1", messageId: "m1", seq: 1, label: "before work" }).id;
      engine.writeMemory(
        {
          projectId: "p1",
          sessionId: "s1",
          scope: "project",
          category: "Known Facts",
          content: "The build uses bun for bundling zeta",
          importance: 0.8,
          originSeq: 1,
        },
        { actor: "user" },
      );
      engine.archive.archiveToolOutput({ id: "out_cli1", sessionId: "s1", projectId: "p1", tool: "shell", content: "zeta beta gamma tool output" });
      engine.archive.archiveMessage({ messageId: "m1", sessionId: "s1", projectId: "p1", role: "user", text: "Deploy uses bun keyword zeta" });
      engine.archive.archiveMessage({ messageId: "m2", sessionId: "s1", projectId: "p1", role: "user", text: "second archived message" });
      engine.recordUsage({ sessionId: "s1", projectId: "p1", provider: "mock", model: "mock-1", usage: { input: 100, output: 20, cacheRead: 40 } });
    } finally {
      engine.close();
    }

    // help / version
    assert.equal(runCli(["help"]).status, 0);
    assert.match(runCli(["version"]).stdout, /superagent \d+\.\d+\.\d+/);

    // projects
    const projects = runCli(["projects", "--data-dir", dataDir, "--json"]);
    assert.equal(projects.status, 0, projects.stderr);
    assert.deepEqual(JSON.parse(projects.stdout), ["p1"]);

    // stats (human and JSON)
    const stats = runCli(["stats", "--data-dir", dataDir, "--project", "p1", "--json"]);
    assert.equal(stats.status, 0, stats.stderr);
    const statsJson = JSON.parse(stats.stdout);
    assert.equal(statsJson.requests.count, 1);
    assert.equal(statsJson.requests.inputTokens, 100);
    assert.equal(statsJson.requests.cacheReadTokens, 40);
    const statsText = runCli(["stats", "--data-dir", dataDir, "--project", "p1"]);
    assert.match(statsText.stdout, /Cache hit ratio: 40\.0%/);

    // memories list + search
    const memJson = JSON.parse(runCli(["memories", "--data-dir", dataDir, "--project", "p1", "--json"]).stdout);
    assert.equal(memJson.length, 1);
    assert.equal(memJson[0].category, "Known Facts");
    const search = JSON.parse(runCli(["search", "zeta", "--data-dir", dataDir, "--project", "p1", "--json"]).stdout);
    assert.equal(search.length, 1);
    assert.equal(search[0].record.content, "The build uses bun for bundling zeta");

    // history + retrieve
    const hist = JSON.parse(runCli(["history", "zeta", "--data-dir", dataDir, "--project", "p1", "--json"]).stdout);
    assert.ok(hist.some((h: { kind: string; id: string }) => h.kind === "message" && h.id === "m1"));
    assert.ok(hist.some((h: { kind: string; id: string }) => h.kind === "tool_output" && h.id === "out_cli1"));
    const retrieved = runCli(["retrieve", "tool:out_cli1", "--data-dir", dataDir]);
    assert.equal(retrieved.status, 0, retrieved.stderr);
    assert.match(retrieved.stdout, /zeta beta gamma tool output/);
    const missing = runCli(["retrieve", "tool:nope", "--data-dir", dataDir]);
    assert.equal(missing.status, 2);

    // verify
    const verify = JSON.parse(runCli(["verify", "--data-dir", dataDir, "--project", "p1", "--json"]).stdout);
    assert.equal(typeof verify.newIssues, "number");
    assert.ok(Array.isArray(verify.openIssues));

    // checkpoints
    const cps = JSON.parse(runCli(["checkpoints", "--data-dir", dataDir, "--session", "s1", "--json"]).stdout);
    assert.equal(cps.length, 1);
    assert.equal(cps[0].id, checkpointId);

    // backup
    const backupPath = join(root, "backup.db");
    const backup = runCli(["backup", backupPath, "--data-dir", dataDir]);
    assert.equal(backup.status, 0, backup.stderr);
    assert.ok(existsSync(backupPath));

    // encrypted backup + restore (AES-256-GCM; key from env, never logged)
    const encPath = join(root, "backup.enc");
    const key = "test-backup-passphrase-123";
    const enc = runCli(["backup", encPath, "--encrypt", "--data-dir", dataDir], undefined, { ADAPTIVE_MEMORY_BACKUP_KEY: key });
    assert.equal(enc.status, 0, enc.stderr);
    const encBytes = readFileSync(encPath);
    assert.equal(encBytes.subarray(0, 8).toString("ascii"), "AMEBAK1\n");
    assert.ok(!encBytes.includes(Buffer.from("SQLite format 3")));
    assert.ok(!enc.stdout.includes(key));
    const restoredPath = join(root, "restored.db");
    const restore = runCli(["restore-backup", encPath, restoredPath, "--data-dir", dataDir], undefined, { ADAPTIVE_MEMORY_BACKUP_KEY: key });
    assert.equal(restore.status, 0, restore.stderr);
    assert.equal(readFileSync(restoredPath).subarray(0, 16).toString("latin1"), "SQLite format 3\u0000");
    const wrongKey = runCli(["restore-backup", encPath, join(root, "bad.db"), "--data-dir", dataDir], undefined, { ADAPTIVE_MEMORY_BACKUP_KEY: "wrong-passphrase-999" });
    assert.notEqual(wrongKey.status, 0);
    assert.match(wrongKey.stderr, /invalid backup passphrase|corrupted/i);
    const noKey = runCli(["restore-backup", encPath, join(root, "bad2.db"), "--data-dir", dataDir], undefined, { ADAPTIVE_MEMORY_BACKUP_KEY: "" });
    assert.notEqual(noKey.status, 0);
    assert.match(noKey.stderr, /ADAPTIVE_MEMORY_BACKUP_KEY/);
    const plainRestored = join(root, "restored-plain.db");
    const restorePlain = runCli(["restore-backup", backupPath, plainRestored, "--data-dir", dataDir]);
    assert.equal(restorePlain.status, 0, restorePlain.stderr);
    assert.equal(readFileSync(plainRestored).subarray(0, 16).toString("latin1"), "SQLite format 3\u0000");

    // export -> import into another project (dedupe/import as user actor)
    const exportPath = join(root, "export.json");
    const exp = runCli(["export-memory", "--data-dir", dataDir, "--project", "p1", "--out", exportPath]);
    assert.equal(exp.status, 0, exp.stderr);
    const exported = JSON.parse(readFileSync(exportPath, "utf8"));
    assert.equal(exported.records.length, 1);
    const imp = runCli(["import-memory", "--data-dir", importDataDir, "--file", exportPath, "--project", "p2", "--json"]);
    assert.equal(imp.status, 0, imp.stderr + imp.stdout);
    const impRes = JSON.parse(imp.stdout);
    assert.equal(impRes.length, 1);
    assert.equal(impRes[0].ok, true);
    const p2Records = JSON.parse(runCli(["memories", "--data-dir", importDataDir, "--project", "p2", "--json"]).stdout);
    assert.equal(p2Records.length, 1);
    assert.equal(p2Records[0].projectId, "p2");
    assert.equal(p2Records[0].content, "The build uses bun for bundling zeta");
    // re-import is idempotent thanks to dedupe
    const imp2 = JSON.parse(runCli(["import-memory", "--data-dir", importDataDir, "--file", exportPath, "--project", "p2", "--json"]).stdout);
    assert.equal(imp2[0].created, false);
    assert.equal(JSON.parse(runCli(["memories", "--data-dir", importDataDir, "--project", "p2", "--json"]).stdout).length, 1);

    // rollback restores the checkpoint snapshot and archives the branch-local record
    const rollback = runCli(["rollback", checkpointId, "--data-dir", dataDir, "--json"]);
    assert.equal(rollback.status, 0, rollback.stderr);
    const rollbackJson = JSON.parse(rollback.stdout);
    assert.equal(rollbackJson.archived, 1);
    assert.equal(JSON.parse(runCli(["memories", "--data-dir", dataDir, "--project", "p1", "--json"]).stdout).length, 0);
    const archivedList = JSON.parse(runCli(["memories", "--data-dir", dataDir, "--project", "p1", "--status", "archived", "--json"]).stdout);
    assert.equal(archivedList.length, 1);

    // repair from a JSON ops file (stdin `-` also supported)
    const opsPath = join(root, "ops.json");
    writeFileSync(opsPath, JSON.stringify([{ id: archivedList[0].id, action: "invalidate", reason: "operator cleanup" }]));
    const repair = JSON.parse(runCli(["repair", "--data-dir", dataDir, "--project", "p1", "--ops", opsPath, "--actor", "user", "--json"]).stdout);
    assert.equal(repair.length, 1);
    assert.equal(repair[0].ok, true);
    assert.equal(repair[0].action, "invalidate");

    // maintenance: prune defaults to dry-run; --apply deletes; vacuum reports sizes
    const dryPrune = runCli(["prune", "--data-dir", dataDir, "--max-archived-messages", "1", "--max-tool-outputs", "1", "--json"]);
    assert.equal(dryPrune.status, 0, dryPrune.stderr);
    const dryPruneJson = JSON.parse(dryPrune.stdout);
    assert.equal(dryPruneJson.dryRun, true);
    assert.equal(dryPruneJson.applied, false);
    assert.ok(dryPruneJson.archivedMessages >= 1);
    const appliedPrune = runCli(["prune", "--data-dir", dataDir, "--max-archived-messages", "1", "--max-tool-outputs", "1", "--max-metric-events", "1", "--apply", "--json"]);
    assert.equal(appliedPrune.status, 0, appliedPrune.stderr);
    const appliedJson = JSON.parse(appliedPrune.stdout);
    assert.equal(appliedJson.dryRun, false);
    assert.ok(appliedJson.archivedMessages >= 1);
    assert.ok(appliedJson.metricEvents >= 1);
    assert.equal(JSON.parse(runCli(["prune", "--data-dir", dataDir, "--max-archived-messages", "1", "--json"]).stdout).archivedMessages, 0);
    const vac = runCli(["vacuum", "--data-dir", dataDir, "--json"]);
    assert.equal(vac.status, 0, vac.stderr);
    const vacJson = JSON.parse(vac.stdout);
    assert.equal(typeof vacJson.afterBytes, "number");
    assert.equal(vacJson.optimized, true);
    assert.equal(runCli(["prune", "--data-dir", dataDir]).status, 1);

    // error handling: missing required options, bad command
    assert.equal(runCli(["verify", "--data-dir", dataDir]).status, 1);
    assert.equal(runCli(["nope", "--data-dir", dataDir]).status, 2);
    const badRepair = runCli(["repair", "--data-dir", dataDir, "--project", "p1", "--ops", "-"], "[not json");
    assert.equal(badRepair.status, 1);
    assert.match(badRepair.stderr, /^error:/);
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows may hold handles briefly
    }
  }
});

test("CLI overwrites backups, restores over existing DBs cleanly, filters archived queries and exports over 500 records", () => {
  const root = mkdtempSync(join(tmpdir(), "ame-cli-extra-"));
  const dataDir = join(root, "data");
  const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false }, environment: { verifyOnIdle: false } } });
  try {
    for (let i = 0; i < 501; i++) {
      engine.memory.insert({ projectId: "p1", category: "Known Facts", content: `exportable fact ${i}` }, { changedBy: "model" });
    }
    const archived = engine.writeMemory({ projectId: "p1", category: "Known Facts", content: "archived needle record" }, { actor: "model" }).record;
    engine.memory.archive(archived.id, "test archive", { changedBy: "system" });
  } finally {
    engine.close();
  }
  try {
    const backupPath = join(root, "repeat-backup.db");
    assert.equal(runCli(["backup", backupPath, "--data-dir", dataDir]).status, 0);
    const secondBackup = runCli(["backup", backupPath, "--data-dir", dataDir]);
    assert.equal(secondBackup.status, 0, secondBackup.stderr);
    assert.equal(readFileSync(backupPath).subarray(0, 16).toString("latin1"), "SQLite format 3\u0000");

    const restoreTarget = join(root, "restore-target.db");
    assert.equal(runCli(["backup", restoreTarget, "--data-dir", dataDir]).status, 0);
    const wal = `${restoreTarget}-wal`;
    writeFileSync(wal, "stale wal");
    const restored = runCli(["restore-backup", backupPath, restoreTarget, "--data-dir", dataDir]);
    assert.equal(restored.status, 0, restored.stderr);
    assert.equal(existsSync(wal), false, "restore must remove stale WAL sidecars");
    assert.equal(readFileSync(restoreTarget).subarray(0, 16).toString("latin1"), "SQLite format 3\u0000");

    const exportPath = join(root, "export.json");
    const exp = runCli(["export-memory", "--data-dir", dataDir, "--project", "p1", "--out", exportPath]);
    assert.equal(exp.status, 0, exp.stderr);
    const exported = JSON.parse(readFileSync(exportPath, "utf8"));
    assert.equal(exported.records.length, 501);

    const search = runCli(["memories", "--data-dir", dataDir, "--project", "p1", "--status", "all", "--query", "needle", "--json"]);
    assert.equal(search.status, 0, search.stderr);
    const found = JSON.parse(search.stdout);
    assert.ok(found.some((r: any) => r.content === "archived needle record"), "archived records must appear with --status all --query");
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows may hold handles briefly
    }
  }
});
