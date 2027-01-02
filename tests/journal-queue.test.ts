import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryEngine } from "../src/core/engine.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "ame-journal-"));
}

function makeEngine(filename = ":memory:"): MemoryEngine {
  return new MemoryEngine({ filename, overrides: { queue: { recoverOnOpen: false }, metrics: { enabled: true } } });
}

test("journal is idempotent by message id and preserves original content and order", () => {
  const engine = makeEngine();
  const a = engine.journalMessage({ messageId: "msg_1", sessionId: "s1", projectId: "p1", content: "first message" });
  const b = engine.journalMessage({ messageId: "msg_2", sessionId: "s1", projectId: "p1", content: "second message", delivery: "queue" });
  const dup = engine.journalMessage({ messageId: "msg_1", sessionId: "s1", projectId: "p1", content: "tampered duplicate" });
  assert.equal(a.duplicate, false);
  assert.equal(a.message.seq, 1);
  assert.equal(b.message.seq, 2);
  assert.equal(b.message.state, "queued");
  assert.equal(dup.duplicate, true);
  assert.equal(dup.message.content, "first message");
  const all = engine.journal.listMessages("s1");
  assert.deepEqual(all.map((m) => m.messageId), ["msg_1", "msg_2"]);
  assert.equal(all[0].content, "first message");
  assert.equal(engine.stats({ sessionId: "s1" }).events.duplicate_message, 1);
  engine.close();
});

test("message queue state machine tracks delivery without deleting uncertain messages", () => {
  const engine = makeEngine();
  engine.journalMessage({ messageId: "m1", sessionId: "s1", projectId: "p1", content: "one" });
  engine.journalMessage({ messageId: "m2", sessionId: "s1", projectId: "p1", content: "two" });
  engine.journalMessage({ messageId: "m3", sessionId: "s1", projectId: "p1", content: "three", delivery: "queue" });

  assert.equal(engine.markInFlight(["m1", "m2"], "req_1"), 2);
  assert.equal(engine.journal.getMessage("m1")!.state, "in_flight");
  assert.equal(engine.journal.getMessage("m1")!.requestRef, "req_1");
  assert.deepEqual(engine.journal.pending("s1").map((m) => m.messageId), ["m3"]);

  // provider did not acknowledge -> delivery unknown, message retained
  engine.journal.failInFlightForSession("s1", "HTTP 500");
  assert.equal(engine.journal.getMessage("m1")!.state, "delivery_unknown");
  assert.equal(engine.journal.getMessage("m2")!.state, "delivery_unknown");
  assert.equal(engine.journal.listMessages("s1").length, 3);
  assert.deepEqual(engine.journal.pending("s1").map((m) => m.messageId), ["m3"]);
  assert.deepEqual(engine.journal.pending("s1", { includeUncertain: true }).map((m) => m.messageId), ["m1", "m2", "m3"]);

  // explicit retry
  assert.equal(engine.journal.requeue(["m1"]), 1);
  assert.equal(engine.journal.getMessage("m1")!.state, "queued");
  assert.equal(engine.journal.getMessage("m1")!.retryCount, 1);
  // queue order follows original sequence
  assert.deepEqual(engine.journal.pending("s1").map((m) => m.messageId), ["m1", "m3"]);

  // a second request gets accepted and processed
  engine.markInFlight(["m1", "m3"], "req_2");
  assert.equal(engine.markProviderAccepted(["m1", "m3"]), 2);
  assert.equal(engine.journal.getMessage("m1")!.state, "provider_accepted");
  assert.equal(engine.markProcessed(["m1", "m3"]), 2);
  assert.equal(engine.journal.getMessage("m1")!.state, "processed");
  assert.equal(engine.journal.pending("s1").length, 0);

  // terminal states cannot be cancelled; unknown ids are ignored
  assert.equal(engine.cancelMessage("m1"), false);
  assert.equal(engine.cancelMessage("nope"), false);
  engine.close();
});

test("cancelling one message does not affect others", () => {
  const engine = makeEngine();
  engine.journalMessage({ messageId: "a", sessionId: "s1", projectId: "p1", content: "a" });
  engine.journalMessage({ messageId: "b", sessionId: "s1", projectId: "p1", content: "b", delivery: "queue" });
  engine.journalMessage({ messageId: "c", sessionId: "s1", projectId: "p1", content: "c" });
  assert.equal(engine.cancelMessage("b"), true);
  assert.equal(engine.journal.getMessage("b")!.state, "cancelled");
  assert.deepEqual(engine.journal.pending("s1").map((m) => m.messageId), ["a", "c"]);
  assert.equal(engine.cancelMessage("b"), false);
  engine.close();
});

test("in-flight messages are marked delivery_unknown after timeout/restart, never lost", () => {
  const engine = makeEngine();
  engine.journalMessage({ messageId: "x1", sessionId: "s1", projectId: "p1", content: "important" });
  engine.markInFlight(["x1"], "req_x");
  const recovered = engine.journal.recoverStaleInFlight(1_000, Date.now() + 60_000);
  assert.equal(recovered, 1);
  const m = engine.journal.getMessage("x1")!;
  assert.equal(m.state, "delivery_unknown");
  assert.match(m.error ?? "", /delivery unknown/);
  assert.equal(engine.journal.listMessages("s1").length, 1);
  engine.close();
});

test("messages and sequence numbers survive restart and concurrent submissions stay ordered", async () => {
  const dir = tempDir();
  const filename = join(dir, "memory.db");
  const engine1 = makeEngine(filename);
  // Simulate concurrent admissions for distinct messages.
  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      Promise.resolve().then(() =>
        engine1.journalMessage({ messageId: `c${i}`, sessionId: "s1", projectId: "p1", content: `concurrent ${i}` }),
      ),
    ),
  );
  const seqs = engine1.journal.listMessages("s1").map((m) => m.seq);
  assert.deepEqual(seqs, Array.from({ length: 20 }, (_, i) => i + 1));
  engine1.journalMessage({ messageId: "after", sessionId: "s1", projectId: "p1", content: "after restart" });
  engine1.close();

  const engine2 = makeEngine(filename);
  assert.equal(engine2.journal.listMessages("s1").length, 21);
  const next = engine2.journalMessage({ messageId: "next", sessionId: "s1", projectId: "p1", content: "next" });
  assert.equal(next.message.seq, 22);
  assert.equal(next.message.content, "next");
  engine2.close();
  rmSync(dir, { recursive: true, force: true });
});

test("pendingForInjection only returns steer messages missing from the outgoing request (queue waits for host inbox)", () => {
  const engine = makeEngine();
  engine.journalMessage({ messageId: "p1", sessionId: "s", projectId: "proj", content: "first pending" });
  engine.journalMessage({ messageId: "p2", sessionId: "s", projectId: "proj", content: "queued pending", delivery: "queue" });
  engine.journalMessage({ messageId: "p3", sessionId: "s", projectId: "proj", content: "already in request" });
  engine.journalMessage({ messageId: "p4", sessionId: "s", projectId: "proj", content: "second steer", delivery: "steer" });
  const res = engine.pendingForInjection("s", ["p3"]);
  assert.deepEqual(res.pending.map((p) => p.messageId), ["p1", "p4"]);
  assert.equal(res.pending[0].content, "first pending");
  assert.equal(res.pending.some((p) => p.messageId === "p2"), false);
  engine.close();
});
