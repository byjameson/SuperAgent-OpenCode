import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryEngine } from "../src/core/engine.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "ame-verify-"));
}

function makeEngine(overrides: Record<string, unknown> = {}): MemoryEngine {
  return new MemoryEngine({
    filename: ":memory:",
    overrides: { queue: { recoverOnOpen: false }, ...overrides },
  });
}

test("externally modified file invalidates related memory (stale) and self-healing repairs it with evidence", () => {
  const dir = tempDir();
  const file = join(dir, "app.ts");
  writeFileSync(file, "export const port = 3000;\n");
  const engine = makeEngine();
  engine.journalMessage({ messageId: "u1", sessionId: "s1", projectId: "p1", content: "The server port is 3000." });
  engine.trackFile("p1", file);
  const rec = engine.writeMemory(
    { projectId: "p1", sessionId: "s1", category: "File References", content: "app.ts uses port 3000", fileRefs: [file], sourceMessageId: "u1", verification: "verified" },
    { actor: "model" },
  ).record;

  // external change
  writeFileSync(file, "export const port = 4000;\n");
  const v = engine.verify("p1");
  assert.ok(v.staleFiles.includes(file));
  assert.equal(engine.memory.get(rec.id)!.verification, "stale");
  const staleIssue = engine.verification.listIssues("p1", "open").find((i) => i.kind === "stale_file" && i.memoryId === rec.id);
  assert.ok(staleIssue);

  // repair without evidence is rejected
  const rejected = engine.repair("p1", [{ id: rec.id, action: "update", patch: { content: "app.ts uses port 4000" }, reason: "file changed" }]);
  assert.equal(rejected[0].ok, false);
  assert.match(rejected[0].error ?? "", /evidence/);
  assert.equal(engine.memory.get(rec.id)!.verification, "stale");

  // repair with real evidence succeeds, resolves issue, keeps old version
  const fixed = engine.repair("p1", [
    { id: rec.id, action: "update", patch: { content: "app.ts uses port 4000", fileRefs: [file] }, evidenceMessageIds: ["u1"], reason: "re-read current file; port changed externally" },
  ]);
  assert.equal(fixed[0].ok, true);
  const after = engine.memory.get(rec.id)!;
  assert.match(after.content, /4000/);
  assert.equal(after.verification, "verified");
  assert.ok(after.version >= 3);
  assert.ok(engine.memory.listVersions(rec.id).some((v) => /3000/.test(v.content)));
  assert.equal(engine.verification.listIssues("p1", "open").filter((i) => i.memoryId === rec.id).length, 0);

  // verify again: file hash was refreshed by repair, no new stale issue
  const v2 = engine.verify("p1");
  assert.ok(!v2.openIssues.some((i) => i.kind === "stale_file" && i.memoryId === rec.id));
  engine.close();
  rmSync(dir, { recursive: true, force: true });
});

test("verification detects conflicting pinned user instructions, missing sources and duplicates", () => {
  const engine = makeEngine();
  engine.journalMessage({ messageId: "u1", sessionId: "s1", projectId: "p1", content: "Use tabs for indentation." });
  engine.journalMessage({ messageId: "u2", sessionId: "s1", projectId: "p1", content: "Use spaces for indentation." });
  const i1 = engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "User Instructions", content: "Use tabs for indentation.", trust: "user", pinned: true, sourceMessageId: "u1", importance: 1 }, { actor: "model" }).record;
  const i2 = engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "User Instructions", content: "Use spaces for indentation.", trust: "user", pinned: true, sourceMessageId: "u2", importance: 1 }, { actor: "model" }).record;
  assert.equal(i1.trust, "user");
  assert.equal(i2.trust, "user");

  const ghost = engine.writeMemory({ projectId: "p1", category: "Known Facts", content: "Ghost-sourced fact", sourceMessageId: "ghost_msg" }, { actor: "model" }).record;
  const dupA = engine.memory.insert({ projectId: "p1", category: "Known Facts", content: "Duplicate record", dedupe: false }, { changedBy: "model" }).record;
  const dupB = engine.memory.insert({ projectId: "p1", category: "Known Facts", content: "Duplicate record", dedupe: false }, { changedBy: "model" }).record;

  const v = engine.verify("p1");
  const kinds = engine.verification.listIssues("p1", "open");
  assert.ok(kinds.some((i) => i.kind === "conflicting_pinned_instructions" && i.memoryId === i1.id));
  assert.ok(kinds.some((i) => i.kind === "conflicting_pinned_instructions" && i.memoryId === i2.id));
  assert.ok(kinds.some((i) => i.kind === "missing_source" && i.memoryId === ghost.id));
  assert.ok(kinds.some((i) => i.kind === "duplicate" && i.memoryId === dupA.id));
  assert.ok(kinds.some((i) => i.kind === "duplicate" && i.memoryId === dupB.id));

  // Calling verify again does not duplicate open issues.
  const countBefore = engine.verification.listIssues("p1", "open").length;
  engine.verify("p1");
  assert.equal(engine.verification.listIssues("p1", "open").length, countBefore);
  assert.ok(v.newIssues > 0);

  // Resolve conflicting instructions with evidence: supersede i1 with u2 content and invalidate i2.
  const fixed = engine.repair("p1", [
    { id: i1.id, action: "invalidate", reason: "user later instructed spaces (message u2)" },
    { id: i2.id, action: "update", patch: { verification: "verified" }, evidenceMessageIds: ["u2"], reason: "confirmed current instruction" },
  ]);
  assert.ok(fixed.every((r) => r.ok));
  const open = engine.verification.listIssues("p1", "open");
  assert.ok(!open.some((i) => i.kind === "conflicting_pinned_instructions" && (i.memoryId === i1.id || i.memoryId === i2.id)));
  engine.close();
});

test("repair attempts are bounded by configuration", () => {
  const engine = makeEngine({ verification: { maxRepairAttempts: 1, checkStaleFiles: false, autoMarkStaleFiles: false } });
  engine.journalMessage({ messageId: "u1", sessionId: "s1", projectId: "p1", content: "Fact is A" });
  const rec = engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "Known Facts", content: "Fact is A", sourceMessageId: "u1" }, { actor: "model" }).record;
  const first = engine.repair("p1", [{ id: rec.id, action: "update", patch: { content: "Fact is B" }, evidenceMessageIds: ["u1"], reason: "first repair" }]);
  assert.equal(first[0].ok, true);
  const second = engine.repair("p1", [{ id: rec.id, action: "update", patch: { content: "Fact is C" }, evidenceMessageIds: ["u1"], reason: "second repair" }]);
  assert.equal(second[0].ok, false);
  assert.match(second[0].error ?? "", /budget exhausted/);
  assert.match(engine.memory.get(rec.id)!.content, /Fact is B/);
  engine.close();
});

test("checkpoint rollback restores memory state, archives branch-local additions, and keeps versions", () => {
  const engine = makeEngine();
  engine.journalMessage({ messageId: "u1", sessionId: "s1", projectId: "p1", content: "Use PostgreSQL." });
  const goal = engine.writeMemory({ projectId: "p1", sessionId: "s1", scope: "session", category: "Technical Decisions", content: "Use MySQL", sourceMessageId: "u1" }, { actor: "model" }).record;
  engine.writeMemory({ projectId: "p1", sessionId: "s1", scope: "session", category: "Goals", content: "Ship v1", trust: "user", pinned: true, sourceMessageId: "u1", importance: 1 }, { actor: "model" });
  const cp = engine.checkpoints.create({ sessionId: "s1", projectId: "p1", messageId: "u1", seq: 1, label: "before change" });

  // After checkpoint: change the decision, add a new memory (same session, newer origin seq)
  engine.memory.update(goal.id, { content: "Use PostgreSQL", supersededBy: null }, { changedBy: "model", reason: "user changed decision" });
  const added = engine.writeMemory({ projectId: "p1", sessionId: "s1", scope: "session", category: "TODO", content: "Migrate database", originSeq: 2 }, { actor: "model" }).record;

  const res = engine.checkpoints.rollback(cp.id);
  assert.ok(res.restored >= 1);
  assert.ok(res.archived >= 1);
  assert.equal(engine.memory.get(goal.id)!.content, "Use MySQL");
  assert.equal(engine.memory.get(added.id)!.status, "archived");
  // versions are not deleted by rollback
  const versions = engine.memory.listVersions(goal.id);
  assert.ok(versions.length >= 3);
  assert.ok(versions.some((v) => v.content === "Use PostgreSQL"));
  assert.ok(versions.some((v) => v.content === "Use MySQL"));
  const pinned = engine.memory.list({ projectId: "p1", sessionId: "s1", pinnedOnly: true, statuses: ["active"] });
  assert.ok(pinned.some((r) => r.content === "Ship v1"));
  engine.close();
});

test("forked session gets an isolated copy of session memory; project memory stays shared", () => {
  const engine = makeEngine();
  engine.journalMessage({ messageId: "u1", sessionId: "s1", projectId: "p1", content: "Session one task" });
  const s1mem = engine.writeMemory({ projectId: "p1", sessionId: "s1", scope: "session", category: "TODO", content: "Session one task" }, { actor: "model" }).record;
  const proj = engine.writeMemory({ projectId: "p1", category: "Architecture", content: "Shared architecture fact" }, { actor: "model" }).record;

  const fork = engine.checkpoints.forkSession({ fromSessionId: "s1", toSessionId: "s2", projectId: "p1" });
  assert.equal(fork.copied, 1);
  const s2mem = engine.memory.list({ projectId: "p1", sessionId: "s2", scope: "session", statuses: ["active"] });
  assert.equal(s2mem.length, 1);
  assert.notEqual(s2mem[0].id, s1mem.id);
  assert.equal(s2mem[0].content, "Session one task");

  // Mutating the fork's memory must not affect the original branch.
  engine.memory.update(s2mem[0].id, { content: "Session two experimental task" }, { changedBy: "model", reason: "fork experiment" });
  assert.equal(engine.memory.get(s1mem.id)!.content, "Session one task");
  // Project memory is visible from both branches.
  assert.ok(engine.retrieval.search("Shared architecture", { projectId: "p1", sessionId: "s2" }).some((h) => h.record.id === proj.id));
  assert.equal(engine.memory.list({ projectId: "p1", sessionId: "s1", scope: "session", statuses: ["active"] }).length, 1);
  engine.close();
});
