import type { ModelPricing, TokenUsageLike } from "./types.ts";

export interface CostBreakdown {
  totalInputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  /** cachedInput / totalInput, 0..1; null when input is zero. */
  cacheHitRatio: number | null;
  /** Nominal API cost estimate. null when no pricing is configured (never guessed). */
  costUsd: number | null;
  /** Estimated savings from cache hits versus paying full input price for cached tokens. */
  savedByCacheUsd: number | null;
  currency: string | null;
}

/**
 * Token accounting convention (documented in docs/ARCHITECTURE.md):
 * usage.input is treated as total prompt tokens and cacheRead/cacheWrite as
 * subsets of it. Some providers report differently; raw values are always
 * stored so reports can be recomputed. Cache write tokens are charged at the
 * cacheWrite rate when configured, otherwise at the regular input rate.
 */
export function computeCost(usage: TokenUsageLike, pricing?: ModelPricing): CostBreakdown {
  const totalInput = Math.max(0, Number(usage.input) || 0);
  const output = Math.max(0, Number(usage.output) || 0);
  const reasoning = Math.max(0, Number(usage.reasoning) || 0);
  const cached = Math.min(totalInput, Math.max(0, Number(usage.cacheRead) || 0));
  const writes = Math.min(Math.max(0, totalInput - cached), Math.max(0, Number(usage.cacheWrite) || 0));
  const uncached = Math.max(0, totalInput - cached - writes);
  const cacheHitRatio = totalInput > 0 ? cached / totalInput : null;
  if (!pricing) {
    return {
      totalInputTokens: totalInput,
      cachedInputTokens: cached,
      cacheWriteTokens: writes,
      uncachedInputTokens: uncached,
      outputTokens: output,
      reasoningTokens: reasoning,
      cacheHitRatio,
      costUsd: null,
      savedByCacheUsd: null,
      currency: null,
    };
  }
  const inRate = pricing.inputPerMillion;
  const cachedRate = pricing.cachedInputPerMillion ?? inRate;
  const writeRate = pricing.cacheWritePerMillion ?? inRate;
  const outRate = pricing.outputPerMillion;
  const cost =
    (uncached * inRate + cached * cachedRate + writes * writeRate + output * outRate) / 1_000_000;
  const saved = (cached * (inRate - cachedRate)) / 1_000_000;
  return {
    totalInputTokens: totalInput,
    cachedInputTokens: cached,
    cacheWriteTokens: writes,
    uncachedInputTokens: uncached,
    outputTokens: output,
    reasoningTokens: reasoning,
    cacheHitRatio,
    costUsd: round(cost),
    savedByCacheUsd: round(Math.max(0, saved)),
    currency: pricing.currency ?? "USD",
  };
}

function round(n: number): number {
  return Math.round(n * 1e8) / 1e8;
}

/**
 * Cache-aware decision helper: is rebuilding a changed prefix worth the loss of
 * cached input pricing? Returns a deterministic recommendation for the adaptive
 * policy and for reports. It compares the extra cost of re-sending the prefix
 * uncached against the estimated savings the rebuild would produce.
 */
export function decidePrefixRebuild(input: {
  prefixTokens: number;
  cachedPrefixTokens: number;
  /** Tokens saved per subsequent request if the prefix is rebuilt smaller. */
  tokensSavedPerRequest: number;
  expectedRequestsWithNewPrefix: number;
  pricing?: ModelPricing;
}): { rebuild: boolean; extraCostUsd: number | null; savedUsd: number | null; reason: string } {
  const prefix = Math.max(0, input.prefixTokens);
  const cached = Math.min(prefix, Math.max(0, input.cachedPrefixTokens));
  const savedTokens = Math.max(0, input.tokensSavedPerRequest);
  const requests = Math.max(1, input.expectedRequestsWithNewPrefix);
  if (!input.pricing) {
    const shouldRebuild = savedTokens > 0 && requests > 0;
    return { rebuild: shouldRebuild, extraCostUsd: null, savedUsd: null, reason: "no pricing configured; decision based on token savings only" };
  }
  const inRate = input.pricing.inputPerMillion;
  const cachedRate = input.pricing.cachedInputPerMillion ?? inRate;
  // Rebuilding makes currently cached tokens sent at full input price once.
  const extraCost = (cached * (inRate - cachedRate)) / 1_000_000;
  // Tokens removed from a kept cached prefix would otherwise be billed at the cached rate.
  const saved = (savedTokens * requests * cachedRate) / 1_000_000;
  const rebuild = saved > extraCost;
  return {
    rebuild,
    extraCostUsd: round(extraCost),
    savedUsd: round(saved),
    reason: rebuild
      ? `rebuild saves ~$${saved.toFixed(6)} over ${requests} request(s), extra cache loss ~$${extraCost.toFixed(6)}`
      : `keeping cached prefix is cheaper: rebuild extra ~$${extraCost.toFixed(6)} vs savings ~$${saved.toFixed(6)}`,
  };
}
