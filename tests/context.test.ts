import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MemoryEngine } from "../src/core/engine.ts";
import { compileContext, compressedToolResultText } from "../src/core/context.ts";
import { decideBudget } from "../src/core/budget.ts";
import { defaultConfig, resolveConfig } from "../src/core/config.ts";
import type { ContextMessageLike } from "../src/core/index.ts";

function makeEngine(overrides: Record<string, unknown> = {}): MemoryEngine {
  return new MemoryEngine({
    filename: ":memory:",
    overrides: {
      queue: { recoverOnOpen: false },
      budgets: { minTokens: 500, maxTokens: 3_000, defaultTokens: 3_000, reserveOutputTokens: 0, safetyMarginRatio: 0 },
      memoryInjection: { maxTokens: 300, maxRecords: 10, minImportance: 0.1, includeCategories: [] },
      context: { keepRecentMessages: 4, keepAllUserMessages: true, compressOldToolOutputs: true, toolOutputRecentWindow: 2, compressedToolPreviewChars: 120, dropOldAssistantAfterMessages: 4 },
      promptOptimizer: { mode: "audit", blockedSources: [], allowedSources: [], protectedPrefixes: ["core/"] },
      ...overrides,
    },
  });
}

function buildHistory(engine: MemoryEngine, count: number): ContextMessageLike[] {
  const messages: ContextMessageLike[] = [];
  for (let i = 0; i < count; i++) {
    const assistantId = `a${i}`;
    const toolId = `t${i}`;
    const big = `line ${i} `.repeat(80);
    engine.archive.archiveMessage({ messageId: assistantId, sessionId: "s1", projectId: "p1", role: "assistant", text: `I ran a command for step ${i}` });
    const out = engine.archive.archiveToolOutput({ sessionId: "s1", projectId: "p1", tool: "bash", callId: `call_${i}`, content: big });
    engine.archive.archiveMessage({ messageId: toolId, sessionId: "s1", projectId: "p1", role: "tool", text: big });
    messages.push({ id: assistantId, role: "assistant", tokens: 20, text: `I ran a command for step ${i}`, hasToolCalls: true, protocolGroup: `g${i}` });
    messages.push({ id: toolId, role: "tool", tokens: 160, text: big, isToolResult: true, archiveId: out.id, protocolGroup: `g${i}` });
  }
  messages.push({ id: "u_last", role: "user", tokens: 12, text: "Now fix the failing test." });
  return messages;
}

test("context compiler compresses archived old tool outputs and keeps user messages + protocol groups intact", () => {
  const engine = makeEngine();
  engine.journalMessage({ messageId: "u1", sessionId: "s1", projectId: "p1", content: "Never touch production configs." });
  engine.writeMemory(
    { projectId: "p1", sessionId: "s1", category: "User Instructions", content: "Never touch production configs.", trust: "user", pinned: true, sourceMessageId: "u1", importance: 1 },
    { actor: "model" },
  );
  engine.writeMemory(
    { projectId: "p1", sessionId: "s1", category: "Known Facts", content: "Tests run with `node --test`.", importance: 0.8 },
    { actor: "model" },
  );
  const messages = buildHistory(engine, 20);
  const system = [
    { text: "Core system instructions: follow protocol.", metadata: { experimental: { instructions: [{ key: "core/base", text: "Core system instructions: follow protocol." }] } } },
    { text: "You are a PyTorch expert who only writes machine learning kernels." },
  ];
  const before = messages.reduce((s, m) => s + m.tokens, 0);
  const out = engine.compileContext({
    sessionId: "s1",
    projectId: "p1",
    system,
    messages,
    pending: [{ messageId: "pending1", seq: 99, content: "Also update the README." }],
    taskText: "Now fix the failing test.",
  });
  assert.equal(out.plan.overBudget, false);
  assert.ok(out.plan.estimatedTokensAfter < out.plan.estimatedTokensBefore);
  assert.ok(out.plan.estimatedTokensBefore >= before);
  assert.ok(out.plan.compressMessageIds.includes("t0"));
  assert.ok(out.plan.compressMessageIds.includes("t10"));
  // newest tool result within keepRecentMessages is not compressed
  assert.ok(!out.plan.compressMessageIds.includes("t19"));
  // user message always kept even when old/unarchived
  assert.ok(out.plan.keepMessageIds.includes("u_last"));
  assert.ok(!out.plan.dropMessageIds.includes("u_last"));
  // protocol groups never split: every dropped assistant has its tool result dropped too
  for (let i = 0; i < 20; i++) {
    const aDropped = out.plan.dropMessageIds.includes(`a${i}`);
    const tDropped = out.plan.dropMessageIds.includes(`t${i}`);
    assert.equal(aDropped, tDropped, `group g${i} must be dropped together`);
  }
  // pending message is injected regardless
  assert.deepEqual(out.plan.injectedPending.map((p) => p.messageId), ["pending1"]);
  // memory block includes pinned instruction and id
  assert.match(out.plan.memoryBlockText, /Never touch production configs\./);
  assert.match(out.plan.memoryBlockText, /\[pinned\]/);
  assert.ok(out.plan.memoryBlockTokens > 0);
  // Preview sizing: the note keeps up to compressedToolPreviewChars from the original output.
  const noteCfg = defaultConfig();
  const longPreview = "A".repeat(300);
  noteCfg.context.compressedToolPreviewChars = 80;
  const note80 = compressedToolResultText(longPreview, "out_preview", 100, noteCfg);
  assert.match(note80, new RegExp("A{80}…"));
  assert.doesNotMatch(note80, /A{81}/);
  noteCfg.context.compressedToolPreviewChars = 400;
  const note400 = compressedToolResultText(longPreview, "out_preview", 100, noteCfg);
  assert.match(note400, /A{300}/);
  assert.doesNotMatch(note400, /A{300}…/);
  // audit mode did not modify system text
  assert.equal(out.optimizedSystem.length, system.length);
  assert.equal(out.promptOptimization.removedTokens, 0);
  engine.close();
});

test("old archived assistant/tool groups are dropped atomically only when over budget", () => {
  const engine = makeEngine({ budgets: { minTokens: 500, maxTokens: 900, defaultTokens: 900, reserveOutputTokens: 0, safetyMarginRatio: 0 } });
  const messages = buildHistory(engine, 20);
  const out = engine.compileContext({ sessionId: "s1", projectId: "p1", system: [], messages });
  assert.ok(out.plan.dropMessageIds.length > 0);
  assert.ok(out.plan.estimatedTokensAfter <= out.plan.budgetTokens);
  assert.ok(out.plan.keepMessageIds.includes("u_last"));
  for (let i = 0; i < 20; i++) {
    assert.equal(out.plan.dropMessageIds.includes(`a${i}`), out.plan.dropMessageIds.includes(`t${i}`), `group g${i} split`);
  }
  // no dropped id is reported as kept
  for (const id of out.plan.dropMessageIds) assert.ok(!out.plan.keepMessageIds.includes(id));
  engine.close();
});

test("over-budget context never drops unarchived messages or user instructions; it flags overflow instead", () => {
  const engine = makeEngine({ budgets: { minTokens: 200, maxTokens: 300, defaultTokens: 300, reserveOutputTokens: 0, safetyMarginRatio: 0 } });
  const messages: ContextMessageLike[] = [];
  for (let i = 0; i < 10; i++) {
    messages.push({ id: `a${i}`, role: "assistant", tokens: 80, text: "long assistant reasoning" });
  }
  messages.push({ id: "u1", role: "user", tokens: 80, text: "Critical user instruction that must stay." });
  const out = engine.compileContext({
    sessionId: "s1",
    projectId: "p1",
    system: [{ text: "Core rules" }],
    messages,
    isArchived: () => false,
  });
  assert.equal(out.plan.dropMessageIds.length, 0);
  assert.equal(out.plan.overBudget, true);
  assert.ok(out.plan.notes.some((n) => n.includes("over budget")));
  assert.ok(out.plan.keepMessageIds.includes("u1"));
  engine.close();
});

test("drop gate drops archived groups even when protected content still leaves the request over budget", () => {
  const cfg = defaultConfig();
  cfg.context.keepRecentMessages = 4;
  cfg.context.dropOldAssistantAfterMessages = 4;
  cfg.context.compressOldToolOutputs = false;
  cfg.context.compressOldBackgroundResults = false;
  const messages: ContextMessageLike[] = [];
  // Old archived assistant/tool protocol groups: 10 groups x (20 + 160) = 1800 tokens.
  for (let i = 0; i < 10; i++) {
    messages.push({ id: `a${i}`, role: "assistant", tokens: 20, text: `step ${i}`, protocolGroup: `g${i}` });
    messages.push({ id: `t${i}`, role: "tool", tokens: 160, text: `output ${i}`, protocolGroup: `g${i}` });
  }
  // Protected floor: user instruction + the last keepRecentMessages=4 messages exceed the budget on their own.
  messages.push({ id: "u1", role: "user", tokens: 400, text: "Critical instruction that must stay." });
  messages.push({ id: "a_recent", role: "assistant", tokens: 300, text: "recent answer" });
  messages.push({ id: "t_recent", role: "tool", tokens: 300, text: "recent tool output", isToolResult: true, archiveId: "out_recent", protocolGroup: "g_recent" });
  const out = compileContext({
    sessionId: "s1",
    projectId: "p1",
    system: [] as Array<{ text: string }>,
    messages,
    memoryBlock: { text: "", tokens: 0, versionHash: "" },
    pending: [],
    budgetTokens: 700,
    budgetReason: "test",
    config: cfg,
    removedSystemTokens: 0,
    removedSystemSources: [] as string[],
    isArchived: () => true,
  });
  // Dropping every droppable group still leaves protected content (1180 tokens) over the 700 budget,
  // yet the 9 oldest archived groups must be dropped instead of keeping all 2800 tokens intact.
  assert.equal(out.overBudget, true);
  assert.equal(out.dropMessageIds.length, 18);
  assert.ok(out.dropMessageIds.includes("a0") && out.dropMessageIds.includes("t0"));
  assert.ok(!out.dropMessageIds.includes("a9") && !out.dropMessageIds.includes("t9"), "recent protocol group stays");
  assert.ok(out.keepMessageIds.includes("u1"));
  assert.ok(out.keepMessageIds.includes("a_recent"));
  assert.ok(out.keepMessageIds.includes("t_recent"));
  assert.equal(out.estimatedTokensAfter, 1180);
  assert.ok(out.notes.some((n) => n.includes("over budget")));
});

test("drop gate keeps context intact when a marginal drop cannot solve most of the overflow", () => {
  const cfg = defaultConfig();
  cfg.context.keepRecentMessages = 4;
  cfg.context.dropOldAssistantAfterMessages = 4;
  cfg.context.compressOldToolOutputs = false;
  cfg.context.compressOldBackgroundResults = false;
  const messages: ContextMessageLike[] = [
    { id: "a0", role: "assistant", tokens: 20, text: "old step", protocolGroup: "g0" },
    { id: "t0", role: "tool", tokens: 20, text: "old output", protocolGroup: "g0" },
    // Protected floor alone is 1100 tokens vs the 700 budget: dropping g0 (40 tokens) barely helps.
    { id: "u1", role: "user", tokens: 400, text: "Critical instruction." },
    { id: "a_recent", role: "assistant", tokens: 300, text: "recent answer" },
    { id: "t_recent", role: "tool", tokens: 300, text: "recent tool output", isToolResult: true, archiveId: "out_recent", protocolGroup: "g_recent" },
    { id: "u_recent", role: "user", tokens: 100, text: "latest prompt" },
  ];
  const out = compileContext({
    sessionId: "s1",
    projectId: "p1",
    system: [] as Array<{ text: string }>,
    messages,
    memoryBlock: { text: "", tokens: 0, versionHash: "" },
    pending: [],
    budgetTokens: 700,
    budgetReason: "test",
    config: cfg,
    removedSystemTokens: 0,
    removedSystemSources: [] as string[],
    isArchived: () => true,
  });
  assert.equal(out.overBudget, true);
  assert.equal(out.dropMessageIds.length, 0, "a 40-token saving against 440 tokens of overflow is not worth dropping context for");
  assert.equal(out.estimatedTokensAfter, 1140);
  assert.ok(out.notes.some((n) => n.includes("kept intact")));
});

test("drop watermark and headroom keep the kept prompt prefix stable across small appends", () => {
  const messages: ContextMessageLike[] = [];
  for (let i = 0; i < 10; i++) {
    messages.push({ id: `a${i}`, role: "assistant", tokens: 60, text: `step ${i}`, protocolGroup: `g${i}` });
    messages.push({ id: `t${i}`, role: "tool", tokens: 60, text: `output ${i}`, protocolGroup: `g${i}` });
  }
  for (let i = 0; i < 4; i++) messages.push({ id: `r${i}`, role: "user", tokens: 10, text: `recent ${i}` });
  const baseConfig = () => {
    const cfg = defaultConfig();
    cfg.context.keepRecentMessages = 4;
    cfg.context.compressOldToolOutputs = false;
    cfg.context.compressOldBackgroundResults = false;
    cfg.context.dropHeadroomRatio = 0.2;
    return cfg;
  };
  const compile = (cfg: ReturnType<typeof baseConfig>, list: ContextMessageLike[], stickyDropWatermarkId?: string) =>
    compileContext({
      sessionId: "s1",
      projectId: "p1",
      system: [] as Array<{ text: string }>,
      messages: list,
      memoryBlock: { text: "", tokens: 0, versionHash: "" },
      pending: [],
      budgetTokens: 800,
      budgetReason: "test",
      config: cfg,
      removedSystemTokens: 0,
      removedSystemSources: [] as string[],
      isArchived: () => true,
      stickyDropWatermarkId,
    });
  const cfg = baseConfig();
  // 10 archived groups x 120 tokens + 4 recent user messages = 1240 tokens; budget 800, headroom 160 -> target 640.
  const first = compile(cfg, messages);
  assert.equal(first.overBudget, false);
  assert.equal(first.dropMessageIds.length, 10, "drops oldest groups down to the 640-token target");
  assert.equal(first.estimatedTokensAfter, 640);
  const watermark = first.dropMessageIds[first.dropMessageIds.length - 1];
  assert.equal(watermark, "t4");

  // Small appends stay inside the headroom: the same groups stay dropped (byte-stable prefix).
  const secondMessages = [...messages, { id: "u_new1", role: "user" as const, tokens: 80, text: "follow up 1" }];
  const second = compile(cfg, secondMessages, watermark);
  assert.equal(second.estimatedTokensAfter, 720);
  assert.equal(second.overBudget, false);
  assert.deepEqual(second.dropMessageIds, first.dropMessageIds, "drop boundary must not move while inside headroom");

  const thirdMessages = [...secondMessages, { id: "u_new2", role: "user" as const, tokens: 80, text: "follow up 2" }];
  const third = compile(cfg, thirdMessages, watermark);
  assert.equal(third.estimatedTokensAfter, 800);
  assert.equal(third.overBudget, false);
  assert.deepEqual(third.dropMessageIds, first.dropMessageIds);

  // Crossing the budget advances the watermark and drops down to the headroom target again.
  const fourthMessages = [...thirdMessages, { id: "u_new3", role: "user" as const, tokens: 60, text: "follow up 3" }];
  const fourth = compile(cfg, fourthMessages, watermark);
  assert.equal(fourth.overBudget, false);
  assert.equal(fourth.dropMessageIds.length, 14);
  assert.ok(fourth.dropMessageIds.includes("a5") && fourth.dropMessageIds.includes("t5"));
  assert.ok(fourth.dropMessageIds.includes("a6") && fourth.dropMessageIds.includes("t6"));
  assert.ok(!fourth.dropMessageIds.includes("a7"));
  assert.equal(fourth.estimatedTokensAfter, 620);

  // dropHeadroomRatio: 0 stops dropping as soon as the budget is satisfied (no extra headroom).
  const noHeadroomCfg = baseConfig();
  noHeadroomCfg.context.dropHeadroomRatio = 0;
  const noHeadroom = compile(noHeadroomCfg, messages);
  assert.equal(noHeadroom.dropMessageIds.length, 8);
  assert.equal(noHeadroom.estimatedTokensAfter, 760);
});

test("cache-stable mode keeps old tool outputs verbatim within budget, then compresses all eligible in one batch", () => {
  const cacheStable = makeEngine({
    budgets: { minTokens: 5_000, maxTokens: 5_000, defaultTokens: 5_000, reserveOutputTokens: 0, safetyMarginRatio: 0 },
    context: { keepRecentMessages: 2, keepAllUserMessages: true, compressOldToolOutputs: true, toolOutputRecentWindow: 1, compressedToolPreviewChars: 80, dropOldAssistantAfterMessages: 2, cacheStableBatchMessages: 8 },
  });
  const eager = makeEngine({
    budgets: { minTokens: 5_000, maxTokens: 5_000, defaultTokens: 5_000, reserveOutputTokens: 0, safetyMarginRatio: 0 },
    cacheOptimizer: { enabled: true, preserveStablePrefix: false, pricing: {} },
    context: { keepRecentMessages: 2, keepAllUserMessages: true, compressOldToolOutputs: true, toolOutputRecentWindow: 1, compressedToolPreviewChars: 80, dropOldAssistantAfterMessages: 2, cacheStableBatchMessages: 8 },
  });
  // build 4 tool pairs + last user message: 9 messages, recent window = 2 -> t0,t1,t2 outside the window, t3 inside
  const seed = (engine: MemoryEngine) => {
    const msgs: ContextMessageLike[] = [];
    for (let i = 0; i < 4; i++) {
      const big = `output ${i} `.repeat(40);
      engine.archive.archiveMessage({ messageId: `a${i}`, sessionId: "s1", projectId: "p1", role: "assistant", text: `call ${i}` });
      const out = engine.archive.archiveToolOutput({ sessionId: "s1", projectId: "p1", tool: "bash", callId: `call_${i}`, content: big });
      engine.archive.archiveMessage({ messageId: `t${i}`, sessionId: "s1", projectId: "p1", role: "tool", text: big });
      msgs.push({ id: `a${i}`, role: "assistant", tokens: 20, text: `call ${i}`, hasToolCalls: true, protocolGroup: `g${i}` });
      msgs.push({ id: `t${i}`, role: "tool", tokens: 160, text: big, isToolResult: true, archiveId: out.id, protocolGroup: `g${i}` });
    }
    msgs.push({ id: "u_last", role: "user", tokens: 12, text: "Next step." });
    return msgs;
  };
  // under budget: cache-stable does NOT rewrite old messages; eager does
  const stableUnder = cacheStable.compileContext({ sessionId: "s1", projectId: "p1", system: [{ text: "sys" }], messages: seed(cacheStable) });
  assert.deepEqual(stableUnder.plan.compressMessageIds, []);
  assert.equal(stableUnder.plan.estimatedTokensAfter, stableUnder.plan.estimatedTokensBefore);
  const eagerUnder = eager.compileContext({ sessionId: "s1", projectId: "p1", system: [{ text: "sys" }], messages: seed(eager) });
  assert.deepEqual(eagerUnder.plan.compressMessageIds.sort(), ["t0", "t1", "t2"]);
  assert.ok(eagerUnder.plan.estimatedTokensAfter < eagerUnder.plan.estimatedTokensBefore);

  // over budget: cache-stable rewrites all eligible old tool outputs at once (still protects t3 in the recent window)
  const tight = makeEngine({
    budgets: { minTokens: 600, maxTokens: 600, defaultTokens: 600, reserveOutputTokens: 0, safetyMarginRatio: 0 },
    context: { keepRecentMessages: 2, keepAllUserMessages: true, compressOldToolOutputs: true, toolOutputRecentWindow: 1, compressedToolPreviewChars: 80, dropOldAssistantAfterMessages: 2, cacheStableBatchMessages: 8 },
  });
  const stableOver = tight.compileContext({ sessionId: "s1", projectId: "p1", system: [{ text: "sys" }], messages: seed(tight) });
  assert.deepEqual(stableOver.plan.compressMessageIds.sort(), ["t0", "t1", "t2"]);
  assert.ok(!stableOver.plan.compressMessageIds.includes("t3"));
  assert.ok(stableOver.plan.estimatedTokensAfter < stableOver.plan.estimatedTokensBefore);
  assert.equal(stableOver.plan.dropMessageIds.length, 0);
  cacheStable.close();
  eager.close();
  tight.close();
});

test("cache-stable compression boundary is quantized to cacheStableBatchMessages (batched rewrites, stable prefix)", () => {
  const engine = makeEngine({
    budgets: { minTokens: 1_100, maxTokens: 1_100, defaultTokens: 1_100, reserveOutputTokens: 0, safetyMarginRatio: 0 },
    context: { keepRecentMessages: 2, keepAllUserMessages: true, compressOldToolOutputs: true, toolOutputRecentWindow: 1, compressedToolPreviewChars: 80, dropOldAssistantAfterMessages: 2, cacheStableBatchMessages: 4 },
  });
  // 8 tool pairs + last user message = 17 messages; recentStart = 15; quantized boundary = floor(15/4)*4 = 12.
  // Budget 1100 leaves margin for the slightly longer archive note wording so the first batch alone fits.
  const msgs: ContextMessageLike[] = [];
  for (let i = 0; i < 8; i++) {
    const big = `output ${i} `.repeat(40);
    engine.archive.archiveMessage({ messageId: `a${i}`, sessionId: "s1", projectId: "p1", role: "assistant", text: `call ${i}` });
    const out = engine.archive.archiveToolOutput({ sessionId: "s1", projectId: "p1", tool: "bash", callId: `call_${i}`, content: big });
    engine.archive.archiveMessage({ messageId: `t${i}`, sessionId: "s1", projectId: "p1", role: "tool", text: big });
    msgs.push({ id: `a${i}`, role: "assistant", tokens: 20, text: `call ${i}`, hasToolCalls: true, protocolGroup: `g${i}` });
    msgs.push({ id: `t${i}`, role: "tool", tokens: 160, text: big, isToolResult: true, archiveId: out.id, protocolGroup: `g${i}` });
  }
  msgs.push({ id: "u_last", role: "user", tokens: 12, text: "Next step." });
  const out = engine.compileContext({ sessionId: "s1", projectId: "p1", system: [], messages: msgs });
  // t0..t5 (indices 1,3,5,7,9,11) are before the boundary and compressed together; t6 and t7 wait for the next batch
  assert.deepEqual(out.plan.compressMessageIds.sort(), ["t0", "t1", "t2", "t3", "t4", "t5"]);
  assert.equal(out.plan.overBudget, false);
  engine.close();
});

test("protected tool outputs (history retrievals) stay verbatim instead of being re-compressed", () => {
  const big = "retrieved archive details ".repeat(80);
  const messages: ContextMessageLike[] = [
    { id: "a_read", role: "assistant", tokens: 10, text: "read", hasToolCalls: true, protocolGroup: "g_read" },
    { id: "t_read", role: "tool", tokens: 320, text: big, isToolResult: true, archiveId: "out_read", protocolGroup: "g_read", toolNames: ["read"] },
    { id: "a_hist", role: "assistant", tokens: 10, text: "history", hasToolCalls: true, protocolGroup: "g_hist" },
    { id: "t_hist", role: "tool", tokens: 320, text: big, isToolResult: true, archiveId: "out_hist", protocolGroup: "g_hist", toolNames: ["history"] },
    { id: "a_done", role: "assistant", tokens: 10, text: "done" },
    { id: "u_last", role: "user", tokens: 10, text: "next" },
  ];
  const compile = (cfg: ReturnType<typeof defaultConfig>) =>
    compileContext({
      sessionId: "s1",
      projectId: "p1",
      system: [],
      messages,
      memoryBlock: { text: "", tokens: 0, versionHash: "" },
      pending: [],
      budgetTokens: 10_000,
      budgetReason: "test",
      config: cfg,
      removedSystemTokens: 0,
      removedSystemSources: [],
      isArchived: () => true,
    });
  // Eager mode: history result is never compressed; ordinary read result is.
  const eagerCfg = defaultConfig();
  eagerCfg.cacheOptimizer.enabled = false;
  eagerCfg.context.keepRecentMessages = 2;
  eagerCfg.context.toolOutputRecentWindow = 1;
  eagerCfg.context.compressedToolPreviewChars = 80;
  const eagerPlan = compile(eagerCfg);
  assert.ok(eagerPlan.compressMessageIds.includes("t_read"));
  assert.ok(!eagerPlan.compressMessageIds.includes("t_hist"));
  assert.ok(eagerPlan.keepMessageIds.includes("t_hist"));
  // Config can disable protection: history is compressed like any other tool output.
  const unprotectedCfg = defaultConfig();
  unprotectedCfg.cacheOptimizer.enabled = false;
  unprotectedCfg.context.keepRecentMessages = 2;
  unprotectedCfg.context.toolOutputRecentWindow = 1;
  unprotectedCfg.context.compressedToolPreviewChars = 80;
  unprotectedCfg.context.protectedToolOutputs = [];
  const unprotectedPlan = compile(unprotectedCfg);
  assert.ok(unprotectedPlan.compressMessageIds.includes("t_hist"));

  // Cache-stable waiting zone (between quantized boundary and recent window) also respects protection.
  const waitingCfg = defaultConfig();
  waitingCfg.context.keepRecentMessages = 3;
  waitingCfg.context.toolOutputRecentWindow = 1;
  waitingCfg.context.cacheStableBatchMessages = 4;
  waitingCfg.context.compressedToolPreviewChars = 80;
  const waitingMessages: ContextMessageLike[] = [];
  for (let i = 0; i < 4; i++) {
    waitingMessages.push(
      { id: `wa${i}`, role: "assistant", tokens: 10, text: `call ${i}`, hasToolCalls: true, protocolGroup: `wg${i}` },
      {
        id: `wt${i}`,
        role: "tool",
        tokens: 300,
        text: big,
        isToolResult: true,
        archiveId: `wout_${i}`,
        protocolGroup: `wg${i}`,
        toolNames: [i === 2 ? "history" : "read"],
      },
    );
  }
  waitingMessages.push({ id: "wu_last", role: "user", tokens: 10, text: "next" });
  // n=9, recentStart=6, compressibleEnd=floor(6/4)*4=4 -> indices 4..5 (wt2=history) are the waiting zone.
  // isArchived=false keeps Step 3 from dropping groups, so compression choices are observed directly.
  const waitingPlan = compileContext({
    sessionId: "s1",
    projectId: "p1",
    system: [],
    messages: waitingMessages,
    memoryBlock: { text: "", tokens: 0, versionHash: "" },
    pending: [],
    budgetTokens: 750,
    budgetReason: "test",
    config: waitingCfg,
    removedSystemTokens: 0,
    removedSystemSources: [],
    isArchived: () => false,
  });
  assert.ok(waitingPlan.compressMessageIds.includes("wt0"));
  assert.ok(waitingPlan.compressMessageIds.includes("wt1"));
  assert.ok(!waitingPlan.compressMessageIds.includes("wt2"));
  assert.deepEqual(waitingPlan.dropMessageIds, []);
});

test("budget tiers are monotonic: complexity never lowers a budget below the simple-task default", () => {
  const engine = makeEngine({
    budgets: { minTokens: 500, maxTokens: 128_000, defaultTokens: 64_000, reserveOutputTokens: 0, safetyMarginRatio: 0 },
  });
  const simple = engine.compileContext({ sessionId: "s1", projectId: "p1", system: [], messages: [{ id: "u", role: "user", tokens: 10, text: "hello" }] });
  const complex = engine.compileContext({
    sessionId: "s1",
    projectId: "p1",
    system: [],
    messages: [
      { id: "u1", role: "user", tokens: 10, text: "x" },
      { id: "t1", role: "tool", tokens: 10, text: "Error: failed" },
      { id: "t2", role: "tool", tokens: 10, text: "Error: failed" },
      { id: "u2", role: "user", tokens: 10, text: "y" },
    ],
  });
  assert.equal(simple.budget.budgetTokens, 64_000);
  assert.equal(complex.budget.budgetTokens, 64_000);
  engine.close();

  // Delayed-compression preset: higher default budget and larger recent windows.
  const presetRaw = JSON.parse(
    readFileSync(new URL("../examples/config.delayed-compression.json", import.meta.url), "utf8"),
  );
  const presetCfg = resolveConfig({ overrides: presetRaw });
  assert.equal(presetCfg.budgets.defaultTokens, 16_000);
  assert.equal(presetCfg.context.keepRecentMessages, 6);
  assert.equal(presetCfg.context.toolOutputRecentWindow, 2);
  assert.equal(presetCfg.context.compressedToolPreviewChars, 200);
  const signals = { messageCount: 1, pendingCount: 0, activeMemoryCount: 0, hasErrors: false, hasOpenTasks: false, toolHeavy: false, userMessageTokens: 10 };
  const defaultSmall = decideBudget({ config: defaultConfig(), modelLimitTokens: 16_000, signals });
  const presetSmall = decideBudget({ config: presetCfg, modelLimitTokens: 16_000, signals });
  assert.equal(defaultSmall.budgetTokens, 3200);
  assert.equal(presetSmall.budgetTokens, 4640);
  assert.ok(presetSmall.budgetTokens > defaultSmall.budgetTokens);
});

test("memory block is deterministic and cache-stable until memory changes", () => {
  const engine = makeEngine();
  const r = engine.writeMemory({ projectId: "p1", category: "Goals", content: "Ship v1", importance: 0.9 }, { actor: "model" }).record;
  const opts = { projectId: "p1", maxTokens: 500, maxRecords: 10 };
  const b1 = engine.retrieval.buildMemoryBlock(opts);
  const b2 = engine.retrieval.buildMemoryBlock(opts);
  assert.equal(b1.text, b2.text);
  assert.equal(b1.versionHash, b2.versionHash);
  engine.memory.update(r.id, { content: "Ship v2" }, { reason: "updated goal" });
  const b3 = engine.retrieval.buildMemoryBlock(opts);
  assert.notEqual(b3.versionHash, b1.versionHash);
  assert.match(b3.text, /Ship v2/);
  engine.close();
});

test("pinned memory is protected even when it exceeds the memory budget", () => {
  const engine = makeEngine({ memoryInjection: { maxTokens: 10, maxRecords: 10, minImportance: 0.1, includeCategories: [] } });
  engine.journalMessage({ messageId: "u1", sessionId: "s1", projectId: "p1", content: "Never delete the database." });
  engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "Hard Constraints", content: "Never delete the database.", trust: "user", pinned: true, sourceMessageId: "u1", importance: 1 }, { actor: "model" });
  engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "Known Facts", content: "Unpinned fact should not fit", importance: 0.9 }, { actor: "model" });
  const block = engine.retrieval.buildMemoryBlock({ projectId: "p1", sessionId: "s1", maxTokens: 10, maxRecords: 10 });
  assert.match(block.text, /Never delete the database\./);
  assert.equal(block.overflow, true);
  assert.doesNotMatch(block.text, /Unpinned fact/);
  const out = engine.compileContext({ sessionId: "s1", projectId: "p1", system: [], messages: [] });
  assert.equal(out.plan.overBudget || out.memoryBlock.overflow, true);
  const issues = engine.verification.listIssues("p1", "open");
  assert.ok(issues.some((i) => i.kind === "pinned_over_budget"));
  engine.close();
});

test("all pinned records are included even beyond maxRecords, and record overflow is flagged", () => {
  const engine = makeEngine({ memoryInjection: { enabled: true, maxTokens: 500, maxRecords: 1, minImportance: 0.1, includeCategories: [] } });
  engine.journalMessage({ messageId: "u1", sessionId: "s1", projectId: "p1", content: "Pinned one." });
  engine.journalMessage({ messageId: "u2", sessionId: "s1", projectId: "p1", content: "Pinned two." });
  engine.journalMessage({ messageId: "u3", sessionId: "s1", projectId: "p1", content: "Pinned three." });
  engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "Hard Constraints", content: "Pinned one.", trust: "user", pinned: true, sourceMessageId: "u1", importance: 0.5 }, { actor: "model" });
  engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "Hard Constraints", content: "Pinned two.", trust: "user", pinned: true, sourceMessageId: "u2", importance: 0.4 }, { actor: "model" });
  engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "Hard Constraints", content: "Pinned three.", trust: "user", pinned: true, sourceMessageId: "u3", importance: 0.3 }, { actor: "model" });
  engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "Known Facts", content: "Unpinned filler", importance: 1 }, { actor: "model" });
  const block = engine.retrieval.buildMemoryBlock({ projectId: "p1", sessionId: "s1", maxTokens: 500, maxRecords: 1 });
  assert.match(block.text, /Pinned one\./);
  assert.match(block.text, /Pinned two\./);
  assert.match(block.text, /Pinned three\./);
  assert.doesNotMatch(block.text, /Unpinned filler/);
  assert.equal(block.recordIds.length, 3);
  assert.equal(block.overflow, true);
  engine.close();
});

test("goals are prioritised and compileContext wires deterministic task-relevant auto-retrieval", () => {
  const engine = makeEngine({
    memoryInjection: { enabled: true, maxTokens: 500, maxRecords: 2, minImportance: 0.1, includeCategories: [], autoRetrieveLimit: 8 },
  });
  engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "Goals", content: "Ship token saver v2", importance: 0.4 }, { actor: "model" });
  engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "Known Facts", content: "Unrelated high importance deployment noise", importance: 0.95 }, { actor: "model" });
  engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "Bugs", content: "Parser unicode crash on emoji input", importance: 0.3 }, { actor: "model" });

  // Goal priority applies even without a task query, outranking a higher-importance unrelated record.
  const noQuery = engine.retrieval.buildMemoryBlock({ projectId: "p1", sessionId: "s1", maxTokens: 500, maxRecords: 1 });
  assert.match(noQuery.text, /Ship token saver v2/);
  assert.doesNotMatch(noQuery.text, /Unrelated high importance/);

  // compileContext passes the latest task text/files into auto-retrieval: the relevant bug (low importance)
  // is injected next to the goal, and the unrelated high-importance record does not fit.
  const out = engine.compileContext({
    sessionId: "s1",
    projectId: "p1",
    system: [],
    taskText: "fix parser unicode crash",
    messages: [{ id: "u1", role: "user", tokens: 10, text: "fix parser unicode crash" }],
  });
  assert.match(out.plan.memoryBlockText, /Ship token saver v2/);
  assert.match(out.plan.memoryBlockText, /Parser unicode crash/);
  assert.doesNotMatch(out.plan.memoryBlockText, /Unrelated high importance/);
  assert.ok(out.plan.memoryBlockText.indexOf("Ship token saver v2") < out.plan.memoryBlockText.indexOf("Parser unicode crash"));
  engine.close();
});

test("automatic retrieval finds pinned + task-relevant memory without any extra LLM call", () => {
  const engine = makeEngine();
  engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "User Instructions", content: "Always answer in Turkish.", trust: "user", pinned: true, importance: 1 }, { actor: "user" });
  engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "Failed Attempts", content: "Tried to fix parser bug with regex, broke unicode", importance: 0.8 }, { actor: "model" });
  engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "File References", content: "Parser logic lives in src/parser.ts", fileRefs: ["src/parser.ts"], importance: 0.7 }, { actor: "model" });
  engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "Known Facts", content: "Unrelated deployment note", importance: 0.3 }, { actor: "model" });
  const res = engine.retrieval.autoRetrieve({
    projectId: "p1",
    sessionId: "s1",
    queryText: "parser bug: unicode handling fails again",
    files: ["src/parser.ts"],
    limit: 10,
  });
  const contents = res.results.map((r) => r.record.content).join("\n");
  assert.match(contents, /Always answer in Turkish/);
  assert.match(contents, /regex, broke unicode/);
  assert.match(contents, /src\/parser\.ts/);
  engine.close();
});

test("budget tier is sticky per session: re-scoring never flips it and it only grows after an over-budget compile", () => {
  const cfg = defaultConfig();
  const simple = { messageCount: 4, pendingCount: 0, activeMemoryCount: 0, hasErrors: false, hasOpenTasks: false, userMessageTokens: 10, toolHeavy: false };
  const complex = { ...simple, hasErrors: true, toolHeavy: true, messageCount: 120 };
  const first = decideBudget({ config: cfg, modelLimitTokens: 1_000_000, signals: simple });
  assert.doesNotMatch(first.reason, /sticky=/);
  const hold = decideBudget({ config: cfg, modelLimitTokens: 1_000_000, signals: complex, previousTierTokens: first.tierTokens, previousOverBudget: false });
  assert.equal(hold.tierTokens, first.tierTokens, "tier must not flip request-to-request");
  assert.match(hold.reason, /sticky=hold/);
  const grow = decideBudget({ config: cfg, modelLimitTokens: 1_000_000, signals: complex, previousTierTokens: first.tierTokens, previousOverBudget: true });
  assert.ok(grow.tierTokens > first.tierTokens, "tier grows when the previous compile stayed over budget");
  assert.match(grow.reason, /sticky=grow/);
  const noShrink = decideBudget({ config: cfg, modelLimitTokens: 1_000_000, signals: simple, previousTierTokens: grow.tierTokens, previousOverBudget: false });
  assert.equal(noShrink.tierTokens, grow.tierTokens, "a cheaper score never shrinks a pinned tier");
});

test("engine keeps one budget tier for a session across compiles (cache-stable prefix)", () => {
  const engine = makeEngine({ budgets: { minTokens: 1_000, maxTokens: 70_000, defaultTokens: 8_000, reserveOutputTokens: 0, safetyMarginRatio: 0 } });
  const messages = buildHistory(engine, 6);
  const first = engine.compileContext({ sessionId: "s1", projectId: "p1", system: [], messages });
  const second = engine.compileContext({ sessionId: "s1", projectId: "p1", system: [], messages, errorText: "error: boom" });
  assert.equal(second.budget.tierTokens, first.budget.tierTokens);
  assert.match(second.budget.reason, /sticky=hold/);
  engine.close();
});

test("engine persists the drop watermark so the kept prefix stays stable across compiles", () => {
  const engine = makeEngine({ budgets: { minTokens: 500, maxTokens: 900, defaultTokens: 900, reserveOutputTokens: 0, safetyMarginRatio: 0 } });
  const messages = buildHistory(engine, 20);
  const first = engine.compileContext({ sessionId: "s1", projectId: "p1", system: [], messages });
  assert.ok(first.plan.dropMessageIds.length > 0);
  const row = engine.db.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", "context_state:s1");
  assert.ok(row);
  const state = JSON.parse(row.value) as { dropWatermarkId?: string };
  assert.equal(state.dropWatermarkId, first.plan.dropMessageIds[first.plan.dropMessageIds.length - 1]);
  const appended: ContextMessageLike[] = [...messages, { id: "u_extra", role: "user", tokens: 40, text: "small follow-up" }];
  const second = engine.compileContext({ sessionId: "s1", projectId: "p1", system: [], messages: appended });
  assert.deepEqual(second.plan.dropMessageIds, first.plan.dropMessageIds, "sticky drop watermark keeps the same prefix");
  assert.ok(second.plan.estimatedTokensAfter <= second.plan.budgetTokens);
  engine.close();
});

test("compression is monotonic: previously compressed messages stay compressed when the request fits again", () => {
  const cfg = defaultConfig();
  const messages: ContextMessageLike[] = [];
  for (let i = 0; i < 6; i++) {
    const big = `chunk ${i} `.repeat(60);
    // journalMessageId keeps these protocol groups un-droppable, so this test isolates
    // compression (and its monotonic watermark) from the drop path.
    messages.push({ id: `a${i}`, role: "assistant", tokens: 20, text: `step ${i}`, hasToolCalls: true, protocolGroup: `g${i}`, journalMessageId: `jm${i}` });
    messages.push({ id: `t${i}`, role: "tool", tokens: 200, text: big, isToolResult: true, archiveId: `out_${i}`, protocolGroup: `g${i}` });
  }
  messages.push({ id: "u_last", role: "user", tokens: 12, text: "continue" });
  const base = {
    sessionId: "s1",
    projectId: "p1",
    system: [] as Array<{ text: string }>,
    messages,
    memoryBlock: { text: "", tokens: 0, versionHash: "" },
    pending: [],
    budgetReason: "test",
    config: cfg,
    removedSystemTokens: 0,
    removedSystemSources: [] as string[],
    isArchived: () => true,
  };
  const tight = compileContext({ ...base, budgetTokens: 700 });
  assert.ok(tight.compressMessageIds.includes("t0"), JSON.stringify(tight.compressMessageIds));
  assert.equal(tight.dropMessageIds.length, 0, "compression alone should be enough at this budget");
  const loose = compileContext({ ...base, budgetTokens: 100_000, stickyCompressedIds: tight.compressMessageIds });
  assert.ok(loose.compressMessageIds.includes("t0"), "sticky ids must not be un-compressed");
  assert.ok(!loose.compressMessageIds.includes("t5"), "unrelated recent outputs stay verbatim");
  assert.ok(loose.estimatedTokensAfter < loose.estimatedTokensBefore);
  const looseClean = compileContext({ ...base, budgetTokens: 100_000 });
  assert.equal(looseClean.compressMessageIds.length, 0, "cache-stable: nothing old is rewritten while the request fits");
});

test("sticky compression stays monotonic for cache-stable waiting-zone messages", () => {
  const cfg = defaultConfig();
  const messages: ContextMessageLike[] = [];
  for (let i = 0; i < 5; i++) {
    const big = `chunk ${i} `.repeat(120);
    messages.push({
      id: `a${i}`,
      role: "assistant",
      tokens: 10,
      text: `step ${i}`,
      hasToolCalls: true,
      protocolGroup: `g${i}`,
      journalMessageId: `jm${i}`,
    });
    messages.push({
      id: `t${i}`,
      role: "tool",
      tokens: 800,
      text: big,
      isToolResult: true,
      archiveId: `out_${i}`,
      protocolGroup: `g${i}`,
    });
  }
  for (let i = 0; i < 4; i++) messages.push({ id: `u${i}`, role: "user", tokens: 10, text: "recent" });
  const base = {
    sessionId: "s1",
    projectId: "p1",
    system: [] as Array<{ text: string }>,
    messages,
    memoryBlock: { text: "", tokens: 0, versionHash: "" },
    pending: [],
    budgetReason: "test",
    config: cfg,
    removedSystemTokens: 0,
    removedSystemSources: [] as string[],
    isArchived: () => true,
  };
  // n=14, recentStart=10, compressibleEnd=8: index 9 (t4) sits in the waiting zone.
  const tight = compileContext({ ...base, budgetTokens: 1_000 });
  assert.ok(tight.compressMessageIds.includes("t4"), JSON.stringify({ compressed: tight.compressMessageIds, after: tight.estimatedTokensAfter }));
  assert.equal(tight.dropMessageIds.length, 0, "compression alone should be enough at this budget");
  const loose = compileContext({ ...base, budgetTokens: 100_000, stickyCompressedIds: tight.compressMessageIds });
  assert.ok(loose.compressMessageIds.includes("t4"), "waiting-zone sticky id must not be un-compressed when the request fits again");
  assert.ok(loose.estimatedTokensAfter < loose.estimatedTokensBefore);
  const looseClean = compileContext({ ...base, budgetTokens: 100_000 });
  assert.equal(looseClean.compressMessageIds.length, 0, "without sticky ids, cache-stable mode rewrites nothing while fitting");
});
