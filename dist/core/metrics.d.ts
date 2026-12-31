import type { CostBreakdown } from "./cost.ts";
import type { Db } from "./db.ts";
import type { ModelPricing, TokenUsageLike } from "./types.ts";
export interface RecordRequestInput {
    sessionId?: string | null;
    projectId?: string | null;
    provider?: string | null;
    model?: string | null;
    usage: TokenUsageLike;
    pricing?: ModelPricing;
    kind?: string;
    data?: Record<string, unknown>;
}
export interface MetricsFilter {
    sessionId?: string;
    projectId?: string;
}
export interface MetricsStats {
    requests: {
        count: number;
        inputTokens: number;
        outputTokens: number;
        reasoningTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
        uncachedInputTokens: number;
        cacheHitRatio: number | null;
        costUsd: number | null;
        costKnownForRequests: number;
    };
    events: Record<string, number>;
    pendingMessages?: number;
    messageStates?: Record<string, number>;
}
export declare class MetricsEngine {
    private readonly db;
    private readonly now;
    enabled: boolean;
    constructor(db: Db, options?: {
        now?: () => number;
        enabled?: boolean;
    });
    private where;
    recordRequest(input: RecordRequestInput): CostBreakdown;
    recordEvent(kind: string, opts?: {
        sessionId?: string | null;
        projectId?: string | null;
        data?: Record<string, unknown>;
        provider?: string | null;
        model?: string | null;
    }): void;
    countEvents(kind: string, filter?: MetricsFilter): number;
    getStats(filter?: MetricsFilter): MetricsStats;
}
export declare function formatMetricsReport(stats: MetricsStats): string;
