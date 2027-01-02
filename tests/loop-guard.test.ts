import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryEngine } from "../src/core/index.ts";
import {
  LoopGuardStore,
  findRepeatedSignature,
  stableLoopSignature,
  stableStringify,
} from "../src/core/loop-guard.ts";

test("loop guard signatures are deterministic across object key order", () => {
  assert.equal(
    stableLoopSignature("Read", { path: "a.txt", offset: 1 }),
    stableLoopSignature("read", { offset: 1, path: "a.txt" }),
  );
  assert.notEqual(
    stableLoopSignature("read", { path: "a.txt" }),
    stableLoopSignature("read", { path: "b.txt" }),
  );
  assert.equal(stableStringify({ b: 1, a: [2, { d: 4, c: 3 }] }), '{"a":[2,{"c":3,"d":4}],"b":1}');
  assert.equal(findRepeatedSignature(["a", "b", "b", "b"], 3, 10)?.count, 3);
  assert.equal(findRepeatedSignature(["a", "a", "b", "b"], 3, 10), null);
});

test("loop guard store persists repeated identical tool calls across instances and clears on request", () => {
  const root = mkdtempSync(join(tmpdir(), "am-loop-guard-"));
  const engine = new MemoryEngine({ dataDir: join(root, "data"), overrides: { queue: { recoverOnOpen: false } } });
  try {
    const settings = engine.cfg.loopGuard;
    assert.equal(settings.enabled, true);
    assert.equal(settings.repeatedToolCalls, 3);
    const first = new LoopGuardStore(engine.db, settings);
    assert.equal(first.recordToolCall("s_loop", "read", { path: "a.txt" }), null);
    assert.equal(first.recordToolCall("s_loop", "read", { path: "a.txt" }), null);
    const warning = first.recordToolCall("s_loop", "read", { path: "a.txt" });
    assert.ok(warning);
    assert.equal(warning!.kind, "tool");
    assert.equal(warning!.count, 3);
    assert.match(warning!.text, /SuperAgent loop guard/);
    assert.match(warning!.text, /"read"/);
    // A fresh adapter process (Codex/Claude hooks are separate CLI invocations) sees the persisted count.
    const second = new LoopGuardStore(engine.db, settings);
    const persisted = second.recordToolCall("s_loop", "read", { path: "a.txt" });
    assert.equal(persisted?.count, 4);
    // A different tool input does not match the old signature.
    assert.equal(second.recordToolCall("s_loop", "read", { path: "b.txt" }), null);
    // Sessions are isolated.
    assert.equal(second.recordToolCall("other_session", "read", { path: "a.txt" }), null);
    second.clear("s_loop");
    assert.equal(second.recordToolCall("s_loop", "read", { path: "a.txt" }), null);
  } finally {
    engine.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
