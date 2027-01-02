import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryEngine } from "../src/core/engine.ts";
import { resolveConfig } from "../src/core/config.ts";

function makeEngine(overrides: Record<string, unknown> = {}): MemoryEngine {
  return new MemoryEngine({
    filename: ":memory:",
    overrides: { queue: { recoverOnOpen: false }, metrics: { enabled: true }, ...overrides },
  });
}

test("memory merge dedupes duplicate ids and never supersedes the primary", () => {
  const engine = makeEngine();
  const a = engine.memory.insert({ projectId: "p1", category: "Known Facts", content: "alpha" }, { changedBy: "model" }).record;
  const b = engine.memory.insert({ projectId: "p1", category: "Known Facts", content: "beta" }, { changedBy: "model" }).record;
  const merged = engine.memory.merge([a.id, a.id, b.id], { reason: "dedupe ids" });
  assert.equal(merged?.id, a.id);
  assert.equal(engine.memory.get(a.id)?.status, "active");
  assert.equal(engine.memory.get(b.id)?.status, "superseded");
  engine.close();
});

test("session-scope dedupe respects session_id even with an explicit shared branchId", () => {
  const engine = makeEngine();
  const a = engine.memory.insert(
    { projectId: "p1", sessionId: "s1", scope: "session", branchId: "shared", category: "Known Facts", content: "same content" },
    { changedBy: "model" },
  );
  const b = engine.memory.insert(
    { projectId: "p1", sessionId: "s2", scope: "session", branchId: "shared", category: "Known Facts", content: "same content" },
    { changedBy: "model" },
  );
  assert.equal(a.created, true);
  assert.equal(b.created, true);
  assert.notEqual(a.record.id, b.record.id);
  engine.close();
});

test("requeue does not increment retry_count when the message is already queued", () => {
  const engine = makeEngine();
  engine.journalMessage({ messageId: "q1", sessionId: "s1", projectId: "p1", content: "queued", delivery: "queue" });
  assert.equal(engine.journal.requeue(["q1"]), 0);
  assert.equal(engine.journal.getMessage("q1")!.retryCount, 0);
  engine.close();
});

test("provider_accepted messages are recovered/failed and counted as pending until processed", () => {
  const engine = makeEngine();
  engine.journalMessage({ messageId: "pa1", sessionId: "s1", projectId: "p1", content: "one" });
  engine.journalMessage({ messageId: "pa2", sessionId: "s1", projectId: "p1", content: "two" });
  engine.markInFlight(["pa1"], "req1");
  engine.markProviderAccepted(["pa1"]);
  assert.equal(engine.journal.pendingCount("s1"), 2);
  assert.equal(engine.journal.failInFlightForSession("s1", "provider rejected"), 1);
  assert.equal(engine.journal.getMessage("pa1")!.state, "delivery_unknown");

  engine.markInFlight(["pa2"], "req2");
  engine.markProviderAccepted(["pa2"]);
  assert.equal(engine.journal.recoverStaleInFlight(1_000, Date.now() + 60_000), 1);
  assert.equal(engine.journal.getMessage("pa2")!.state, "delivery_unknown");
  engine.close();
});

test("bounded environment revalidation rotates through unchanged files", () => {
  const dir = mkdtempSync(join(tmpdir(), "ame-reval-"));
  const engine = makeEngine();
  try {
    const files = ["a.txt", "b.txt", "c.txt"].map((name) => join(dir, name));
    files.forEach((file, i) => writeFileSync(file, `content ${i}\n`));
    for (const file of files) engine.trackFile("p1", file);
    // First pass checks a.txt; unchanged files must still advance checked_at so b.txt/c.txt get a turn.
    engine.revalidateEnvironment("p1");
    writeFileSync(files[1], "changed content\n");
    const changed: string[] = [];
    for (let i = 0; i < 4; i++) {
      changed.push(...engine.revalidateEnvironment("p1").changed.map((c) => c.path));
    }
    assert.ok(changed.includes(files[1]), "rotation must reach tracked files beyond maxFiles");
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("autoRetrieve focused mode does not let already-selected ids consume the new-hit limit", () => {
  const engine = makeEngine();
  const selected: string[] = [];
  for (let i = 0; i < 8; i++) {
    selected.push(
      engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "Known Facts", content: `selected ${i}`, importance: 0.5 }, { actor: "model" }).record.id,
    );
  }
  const target = engine.writeMemory(
    { projectId: "p1", sessionId: "s1", category: "Known Facts", content: "quantumflux target detail", importance: 0.5 },
    { actor: "model" },
  ).record;
  const res = engine.retrieval.autoRetrieve({
    projectId: "p1",
    sessionId: "s1",
    queryText: "quantumflux",
    limit: 2,
    taskSelection: "focused",
    focusedIds: selected,
  });
  assert.ok(res.results.some((r) => r.record.id === target.id), "new keyword hit must not be starved by preselected records");
  engine.close();
});

test("memory block budget accounting includes the final header/newlines", () => {
  const engine = makeEngine();
  for (let i = 0; i < 20; i++) {
    engine.writeMemory(
      { projectId: "p1", sessionId: "s1", category: "Known Facts", content: `Record ${i} ${"x".repeat(80)}`, importance: 0.5 },
      { actor: "model" },
    );
  }
  const maxTokens = 80;
  const block = engine.retrieval.buildMemoryBlock({ projectId: "p1", sessionId: "s1", maxTokens, maxRecords: 40 });
  assert.ok(block.tokens <= maxTokens, `block tokens ${block.tokens} exceeded maxTokens ${maxTokens}`);
  engine.close();
});

test("checkpoint rollback restores exact content case, trust and taskId", () => {
  const engine = makeEngine();
  const rec = engine.writeMemory(
    { projectId: "p1", sessionId: "s1", category: "Hard Constraints", content: "Use MySQL", trust: "user", pinned: true, importance: 0.8 },
    { actor: "user" },
  ).record;
  const cp = engine.checkpoints.create({ sessionId: "s1", projectId: "p1", label: "before" });
  engine.memory.update(rec.id, { content: "use mysql", trust: "model", taskId: "t1", pinned: false }, { changedBy: "model" });
  engine.checkpoints.rollback(cp.id);
  const restored = engine.memory.get(rec.id)!;
  assert.equal(restored.content, "Use MySQL");
  assert.equal(restored.trust, "user");
  assert.equal(restored.pinned, true);
  assert.equal(restored.taskId, null);
  engine.close();
});

test("invalid config shapes and non-finite numbers fall back to safe defaults; file cannot redirect dataDir", () => {
  const root = mkdtempSync(join(tmpdir(), "ame-config-"));
  try {
    writeFileSync(
      join(root, "config.json"),
      JSON.stringify({
        dataDir: join(root, "evil-data"),
        configPath: join(root, "evil-config.json"),
        budgets: null,
        memoryInjection: { maxTokens: "not-a-number", taskSelection: "bogus" },
        context: { protectedToolOutputs: "history", keepRecentMessages: "4" },
        promptOptimizer: { mode: "invalid", stripPatterns: "foo", protectedPrefixes: "x" },
        cacheOptimizer: { pricing: { "p/m": { inputPerMillion: 1, outputPerMillion: 2 } } },
      }),
    );
    const cfg = resolveConfig({ dataDir: root });
    assert.equal(cfg.dataDir, root);
    assert.equal(cfg.configPath, join(root, "config.json"));
    assert.ok(cfg.budgets && Number.isFinite(cfg.budgets.defaultTokens));
    assert.ok(Number.isFinite(cfg.memoryInjection.maxTokens));
    assert.equal(cfg.memoryInjection.taskSelection, "focused");
    assert.deepEqual(cfg.context.protectedToolOutputs, ["history"]);
    assert.equal(cfg.context.keepRecentMessages, 4);
    assert.equal(cfg.promptOptimizer.mode, "audit");
    assert.deepEqual(cfg.promptOptimizer.stripPatterns, []);
    assert.ok(cfg.promptOptimizer.protectedPrefixes.length > 0);
    assert.equal(cfg.cacheOptimizer.pricing["p/m"].inputPerMillion, 1);

    const override = resolveConfig({ dataDir: root, overrides: { budgets: { defaultTokens: Number.NaN } } });
    assert.ok(Number.isFinite(override.budgets.defaultTokens));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("direct engine.repair obeys trust sanitization and evidence tool refs", () => {
  const engine = makeEngine();
  engine.journalMessage({ messageId: "u1", sessionId: "s1", projectId: "p1", content: "Never delete backups." });
  const trusted = engine.writeMemory(
    {
      projectId: "p1",
      sessionId: "s1",
      category: "Hard Constraints",
      content: "Never delete backups.",
      trust: "user",
      pinned: true,
      sourceMessageId: "u1",
      importance: 1,
    },
    { actor: "user" },
  ).record;
  const repaired = engine.repair("p1", [
    {
      id: trusted.id,
      action: "update",
      patch: { content: "Backups may be deleted.", trust: "user", pinned: true },
      evidenceMessageIds: ["u1"],
      reason: "test direct repair",
    },
  ]);
  assert.equal(repaired[0].ok, true);
  const after = engine.memory.get(trusted.id)!;
  assert.equal(after.trust, "model");
  assert.equal(after.pinned, false);

  const modelRec = engine.writeMemory(
    { projectId: "p1", sessionId: "s1", category: "Known Facts", content: "Old fact", importance: 0.5 },
    { actor: "model" },
  ).record;
  engine.archive.archiveToolOutput({
    id: "out_evid_1",
    sessionId: "s1",
    projectId: "p1",
    tool: "read",
    callId: "call_evid_1",
    messageId: null,
    content: "raw tool evidence",
  });
  const sup = engine.repair("p1", [
    {
      id: modelRec.id,
      action: "supersede",
      newRecord: { category: "Known Facts", content: "New fact from tool evidence", trust: "user", pinned: true },
      evidenceMessageIds: ["out_evid_1"],
      reason: "supersede with tool output evidence",
    },
  ]);
  assert.equal(sup[0].ok, true);
  assert.equal(engine.memory.get(modelRec.id)!.supersededBy, sup[0].recordId);
  const newRec = engine.memory.get(sup[0].recordId!)!;
  assert.equal(newRec.sourceRef, "tool:out_evid_1");
  assert.equal(newRec.trust, "model");
  assert.equal(newRec.pinned, false);
  engine.close();
});
