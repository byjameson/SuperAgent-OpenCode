import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryEngine } from "../src/core/engine.ts";
import { buildCompactionSummary } from "../src/adapters/opencode/index.ts";

function makeEngine(overrides: Record<string, unknown> = {}): MemoryEngine {
  return new MemoryEngine({
    filename: ":memory:",
    overrides: {
      queue: { recoverOnOpen: false },
      memoryInjection: { enabled: true, maxTokens: 2_000, maxRecords: 40, minImportance: 0.1, includeCategories: [], autoRetrieveLimit: 8 },
      ...overrides,
    },
  });
}

test("focused task selection sends the current task chain, not the whole task list", () => {
  const engine = makeEngine();
  const projectId = "p1";
  const sessionId = "s1";
  const goal = engine.writeMemory({ projectId, sessionId, category: "Goals", content: "Ship focused task memory v3", importance: 0.5 }, { actor: "model" }).record;
  const pinned = engine.writeMemory(
    { projectId, sessionId, category: "Hard Constraints", content: "Never touch production configs.", trust: "user", pinned: true, importance: 1 },
    { actor: "user" },
  ).record;
  const current = engine.writeMemory(
    {
      projectId,
      sessionId,
      category: "In Progress",
      content: "Implement focused task selection in retrieval.ts",
      taskId: "task-focus",
      fileRefs: ["src/core/retrieval.ts"],
      importance: 0.7,
    },
    { actor: "model" },
  ).record;
  engine.writeMemory(
    {
      projectId,
      sessionId,
      category: "Technical Decisions",
      content: "Expand explicit relatedIds one hop",
      relatedIds: [current.id],
      importance: 0.4,
    },
    { actor: "model" },
  );
  engine.writeMemory(
    {
      projectId,
      sessionId,
      category: "Blockers",
      content: "Benchmark must show lower token usage",
      taskId: "task-focus",
      importance: 0.3,
    },
    { actor: "model" },
  );
  engine.writeMemory(
    {
      projectId,
      sessionId,
      category: "File References",
      content: "Selection logic lives in retrieval.ts",
      fileRefs: ["src/core/retrieval.ts"],
      importance: 0.2,
    },
    { actor: "model" },
  );
  engine.writeMemory(
    {
      projectId,
      sessionId,
      category: "Known Facts",
      content: "Auto retrieval stays deterministic",
      relatedIds: [current.id],
      importance: 0.2,
    },
    { actor: "model" },
  );
  engine.writeMemory(
    { projectId, sessionId, category: "User Instructions", content: "Always reply in Turkish.", trust: "user", importance: 0.1 },
    { actor: "user" },
  );
  engine.writeMemory(
    { projectId, sessionId, category: "Hard Constraints", content: "Model-authored guardrail noise", trust: "model", importance: 0.9 },
    { actor: "model" },
  );
  for (let i = 0; i < 25; i++) {
    engine.writeMemory(
      { projectId, sessionId, category: "TODO", content: `Unrelated task ${i}: refactor module ${i}`, taskId: `task-${i}`, importance: 0.95 },
      { actor: "model" },
    );
  }
  for (let i = 0; i < 15; i++) {
    engine.writeMemory(
      { projectId, sessionId, category: "Subgoals", content: `Unlinked subgoal ${i} for another initiative`, taskId: `other-${i}`, importance: 0.8 },
      { actor: "model" },
    );
  }
  engine.writeMemory(
    { projectId, sessionId, category: "Known Facts", content: "Unrelated deployment noise about Kubernetes clusters", importance: 0.99 },
    { actor: "model" },
  );

  const opts = {
    projectId,
    sessionId,
    maxTokens: 2_000,
    maxRecords: 40,
    queryText: "implement focused task selection in retrieval.ts",
    files: ["src/core/retrieval.ts"],
  };
  const focused = engine.retrieval.buildMemoryBlock(opts);
  for (const needle of [
    "Ship focused task memory v3",
    "Never touch production configs.",
    "Implement focused task selection in retrieval.ts",
    "Expand explicit relatedIds one hop",
    "Benchmark must show lower token usage",
    "Selection logic lives in retrieval.ts",
    "Auto retrieval stays deterministic",
    "Always reply in Turkish.",
  ]) {
    assert.match(focused.text, new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"), `missing focused record: ${needle}`);
  }
  assert.doesNotMatch(focused.text, /Unrelated task \d+/);
  assert.doesNotMatch(focused.text, /Unlinked subgoal/);
  assert.doesNotMatch(focused.text, /Unrelated deployment noise/);
  assert.doesNotMatch(focused.text, /Model-authored guardrail noise/);
  assert.ok(focused.recordIds.includes(goal.id));
  assert.ok(focused.recordIds.includes(pinned.id));
  assert.ok(focused.recordIds.length <= 9, `focused block should stay small, got ${focused.recordIds.length} records`);

  // Deterministic and cache-stable while memory does not change.
  const again = engine.retrieval.buildMemoryBlock(opts);
  assert.equal(again.text, focused.text);
  assert.equal(again.versionHash, focused.versionHash);

  // Legacy "all" mode still includes unrelated tasks and the high-importance fact.
  const all = engine.retrieval.buildMemoryBlock({ ...opts, taskSelection: "all" });
  assert.ok(all.recordIds.length > focused.recordIds.length);
  assert.ok(all.tokens > focused.tokens, `focused tokens (${focused.tokens}) should be lower than all (${all.tokens})`);
  assert.ok(focused.tokens < all.tokens * 0.6, `expected a large token reduction, focused=${focused.tokens} all=${all.tokens}`);
  assert.match(all.text, /Unrelated task 0/);
  assert.match(all.text, /Unrelated deployment noise|Unlinked subgoal|Model-authored guardrail noise/);
  engine.close();
});

test("focused selection picks the current task deterministically: explicit taskId, keyword match, importance fallback", () => {
  const engine = makeEngine();
  const projectId = "p1";
  const sessionId = "s1";
  const parser = engine.writeMemory(
    { projectId, sessionId, category: "TODO", content: "Fix parser unicode crash in parser.ts", taskId: "t-parser", importance: 0.4 },
    { actor: "model" },
  ).record;
  engine.writeMemory(
    { projectId, sessionId, category: "Bugs", content: "Unicode crash caused by a greedy regex", relatedIds: [parser.id], importance: 0.3 },
    { actor: "model" },
  );
  engine.writeMemory(
    { projectId, sessionId, category: "TODO", content: "Update billing webhook documentation", taskId: "t-billing", importance: 0.9 },
    { actor: "model" },
  );
  engine.writeMemory(
    { projectId, sessionId, category: "Technical Decisions", content: "Billing uses idempotency keys", taskId: "t-billing", importance: 0.5 },
    { actor: "model" },
  );
  engine.writeMemory(
    { projectId, sessionId, category: "Completed Tasks", content: "Legacy migration finished note", taskId: "t-done", importance: 0.95 },
    { actor: "model" },
  );

  // No In Progress marker: the pending task matching the query wins, and its linked bug comes along.
  const byKeyword = engine.retrieval.buildMemoryBlock({
    projectId,
    sessionId,
    maxTokens: 2_000,
    maxRecords: 20,
    queryText: "fix parser unicode crash",
  });
  assert.match(byKeyword.text, /Fix parser unicode crash in parser\.ts/);
  assert.match(byKeyword.text, /Unicode crash caused by a greedy regex/);
  assert.doesNotMatch(byKeyword.text, /Update billing webhook documentation/);
  assert.doesNotMatch(byKeyword.text, /Billing uses idempotency keys/);
  assert.doesNotMatch(byKeyword.text, /Legacy migration finished note/);

  // Explicit taskId overrides keyword/importance and includes the whole task group.
  const byTaskId = engine.retrieval.buildMemoryBlock({
    projectId,
    sessionId,
    maxTokens: 2_000,
    maxRecords: 20,
    taskId: "t-billing",
  });
  assert.match(byTaskId.text, /Update billing webhook documentation/);
  assert.match(byTaskId.text, /Billing uses idempotency keys/);
  assert.doesNotMatch(byTaskId.text, /Fix parser unicode crash/);

  // No query signals: best pending task by importance/trust, with its group.
  const noQuery = engine.retrieval.buildMemoryBlock({ projectId, sessionId, maxTokens: 2_000, maxRecords: 20 });
  assert.match(noQuery.text, /Update billing webhook documentation/);
  assert.match(noQuery.text, /Billing uses idempotency keys/);
  assert.doesNotMatch(noQuery.text, /Fix parser unicode crash/);

  // Query signals with zero overlap and no explicit task: do not inject an unrelated task.
  const noMatch = engine.retrieval.buildMemoryBlock({
    projectId,
    sessionId,
    maxTokens: 2_000,
    maxRecords: 20,
    queryText: "qwertyuiop zxcvbnm",
  });
  assert.doesNotMatch(noMatch.text, /Update billing webhook documentation/);
  assert.doesNotMatch(noMatch.text, /Fix parser unicode crash/);
  engine.close();
});

test("focused selection keeps keyword/file-relevant records and respects budget and categories", () => {
  const engine = makeEngine();
  const projectId = "p1";
  const sessionId = "s1";
  engine.writeMemory(
    { projectId, sessionId, category: "Known Facts", content: "Parser is located in src/parser.ts", fileRefs: ["src/parser.ts"], importance: 0.2 },
    { actor: "model" },
  );
  engine.writeMemory(
    { projectId, sessionId, category: "Bugs", content: "Emoji regex breaks unicode input", importance: 0.3 },
    { actor: "model" },
  );
  engine.writeMemory(
    { projectId, sessionId, category: "Known Facts", content: "Deployment uses Kubernetes clusters", importance: 0.99 },
    { actor: "model" },
  );

  const block = engine.retrieval.buildMemoryBlock({
    projectId,
    sessionId,
    maxTokens: 2_000,
    maxRecords: 20,
    focusedFallbackRecords: 0,
    queryText: "fix emoji unicode handling",
    files: ["src/parser.ts"],
  });
  assert.match(block.text, /Parser is located in src\/parser\.ts/);
  assert.match(block.text, /Emoji regex breaks unicode input/);
  assert.doesNotMatch(block.text, /Deployment uses Kubernetes/);

  // Category filter applies to focused selection too.
  const onlyBugs = engine.retrieval.buildMemoryBlock({
    projectId,
    sessionId,
    maxTokens: 2_000,
    maxRecords: 20,
    focusedFallbackRecords: 0,
    queryText: "fix emoji unicode handling",
    files: ["src/parser.ts"],
    includeCategories: ["Bugs"],
  });
  assert.match(onlyBugs.text, /Emoji regex breaks unicode/);
  assert.doesNotMatch(onlyBugs.text, /Parser is located/);

  // Small budget keeps the highest-priority focused records first.
  const tiny = engine.retrieval.buildMemoryBlock({
    projectId,
    sessionId,
    maxTokens: 60,
    maxRecords: 20,
    focusedFallbackRecords: 0,
    queryText: "fix emoji unicode handling",
  });
  assert.ok(tiny.tokens <= 120);
  engine.close();
});

test("focused keyword retrieval ignores common stop words and generic path tokens", () => {
  const engine = makeEngine();
  const projectId = "p1";
  const sessionId = "s1";
  engine.writeMemory(
    { projectId, sessionId, category: "In Progress", content: "Update user preferences endpoint to accept locale", taskId: "t-prefs", fileRefs: ["src/users/preferences.ts"], importance: 0.7 },
    { actor: "model" },
  );
  engine.writeMemory(
    { projectId, sessionId, category: "TODO", content: "Investigate worker pool memory leak in src/worker/pool.ts", taskId: "t-leak", importance: 0.6 },
    { actor: "model" },
  );
  engine.writeMemory(
    { projectId, sessionId, category: "Known Facts", content: "Deployment pipelines run on Kubernetes clusters in three regions", importance: 0.95 },
    { actor: "model" },
  );
  engine.writeMemory(
    { projectId, sessionId, category: "TODO", content: "Backlog item 0: polish module 0 and update its docs", taskId: "backlog-0", importance: 0.5 },
    { actor: "model" },
  );
  const block = engine.retrieval.buildMemoryBlock({
    projectId,
    sessionId,
    maxTokens: 2_000,
    maxRecords: 20,
    queryText: "Update user preferences endpoint to accept locale",
    files: ["src/users/preferences.ts"],
  });
  assert.match(block.text, /Update user preferences endpoint to accept locale/);
  assert.doesNotMatch(block.text, /worker pool memory leak/);
  assert.doesNotMatch(block.text, /Kubernetes clusters/);
  assert.doesNotMatch(block.text, /Backlog item 0/);
  engine.close();
});

test("focused fallback injects bounded unlinked facts only when no task is found", () => {
  const engine = makeEngine();
  const projectId = "p1";
  const sessionId = "s1";
  const task = engine.writeMemory(
    { projectId, sessionId, category: "TODO", content: "Backlog task with no query match", taskId: "t-backlog", importance: 0.8 },
    { actor: "model" },
  ).record;
  engine.writeMemory(
    { projectId, sessionId, category: "Technical Decisions", content: "Decision tied to the backlog task", relatedIds: [task.id], importance: 0.95 },
    { actor: "model" },
  );
  for (let i = 0; i < 7; i++) {
    engine.writeMemory(
      { projectId, sessionId, category: "Known Facts", content: `Standalone fact number ${i}`, importance: 0.9 - i * 0.05 },
      { actor: "model" },
    );
  }

  // Query signals with no task match -> bounded fallback of unlinked non-task facts (default 5).
  const fallback = engine.retrieval.buildMemoryBlock({
    projectId,
    sessionId,
    maxTokens: 2_000,
    maxRecords: 20,
    queryText: "unrelated zzz qqq",
  });
  assert.equal(fallback.recordIds.length, 5);
  assert.match(fallback.text, /Standalone fact number 0/);
  assert.match(fallback.text, /Standalone fact number 4/);
  assert.doesNotMatch(fallback.text, /Standalone fact number 5/);
  assert.doesNotMatch(fallback.text, /Backlog task/);
  assert.doesNotMatch(fallback.text, /Decision tied to the backlog task/);

  const off = engine.retrieval.buildMemoryBlock({
    projectId,
    sessionId,
    maxTokens: 2_000,
    maxRecords: 20,
    queryText: "unrelated zzz qqq",
    focusedFallbackRecords: 0,
  });
  assert.equal(off.recordIds.length, 0);
  assert.equal(off.text, "");

  // Once a task is current, the fallback is not used and only the task chain is injected.
  engine.memory.update(task.id, { category: "In Progress" }, { reason: "current" });
  const focused = engine.retrieval.buildMemoryBlock({
    projectId,
    sessionId,
    maxTokens: 2_000,
    maxRecords: 20,
    queryText: "unrelated zzz qqq",
  });
  assert.match(focused.text, /Backlog task with no query match/);
  assert.match(focused.text, /Decision tied to the backlog task/);
  assert.doesNotMatch(focused.text, /Standalone fact number/);
  engine.close();
});

test("compileContext uses configured taskSelection; compaction reconstruction keeps full durable memory", () => {
  const projectId = "p1";
  const sessionId = "s1";
  const engine = makeEngine();
  engine.writeMemory(
    { projectId, sessionId, category: "In Progress", content: "Work on auth token refresh", taskId: "t-auth", importance: 0.7 },
    { actor: "model" },
  );
  const linked = engine.writeMemory(
    { projectId, sessionId, category: "Technical Decisions", content: "Refresh tokens rotate on every use", taskId: "t-auth", importance: 0.4 },
    { actor: "model" },
  ).record;
  engine.writeMemory(
    { projectId, sessionId, category: "Known Facts", content: "Unrelated billing fact that all mode includes", importance: 0.99 },
    { actor: "model" },
  );
  void linked;

  const focusedOut = engine.compileContext({
    sessionId,
    projectId,
    system: [],
    taskText: "continue auth token refresh",
    messages: [{ id: "u1", role: "user", tokens: 10, text: "continue auth token refresh" }],
  });
  assert.match(focusedOut.plan.memoryBlockText, /Work on auth token refresh/);
  assert.match(focusedOut.plan.memoryBlockText, /Refresh tokens rotate on every use/);
  assert.doesNotMatch(focusedOut.plan.memoryBlockText, /Unrelated billing fact/);

  // Compaction reconstruction deliberately uses "all" so one-time summaries keep durable memory,
  // and includes recent archived tool outputs/messages so work already done is not repeated.
  engine.journalMessage({ messageId: "u1", sessionId, projectId, role: "user", content: "continue auth token refresh" });
  engine.archive.archiveToolOutput({ id: "out_comp_1", sessionId, projectId, tool: "read", callId: "call_comp_1", content: "line 1: token refresh\nline 100: COMPACTION-CODE-7319\n" });
  engine.archive.archiveMessage({ messageId: "m_tail", sessionId, projectId, role: "assistant", text: "I already read the token refresh file." });
  const summary = buildCompactionSummary(engine, projectId, sessionId, engine.cfg);
  assert.match(summary.summary, /Unrelated billing fact that all mode includes/);
  assert.match(summary.summary, /Refresh tokens rotate on every use/);
  assert.match(summary.summary, /Recent archived tool outputs/);
  assert.match(summary.summary, /tool:out_comp_1/);
  assert.match(summary.summary, /Recent archived conversation messages/);
  assert.match(summary.summary, /I already read the token refresh file/);
  engine.close();

  // Config "all" restores the full-list block for compileContext.
  const allEngine = makeEngine({ memoryInjection: { enabled: true, maxTokens: 2_000, maxRecords: 40, minImportance: 0.1, includeCategories: [], autoRetrieveLimit: 8, taskSelection: "all" } });
  allEngine.writeMemory(
    { projectId, sessionId, category: "In Progress", content: "Work on auth token refresh", taskId: "t-auth", importance: 0.7 },
    { actor: "model" },
  );
  allEngine.writeMemory(
    { projectId, sessionId, category: "Known Facts", content: "Unrelated billing fact that all mode includes", importance: 0.99 },
    { actor: "model" },
  );
  const allOut = allEngine.compileContext({
    sessionId,
    projectId,
    system: [],
    taskText: "continue auth token refresh",
    messages: [{ id: "u1", role: "user", tokens: 10, text: "continue auth token refresh" }],
  });
  assert.match(allOut.plan.memoryBlockText, /Unrelated billing fact/);
  allEngine.close();
});

test("search ranks stronger bm25 matches above weak recent matches", () => {
  const engine = makeEngine();
  const projectId = "p1";
  const sessionId = "s1";
  const target = engine.writeMemory(
    { projectId, sessionId, category: "TODO", content: "Backlog t-08: reconcile billing ledger with invoice export", taskId: "t-08", importance: 0.8 },
    { actor: "model" },
  ).record;
  for (let i = 0; i < 12; i++) {
    engine.writeMemory(
      { projectId, sessionId, category: "TODO", content: `Backlog t-${String(i).padStart(2, "0")}: tighten module request validation and tests`, taskId: `t-${i}`, importance: 0.5 },
      { actor: "model" },
    );
  }
  const hits = engine.retrieval.search("billing ledger backlog", { projectId, sessionId }, { limit: 5 });
  assert.equal(hits[0]?.record.id, target.id);
  engine.close();
});

test("focused auto-retrieval expands linked records of a keyword-matched backlog item", () => {
  const engine = makeEngine();
  const projectId = "p1";
  const sessionId = "s1";
  engine.writeMemory(
    { projectId, sessionId, category: "In Progress", content: "Continue request pipeline hardening", taskId: "t-00", importance: 0.9 },
    { actor: "model" },
  );
  const backlog = engine.writeMemory(
    { projectId, sessionId, category: "TODO", content: "Backlog t-08: reconcile billing ledger with invoice export", taskId: "t-08", importance: 0.8 },
    { actor: "model" },
  ).record;
  const decision = engine.writeMemory(
    { projectId, sessionId, category: "Technical Decisions", content: "Invoice export cap for batch t-08: 0.01 USD at 02:00 UTC.", importance: 0.9 },
    { actor: "model" },
  ).record;
  engine.memory.update(backlog.id, { relatedIds: [decision.id] }, { reason: "seed link" });
  engine.memory.update(decision.id, { relatedIds: [backlog.id] }, { reason: "seed link" });
  // A keyword-matched blocker shares a taskId with an unrelated chain; same-taskId
  // expansion must not drag that chain into the focused block.
  engine.writeMemory(
    { projectId, sessionId, category: "TODO", content: "Module u-99 request validation", taskId: "u-99", importance: 0.9 },
    { actor: "model" },
  );
  engine.writeMemory(
    { projectId, sessionId, category: "Blockers", content: "Billing fixture server needs a reset", taskId: "u-99", importance: 0.9 },
    { actor: "model" },
  );
  for (let i = 1; i <= 12; i++) {
    if (i === 8) continue;
    engine.writeMemory(
      { projectId, sessionId, category: "TODO", content: `Backlog t-${String(i).padStart(2, "0")}: tighten module request validation and tests`, taskId: `t-${String(i).padStart(2, "0")}`, importance: 0.5 },
      { actor: "model" },
    );
  }
  const block = engine.retrieval.buildMemoryBlock({
    projectId,
    sessionId,
    maxTokens: 2_000,
    maxRecords: 40,
    minImportance: 0.1,
    queryText: "For the billing ledger backlog item, what does its linked record say? Reply with just the two values.",
  });
  assert.match(block.text, /reconcile billing ledger with invoice export/);
  assert.match(block.text, /0\.01 USD at 02:00 UTC/);
  assert.doesNotMatch(block.text, /Module u-99 request validation/);
  engine.close();
});
