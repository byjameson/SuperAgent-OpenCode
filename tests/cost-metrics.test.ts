import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryEngine } from "../src/core/engine.ts";
import { computeCost, decidePrefixRebuild } from "../src/core/cost.ts";
import { formatMetricsReport } from "../src/core/metrics.ts";

test("cost calculation separates cached/uncached tokens and never guesses missing pricing", () => {
  const usage = { input: 100_000, output: 2_000, cacheRead: 80_000, cacheWrite: 5_000 };
  const noPrice = computeCost(usage);
  assert.equal(noPrice.costUsd, null);
  assert.equal(noPrice.uncachedInputTokens, 15_000);
  assert.equal(noPrice.cachedInputTokens, 80_000);
  assert.equal(noPrice.cacheWriteTokens, 5_000);
  assert.equal(noPrice.cacheHitRatio, 0.8);

  const priced = computeCost(usage, { inputPerMillion: 1, cachedInputPerMillion: 0.1, outputPerMillion: 2 });
  // uncached 15k*1 + cached 80k*0.1 + write 5k*1 + output 2k*2 = 0.015 + 0.008 + 0.005 + 0.004 = 0.032
  assert.equal(priced.costUsd, 0.032);
  assert.equal(priced.savedByCacheUsd, 0.072);
});

test("prefix rebuild decision compares cache loss against predicted savings", () => {
  const pricing = { inputPerMillion: 2, cachedInputPerMillion: 0.2, outputPerMillion: 0 };
  const keep = decidePrefixRebuild({ prefixTokens: 100_000, cachedPrefixTokens: 100_000, tokensSavedPerRequest: 500, expectedRequestsWithNewPrefix: 2, pricing });
  assert.equal(keep.rebuild, false);
  const rebuild = decidePrefixRebuild({ prefixTokens: 100_000, cachedPrefixTokens: 100_000, tokensSavedPerRequest: 200_000, expectedRequestsWithNewPrefix: 10, pricing });
  assert.equal(rebuild.rebuild, true);
  assert.ok(rebuild.savedUsd! > rebuild.extraCostUsd!);
});

test("metrics engine records actual usage, cache hit ratio and event counters per session/project", () => {
  const engine = new MemoryEngine({
    filename: ":memory:",
    overrides: {
      queue: { recoverOnOpen: false },
      cacheOptimizer: { enabled: true, preserveStablePrefix: true, pricing: { "deepseek/deepseek-chat": { inputPerMillion: 0.27, cachedInputPerMillion: 0.07, outputPerMillion: 1.1 } } },
    },
  });
  engine.journalMessage({ messageId: "m1", sessionId: "s1", projectId: "p1", content: "hello" });
  engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "Known Facts", content: "fact one" }, { actor: "model" });
  engine.retrieval.search("fact", { projectId: "p1", sessionId: "s1" });

  const b1 = engine.recordUsage({ sessionId: "s1", projectId: "p1", provider: "deepseek", model: "deepseek-chat", usage: { input: 10_000, output: 500, cacheRead: 8_000 } });
  assert.ok(b1.costUsd! > 0);
  const b2 = engine.recordUsage({ sessionId: "s1", projectId: "p1", provider: "unknown-provider", model: "m", usage: { input: 1_000, output: 100 } });
  assert.equal(b2.costUsd, null);

  const stats = engine.stats({ sessionId: "s1" });
  assert.equal(stats.requests.count, 2);
  assert.equal(stats.requests.inputTokens, 11_000);
  assert.equal(stats.requests.cacheReadTokens, 8_000);
  assert.equal(stats.requests.uncachedInputTokens, 3_000);
  assert.equal(stats.requests.outputTokens, 600);
  assert.ok(stats.requests.cacheHitRatio! > 0.7);
  assert.equal(stats.requests.costKnownForRequests, 1);
  assert.equal(stats.events.memory_write, 1);
  assert.equal(stats.events.memory_search, 1);
  assert.equal(stats.pendingMessages, 1);
  assert.match(formatMetricsReport(stats), /Cache hit ratio/);

  // project-level stats aggregate sessions
  const proj = engine.stats({ projectId: "p1" });
  assert.equal(proj.requests.count, 2);
  engine.close();
});
