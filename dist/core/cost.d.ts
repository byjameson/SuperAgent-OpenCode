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
export declare function computeCost(usage: TokenUsageLike, pricing?: ModelPricing): CostBreakdown;
/**
 * Cache-aware decision helper: is rebuilding a changed prefix worth the loss of
 * cached input pricing? Returns a deterministic recommendation for the adaptive
 * policy and for reports. It compares the extra cost of re-sending the prefix
 * uncached against the estimated savings the rebuild would produce.
 */
export declare function decidePrefixRebuild(input: {
    prefixTokens: number;
    cachedPrefixTokens: number;
    /** Tokens saved per subsequent request if the prefix is rebuilt smaller. */
    tokensSavedPerRequest: number;
    expectedRequestsWithNewPrefix: number;
    pricing?: ModelPricing;
}): {
    rebuild: boolean;
    extraCostUsd: number | null;
    savedUsd: number | null;
    reason: string;
};
