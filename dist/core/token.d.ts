/**
 * Deterministic, dependency-free token estimation.
 *
 * This is an approximation used for budget decisions only. Real provider usage
 * is always recorded separately from observed usage metadata; estimates are
 * never reported as actual usage.
 */
export declare function estimateTokens(text: string | null | undefined): number;
export declare function estimateJsonTokens(value: unknown): number;
export interface CacheSavingsEstimate {
    uncachedInput: number;
    cachedInput: number;
    cacheWrite: number;
    cost: number;
    nominalInputCostWithoutCache: number;
    savedByCache: number;
}
export declare function roundUsd(n: number): number;
