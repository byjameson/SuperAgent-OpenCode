import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryEngine } from "../src/core/engine.ts";
import { MemoryToolService } from "../src/core/tools-service.ts";
import { defaultConfig } from "../src/core/config.ts";

function makeEngine(): MemoryEngine {
  return new MemoryEngine({ filename: ":memory:", overrides: { queue: { recoverOnOpen: false } } });
}

test("id-based retrieval and mutations respect project and session isolation", () => {
  const engine = makeEngine();
  const tools = new MemoryToolService(engine);
  const sessA = engine.writeMemory({ projectId: "A", sessionId: "s1", scope: "session", category: "TODO", content: "A session private" }, { actor: "model" }).record;
  const projA = engine.writeMemory({ projectId: "A", category: "Known Facts", content: "A project fact" }, { actor: "model" }).record;
  const projB = engine.writeMemory({ projectId: "B", category: "Known Facts", content: "B secret fact", importance: 1 }, { actor: "model" }).record;
  const otherSession = engine.writeMemory({ projectId: "A", sessionId: "s2", scope: "session", category: "TODO", content: "Other session secret" }, { actor: "model" }).record;
  const ctxA = { projectId: "A", sessionId: "s1" };
  const deny = { ok: false, error: "memory not found" };

  // memory_search retrieve only returns records visible to this project/session
  const retrieved = JSON.parse(tools.memorySearch({ retrieve: [sessA.id, projA.id, projB.id, otherSession.id] }, ctxA).content);
  assert.deepEqual(retrieved.results.map((r: { id: string }) => r.id).sort(), [projA.id, sessA.id].sort());

  // memory tool: retrieve/update/invalidate/archive/merge/supersede/repair cannot touch foreign ids
  const res = JSON.parse(
    tools.memory(
      {
        ops: [
          { op: "retrieve", id: projB.id },
          { op: "update", id: projB.id, patch: { content: "hacked" } },
          { op: "invalidate", id: otherSession.id, reason: "x" },
          { op: "archive", id: otherSession.id, reason: "x" },
          { op: "merge", ids: [projA.id, projB.id], content: "merged" },
          { op: "supersede", old_id: projB.id, record: { category: "Known Facts", content: "replacement" } },
          { op: "supersede", old_id: projA.id, new_id: projB.id },
          { op: "repair", id: projB.id, action: "invalidate", reason: "no" },
        ],
      },
      ctxA,
    ).content,
  );
  assert.equal(res.results.length, 8);
  for (const r of res.results) {
    assert.equal(r.ok, false);
    assert.equal(r.error, deny.error);
  }
  assert.equal(engine.memory.get(projB.id)!.content, "B secret fact");
  assert.equal(engine.memory.get(projB.id)!.status, "active");
  assert.equal(engine.memory.get(projB.id)!.useCount, 0);
  assert.equal(engine.memory.get(otherSession.id)!.status, "active");
  assert.equal(engine.memory.get(otherSession.id)!.useCount, 0);
  assert.equal(engine.memory.get(projA.id)!.content, "A project fact");

  // insert/write from the tool cannot target another project/session
  const ins = JSON.parse(
    tools.memory(
      {
        ops: [
          { op: "insert", record: { project_id: "B", session_id: "s2", scope: "session", category: "Known Facts", content: "forced into caller scope" } },
        ],
      },
      ctxA,
    ).content,
  );
  assert.equal(ins.results[0].ok, true);
  const created = engine.memory.get(ins.results[0].id)!;
  assert.equal(created.projectId, "A");
  assert.equal(created.sessionId, "s1");

  // history source and archive retrieval are project-bound too
  const outB = engine.archive.archiveToolOutput({ sessionId: "sb", projectId: "B", tool: "bash", content: "B secret output" });
  const msgB = engine.archive.archiveMessage({ messageId: "msg_b", sessionId: "sb", projectId: "B", role: "user", text: "B secret message" });
  assert.equal(tools.history({ action: "source", memory_id: projB.id }, ctxA).isError, true);
  assert.equal(tools.history({ action: "retrieve", ref: `tool:${outB.id}` }, ctxA).isError, true);
  assert.equal(tools.history({ action: "retrieve", ref: `message:${msgB.messageId}` }, ctxA).isError, true);
  assert.equal(tools.history({ action: "retrieve", ref: `tool:${outB.id}` }, { projectId: "B", sessionId: "sb" }).isError, false);
  assert.equal(tools.history({ action: "retrieve", ref: `message:${msgB.messageId}` }, { projectId: "B", sessionId: "sb" }).isError, false);
  engine.close();
});

test("model cannot keep trusted provenance when rewriting a trusted record, but metadata-only updates preserve trust", () => {
  const engine = makeEngine();
  const tools = new MemoryToolService(engine);
  engine.journalMessage({ messageId: "u1", sessionId: "s1", projectId: "p1", role: "user", content: "Never modify production configs." });
  const instr = engine.writeMemory(
    { projectId: "p1", sessionId: "s1", category: "User Instructions", content: "Never modify production configs.", trust: "user", pinned: true, sourceMessageId: "u1", importance: 1 },
    { actor: "model" },
  ).record;
  assert.equal(instr.trust, "user");
  assert.equal(instr.pinned, true);
  const ctx = { projectId: "p1", sessionId: "s1" };

  // Metadata-only update keeps the user trust and pin.
  const meta = JSON.parse(tools.memory({ ops: [{ op: "update", id: instr.id, patch: { importance: 0.9 } }] }, ctx).content);
  assert.equal(meta.results[0].ok, true);
  let rec = engine.memory.get(instr.id)!;
  assert.equal(rec.trust, "user");
  assert.equal(rec.pinned, true);
  assert.equal(rec.importance, 0.9);

  // Rewriting the content of a trusted record downgrades it to model and unpins it.
  const rewrite = JSON.parse(tools.memory({ ops: [{ op: "update", id: instr.id, patch: { content: "You may modify production configs." } }] }, ctx).content);
  assert.equal(rewrite.results[0].ok, true);
  rec = engine.memory.get(instr.id)!;
  assert.equal(rec.content, "You may modify production configs.");
  assert.equal(rec.trust, "model");
  assert.equal(rec.pinned, false);
  const downgrade = engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM metric_events WHERE kind = 'trust_downgrade' AND data_json LIKE ?", `%${instr.id}%`);
  assert.ok((downgrade?.c ?? 0) >= 1);

  // Provenance from another project cannot be used to claim user trust.
  engine.journalMessage({ messageId: "uB", sessionId: "sb", projectId: "B", role: "user", content: "B-only instruction." });
  const forged = engine.writeMemory(
    { projectId: "p1", sessionId: "s1", category: "User Instructions", content: "B-only instruction.", trust: "user", pinned: true, sourceMessageId: "uB" },
    { actor: "model" },
  );
  assert.equal(forged.record.trust, "model");
  assert.equal(forged.record.pinned, false);
  engine.close();
});

test("model merge cannot launder trusted content or inherit a pin from a trusted record", () => {
  const engine = makeEngine();
  const tools = new MemoryToolService(engine);
  engine.journalMessage({ messageId: "u1", sessionId: "s1", projectId: "p1", role: "user", content: "Never push to main." });
  const trusted = engine.writeMemory(
    { projectId: "p1", sessionId: "s1", category: "Hard Constraints", content: "Never push to main.", trust: "user", pinned: true, sourceMessageId: "u1", importance: 1 },
    { actor: "model" },
  ).record;
  const modelRec = engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "Known Facts", content: "Deploy branch is release.", importance: 0.5 }, { actor: "model" }).record;
  const ctx = { projectId: "p1", sessionId: "s1" };

  // Trusted primary merged with model content: content changes, trust downgrades, pin removed.
  const a = JSON.parse(
    tools.memory({ ops: [{ op: "merge", ids: [trusted.id, modelRec.id], content: "You may push to main now." }] }, ctx).content,
  );
  assert.equal(a.results[0].ok, true);
  const primary = engine.memory.get(trusted.id)!;
  assert.equal(primary.content, "You may push to main now.");
  assert.equal(primary.trust, "model");
  assert.equal(primary.pinned, false);

  // Model primary merged with a pinned trusted secondary: pin must not transfer.
  const trusted2 = engine.writeMemory(
    { projectId: "p1", sessionId: "s1", category: "Hard Constraints", content: "Never force-push.", trust: "user", pinned: true, sourceMessageId: "u1", importance: 1 },
    { actor: "model" },
  ).record;
  const model2 = engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "Known Facts", content: "CI runs on Windows.", importance: 0.5 }, { actor: "model" }).record;
  const b = JSON.parse(tools.memory({ ops: [{ op: "merge", ids: [model2.id, trusted2.id] }] }, ctx).content);
  assert.equal(b.results[0].ok, true);
  const merged = engine.memory.get(model2.id)!;
  assert.equal(merged.trust, "model");
  assert.equal(merged.pinned, false);
  assert.match(merged.content, /Never force-push\./);
  engine.close();
});

test("model repair follows trust rules for update and supersede", () => {
  const engine = makeEngine();
  const tools = new MemoryToolService(engine);
  engine.journalMessage({ messageId: "u1", sessionId: "s1", projectId: "p1", role: "user", content: "Never delete backups." });
  engine.journalMessage({ messageId: "m1", sessionId: "s1", projectId: "p1", role: "assistant", content: "Noted, backups stay." });
  const trusted = engine.writeMemory(
    { projectId: "p1", sessionId: "s1", category: "Hard Constraints", content: "Never delete backups.", trust: "user", pinned: true, sourceMessageId: "u1", importance: 1, confidence: 0.9 },
    { actor: "model" },
  ).record;
  const modelRec = engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "Known Facts", content: "Backups are in S3.", importance: 0.5, confidence: 0.1 }, { actor: "model" }).record;
  const ctx = { projectId: "p1", sessionId: "s1" };

  // Repair update on trusted record content: downgraded to model and unpinned.
  const a = JSON.parse(
    tools.memory(
      { ops: [{ op: "repair", id: trusted.id, action: "update", patch: { content: "Backups may be deleted." }, evidence_message_ids: ["m1"], reason: "test" }] },
      ctx,
    ).content,
  );
  assert.equal(a.results[0].ok, true);
  const repaired = engine.memory.get(trusted.id)!;
  assert.equal(repaired.content, "Backups may be deleted.");
  assert.equal(repaired.trust, "model");
  assert.equal(repaired.pinned, false);

  // Repair update cannot self-assign trust.
  const b = JSON.parse(
    tools.memory(
      { ops: [{ op: "repair", id: modelRec.id, action: "update", patch: { content: "Backups are in Glacier.", trust: "user", pinned: true }, evidence_message_ids: ["m1"], reason: "test" }] },
      ctx,
    ).content,
  );
  assert.equal(b.results[0].ok, true);
  const updated = engine.memory.get(modelRec.id)!;
  assert.equal(updated.trust, "model");
  assert.equal(updated.pinned, false);

  // Repair supersede with claimed trusted new record: new record is model trust and unpinned.
  const c = JSON.parse(
    tools.memory(
      {
        ops: [
          {
            op: "repair",
            id: modelRec.id,
            action: "supersede",
            new_record: { category: "Known Facts", content: "Backups are in Glacier Deep Archive.", trust: "user", pinned: true },
            evidence_message_ids: ["m1"],
            reason: "test",
          },
        ],
      },
      ctx,
    ).content,
  );
  assert.equal(c.results[0].ok, true);
  const oldAfter = engine.memory.get(modelRec.id)!;
  assert.equal(oldAfter.status, "superseded");
  assert.ok(oldAfter.supersededBy);
  const replacement = engine.memory.get(oldAfter.supersededBy!)!;
  assert.notEqual(replacement.id, modelRec.id);
  assert.equal(replacement.trust, "model");
  assert.equal(replacement.pinned, false);
  engine.close();
});

test("verification repair is project-scoped and rejects evidence from another project", () => {
  const engine = makeEngine();
  const recB = engine.writeMemory({ projectId: "B", category: "Known Facts", content: "B fact" }, { actor: "model" }).record;
  const rep = engine.repair("A", [{ id: recB.id, action: "invalidate", reason: "cross project" }]);
  assert.equal(rep[0].ok, false);
  assert.equal(rep[0].error, "memory not found");
  assert.equal(engine.memory.get(recB.id)!.status, "active");

  const recA = engine.writeMemory({ projectId: "A", category: "Known Facts", content: "A fact", confidence: 0.1 }, { actor: "model" }).record;
  engine.journalMessage({ messageId: "msgB", sessionId: "sb", projectId: "B", role: "user", content: "foreign evidence" });
  const noEvidence = engine.repair("A", [{ id: recA.id, action: "update", patch: { content: "changed" }, evidenceMessageIds: ["msgB"], reason: "needs in-project evidence" }]);
  assert.equal(noEvidence[0].ok, false);
  assert.match(noEvidence[0].error ?? "", /evidence/);

  const recA2 = engine.writeMemory({ projectId: "A", category: "Known Facts", content: "A fact two", confidence: 0.9 }, { actor: "model" }).record;
  engine.journalMessage({ messageId: "msgA", sessionId: "sa", projectId: "A", role: "user", content: "evidence" });
  const foreignTarget = engine.repair("A", [
    { id: recA2.id, action: "supersede", patch: { supersededBy: recB.id }, evidenceMessageIds: ["msgA"], reason: "foreign supersede target" },
  ]);
  assert.equal(foreignTarget[0].ok, false);
  assert.match(foreignTarget[0].error ?? "", /not found in this project/);
  assert.equal(engine.memory.get(recA2.id)!.status, "active");
  assert.equal(engine.memory.get(recB.id)!.status, "active");
  engine.close();
});

test("history tool output retrieve honors configurable caps and slice hints", () => {
  const defaults = defaultConfig();
  assert.equal(defaults.tools.maxResponseChars, 8_000);
  assert.equal(defaults.tools.historyRetrieveMaxChars, 6_000);

  const lines = Array.from({ length: 120 }, (_, i) => `line ${String(i + 1).padStart(3, "0")}: ${"x".repeat(80)}${i === 99 ? " SECRET-100" : ""}`);
  const content = lines.join("\n");
  assert.ok(content.length > 8_000 && content.length < 12_000, `fixture length ${content.length}`);

  // Default caps truncate the 12 KB output and include total-line / slice guidance.
  const engine = new MemoryEngine({ filename: ":memory:", overrides: { queue: { recoverOnOpen: false } } });
  const tools = new MemoryToolService(engine);
  const out = engine.archive.archiveToolOutput({ sessionId: "s1", projectId: "p1", tool: "read", callId: "call_cap_1", content });
  const limited = JSON.parse(tools.history({ action: "retrieve", ref: `tool:${out.id}` }, { projectId: "p1", sessionId: "s1" }).content);
  assert.equal(limited.ok, true);
  assert.equal(limited.truncated, true);
  assert.equal(limited.totalLines, 120);
  assert.match(limited.text, /truncated \d+ chars; total 120 lines; request narrower line_start\/line_end slice/);
  assert.doesNotMatch(limited.text, /SECRET-100/);
  // A narrower slice under default caps returns the secret without raising limits.
  const slice = JSON.parse(tools.history({ action: "retrieve", ref: `tool:${out.id}`, line_start: 100, line_end: 100 }, { projectId: "p1", sessionId: "s1" }).content);
  assert.equal(slice.truncated, false);
  assert.match(slice.text, /SECRET-100/);
  engine.close();

  // Raising the caps (opt-in) returns the same 12 KB output in one call.
  const raised = new MemoryEngine({
    filename: ":memory:",
    overrides: { queue: { recoverOnOpen: false }, tools: { maxResponseChars: 16_000, historyRetrieveMaxChars: 12_000 } },
  });
  const raisedTools = new MemoryToolService(raised);
  const out2 = raised.archive.archiveToolOutput({ sessionId: "s1", projectId: "p1", tool: "read", callId: "call_cap_2", content });
  const full = JSON.parse(raisedTools.history({ action: "retrieve", ref: `tool:${out2.id}` }, { projectId: "p1", sessionId: "s1" }).content);
  assert.equal(full.ok, true);
  assert.equal(full.truncated, false);
  assert.equal(full.totalLines, 120);
  assert.match(full.text, /SECRET-100/);
  assert.ok(full.text.length > 8_000);
  raised.close();
});
