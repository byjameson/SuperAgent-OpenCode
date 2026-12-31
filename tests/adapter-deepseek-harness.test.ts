import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryEngine } from "../src/core/index.ts";
import * as dshAdapter from "../src/adapters/deepseek-harness/index.ts";

function makeFakeDsh() {
  const tools = new Map<string, any>();
  const contexts: any[] = [];
  const listeners = new Map<string, Array<(...args: any[]) => void>>();
  const disposers: Array<() => void> = [];
  const ctx: any = {
    effect(fn: () => any) {
      const d = fn();
      if (typeof d === "function") disposers.push(d);
      return d;
    },
    inject(_names: string[], cb: (c: any) => void) {
      cb(ctx);
    },
    tools: {
      register(def: any) {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    systemPrompt: {
      context(entry: any) {
        contexts.push(entry);
        return () => {
          const i = contexts.indexOf(entry);
          if (i >= 0) contexts.splice(i, 1);
        };
      },
    },
    on(event: string, cb: (...args: any[]) => void) {
      const arr = listeners.get(event) ?? [];
      arr.push(cb);
      listeners.set(event, arr);
      return () => {
        const list = listeners.get(event) ?? [];
        const i = list.indexOf(cb);
        if (i >= 0) list.splice(i, 1);
      };
    },
    emit(event: string, ...args: any[]) {
      for (const cb of [...(listeners.get(event) ?? [])]) cb(...args);
    },
    dispose() {
      for (const d of [...disposers].reverse()) d();
    },
  };
  return { ctx, tools, contexts };
}

test("DeepSeek Harness Cordis plugin registers tools, injects project memory and journals events", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-dsh-adapter-"));
  const projectDir = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const fake = makeFakeDsh();
  try {
    dshAdapter.apply(fake.ctx, { dataDir, projectDir });
    assert.deepEqual([...fake.tools.keys()].sort(), ["history", "memory", "memory_search"]);
    assert.equal(fake.contexts.length, 1);
    assert.equal(fake.contexts[0].name, "adaptive-memory");
    assert.equal(fake.contexts[0].text({}), "");

    const exec = { agent: { session: { id: "s_dsh", header: { cwd: projectDir } } } };
    const mem = fake.tools.get("memory");
    const insert = await mem.execute(
      { ops: [{ op: "insert", record: { category: "Known Facts", content: "DeepSeek Harness uses Cordis plugins.", importance: 0.9 } }] },
      exec,
    );
    const insertPayload = JSON.parse(insert);
    assert.equal(insertPayload.ok, true);

    const blockText = fake.contexts[0].text({});
    assert.match(blockText, /<adaptive-memory>/);
    assert.match(blockText, /DeepSeek Harness uses Cordis plugins\./);

    const search = JSON.parse(await fake.tools.get("memory_search").execute({ query: "Cordis" }, exec));
    assert.equal(search.ok, true);
    assert.ok(search.results.some((r: any) => r.content.includes("DeepSeek Harness uses Cordis plugins.")));

    const session = { id: "s_dsh", header: { cwd: projectDir } };
    fake.ctx.emit("session/event", session, {
      type: "user/message",
      seq: 1,
      time: Date.now(),
      data: { id: "msg_dsh_1", role: "user", content: [{ type: "text", text: "Remember the DSH task." }], source: { kind: "user" } },
    });
    // Duplicate delivery is idempotent.
    fake.ctx.emit("session/event", session, {
      type: "user/message",
      seq: 1,
      time: Date.now(),
      data: { id: "msg_dsh_1", role: "user", content: [{ type: "text", text: "Remember the DSH task." }], source: { kind: "user" } },
    });
    // DSH 0.4 injects plugin-owned context as user-role messages with a
    // non-"user" source kind; those are not user prompts and must be skipped.
    fake.ctx.emit("session/event", session, {
      type: "user/message",
      seq: 10,
      time: Date.now(),
      data: {
        id: "msg_dsh_ctx_1",
        role: "user",
        content: [{ type: "text", text: "<system-reminder>\nThe following information describes your current session:\n</system-reminder>" }],
        source: { kind: "runtime-context", form: "snapshot", sections: [] },
      },
    });
    fake.ctx.emit("session/event", session, {
      type: "user/message",
      seq: 11,
      time: Date.now(),
      data: {
        id: "msg_dsh_ctx_2",
        role: "user",
        content: [{ type: "text", text: "<system-reminder>\nInstructions from: AGENTS.md\n</system-reminder>" }],
        source: { kind: "agent-instructions", form: "instructions" },
      },
    });
    // Legacy DSH events without a source field are filtered by their frame.
    fake.ctx.emit("session/event", session, {
      type: "user/message",
      seq: 12,
      time: Date.now(),
      data: {
        id: "msg_dsh_ctx_3",
        role: "user",
        content: [{ type: "text", text: "<system-reminder>\nA skill is a reusable set of instructions.\n</system-reminder>" }],
      },
    });
    // A real user message that merely mentions the tag is still journaled.
    fake.ctx.emit("session/event", session, {
      type: "user/message",
      seq: 13,
      time: Date.now(),
      data: {
        id: "msg_dsh_1b",
        role: "user",
        content: [{ type: "text", text: "Why does <system-reminder> show up in my logs?" }],
        source: { kind: "user" },
      },
    });
    fake.ctx.emit("session/event", session, {
      type: "tool/result",
      seq: 2,
      time: Date.now(),
      data: {
        message: {
          id: "tr_dsh_1",
          role: "user",
          source: { kind: "tool", callId: "call_dsh_1" },
          content: [{ type: "text", text: "DSH_TOOL_OUTPUT_789" }],
        },
      },
    });
    const searchHistory = JSON.parse(await fake.tools.get("history").execute({ action: "search", query: "DSH_TOOL_OUTPUT_789" }, exec));
    assert.equal(searchHistory.ok, true);
    assert.ok(searchHistory.results.length >= 1);

    fake.ctx.emit("session/event", session, { type: "turn/end", seq: 3, time: Date.now(), data: { turn: 1, reason: "completed" } });
    fake.ctx.dispose();

    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      const journal = engine.journal.listMessages("s_dsh");
      assert.equal(journal.length, 2);
      assert.equal(journal[0].content, "Remember the DSH task.");
      assert.equal(journal[0].state, "processed");
      assert.equal(journal[1].content, "Why does <system-reminder> show up in my logs?");
      assert.equal(journal[1].state, "processed");
      assert.equal(engine.checkpoints.list("s_dsh").length, 2);
      const toolRow = engine.db.get<{ id: string; tool: string }>("SELECT id, tool FROM tool_outputs WHERE session_id = 's_dsh' AND call_id = 'call_dsh_1'");
      assert.ok(toolRow);
      const errors = engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM metric_events WHERE kind = 'adapter_error'");
      assert.equal(errors?.c, 0);
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
