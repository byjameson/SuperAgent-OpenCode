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
  return { ctx, tools, contexts, listeners };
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

test("DeepSeek Harness post-execute protects history outputs and adds loop-guard warnings for repeated tool calls", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-dsh-loop-"));
  const projectDir = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const fake = makeFakeDsh();
  try {
    dshAdapter.apply(fake.ctx, { dataDir, projectDir });
    const handlers = fake.listeners.get("tools/post-execute") ?? [];
    assert.ok(handlers.length >= 1, "tools/post-execute listener should be registered");
    const handler = handlers[0] as (exec: any, result: any, next: () => Promise<any>) => Promise<any>;
    const session = { id: "s_dsh_loop", header: { cwd: projectDir } };
    const makeExec = (name: string, callId: string, args: unknown) => ({
      agent: { session },
      callId,
      name,
      args,
    });
    const accept = (text: string) => async () => ({ kind: "accept", content: [{ type: "text", text }] });
    const big = "Y".repeat(25_000);

    // history retrieve/search outputs are derived archive reads and must not be re-compressed.
    const histRes = await handler(
      makeExec("history", "call_hist_big", { action: "retrieve", ref: "tool:out_x" }),
      { content: [{ type: "text", text: big }] },
      accept(big),
    );
    assert.equal(histRes.content[0].text, big);

    // A normal large read output is still compressed to an archive note.
    const readRes = await handler(
      makeExec("read", "call_read_big", { path: "big.txt" }),
      { content: [{ type: "text", text: big }] },
      accept(big),
    );
    assert.match(readRes.content[0].text, /\[SuperAgent archive note\]/);

    // Three identical small tool calls trigger the loop guard on the third call.
    const small = "same small output";
    const first = await handler(makeExec("read", "call_small_1", { path: "small.txt" }), { content: [{ type: "text", text: small }] }, accept(small));
    const second = await handler(makeExec("read", "call_small_2", { path: "small.txt" }), { content: [{ type: "text", text: small }] }, accept(small));
    const third = await handler(makeExec("read", "call_small_3", { path: "small.txt" }), { content: [{ type: "text", text: small }] }, accept(small));
    assert.doesNotMatch(JSON.stringify(first), /SuperAgent loop guard/);
    assert.doesNotMatch(JSON.stringify(second), /SuperAgent loop guard/);
    assert.match(JSON.stringify(third), /SuperAgent loop guard/);
    assert.match(JSON.stringify(third), /read/);

    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      const warnings = engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM metric_events WHERE kind = 'loop_guard_warning'");
      assert.equal(warnings?.c, 1);
      const errors = engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM metric_events WHERE kind = 'adapter_error'");
      assert.equal(errors?.c, 0);
      // history big output must not be in tool_outputs (never compressed/re-archived)
      const histArchived = engine.archive.findToolOutputByCallId("s_dsh_loop", "call_hist_big");
      assert.equal(histArchived, undefined);
    } finally {
      engine.close();
    }
  } finally {
    fake.ctx.dispose();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("DeepSeek Harness projectId override and session cwd stay consistent across tools, injection and events", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-dsh-pid-"));
  const projA = join(root, "proj-a");
  const projB = join(root, "proj-b");
  const dataDir = join(root, "data");
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const fake = makeFakeDsh();
  try {
    dshAdapter.apply(fake.ctx, { dataDir, projectDir: projA, projectId: "pid_override" });
    const exec = { agent: { session: { id: "s_dsh_pid", header: { cwd: projB } } } };
    const insert = JSON.parse(
      await fake.tools.get("memory").execute(
        { ops: [{ op: "insert", record: { category: "Known Facts", content: "Override project fact", importance: 0.9 } }] },
        exec,
      ),
    );
    assert.equal(insert.ok, true);
    const promptText = fake.contexts[0].text({ session: { header: { cwd: projB } } });
    assert.match(promptText, /Override project fact/);
    fake.ctx.emit(
      "session/event",
      { id: "s_dsh_pid", header: { cwd: projB } },
      { type: "user/message", seq: 1, time: Date.now(), data: { id: "msg_pid_1", role: "user", content: [{ type: "text", text: "hello" }], source: { kind: "user" } } },
    );
    fake.ctx.dispose();
    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      const record = engine.memory.list({ projectId: "pid_override" }, { limit: 10 }).find((r) => r.content === "Override project fact");
      assert.ok(record, "memory write must use the explicit projectId override");
      assert.equal(engine.journal.getMessage("msg_pid_1")?.projectId, "pid_override");
    } finally {
      engine.close();
    }
  } finally {
    fake.ctx.dispose();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("DeepSeek Harness skips re-archiving history session events and keeps loop-guard warnings when callId is missing", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-dsh-hist-"));
  const projectDir = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const fake = makeFakeDsh();
  try {
    dshAdapter.apply(fake.ctx, { dataDir, projectDir });
    const session = { id: "s_dsh_hist", header: { cwd: projectDir } };
    fake.ctx.emit("session/event", session, { type: "tool/call", seq: 1, time: Date.now(), data: { callId: "call_hist_evt", name: "history" } });
    fake.ctx.emit("session/event", session, {
      type: "tool/result",
      seq: 2,
      time: Date.now(),
      data: {
        message: {
          id: "tr_hist_evt",
          role: "tool",
          source: { kind: "tool", callId: "call_hist_evt" },
          content: [{ type: "text", text: "HISTORY_EVENT_OUTPUT ".repeat(200) }],
        },
      },
    });
    const handler = (fake.listeners.get("tools/post-execute") ?? [])[0] as (exec: any, result: any, next: () => Promise<any>) => Promise<any>;
    const big = "L".repeat(25_000);
    const accept = async () => ({ kind: "accept", content: [{ type: "text", text: big }] });
    const exec = () => ({ agent: { session }, name: "read", args: { path: "same.txt" } });
    const first = await handler(exec(), { content: [{ type: "text", text: big }] }, accept);
    const second = await handler(exec(), { content: [{ type: "text", text: big }] }, accept);
    const third = await handler(exec(), { content: [{ type: "text", text: big }] }, accept);
    assert.equal(first.content[0].text, big);
    assert.equal(second.content[0].text, big);
    assert.match(JSON.stringify(third), /SuperAgent loop guard/);
    fake.ctx.dispose();
    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      assert.equal(engine.archive.findToolOutputByCallId("s_dsh_hist", "call_hist_evt"), undefined);
    } finally {
      engine.close();
    }
  } finally {
    fake.ctx.dispose();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
