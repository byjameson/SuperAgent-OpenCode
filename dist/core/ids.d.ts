export declare function newId(prefix: string): string;
export declare function sha256(input: string): string;
/** Normalization used only for deterministic duplicate detection; originals are always stored verbatim. */
export declare function normalizeForHash(content: string): string;
export declare function contentHash(content: string): string;
export declare function clamp01(n: number): number;
