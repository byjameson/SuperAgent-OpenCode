/**
 * Deterministic, dependency-free token estimation.
 *
 * This is an approximation used for budget decisions only. Real provider usage
 * is always recorded separately from observed usage metadata; estimates are
 * never reported as actual usage.
 */
export function estimateTokens(text: string | null | undefined): number {
  if (!text) return 0;
  const normalized = String(text);
  // Roughly 4 characters per token for mixed English/code. Non-ASCII characters
  // usually cost more tokens, so count them with a higher weight.
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of normalized) {
    if (ch.codePointAt(0)! < 128) ascii++;
    else nonAscii++;
  }
  return Math.max(1, Math.ceil(ascii / 4 + nonAscii / 1.5));
}

export function estimateJsonTokens(value: unknown): number {
  try {
    return estimateTokens(JSON.stringify(value));
  } catch {
    return 0;
  }
}

export interface CacheSavingsEstimate {
  uncachedInput: number;
  cachedInput: number;
  cacheWrite: number;
  cost: number;
  nominalInputCostWithoutCache: number;
  savedByCache: number;
}

export function roundUsd(n: number): number {
  return Math.round(n * 1e8) / 1e8;
}
