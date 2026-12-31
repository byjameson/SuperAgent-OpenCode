import type { EngineConfig } from "../../core/config.ts";
import type { MemoryEngine } from "../../core/engine.ts";
export interface StatusCompileSnapshot {
    budgetTokens: number;
    budgetReason: string;
    estimatedTokensBefore: number;
    estimatedTokensAfter: number;
    compressedMessages: number;
    droppedMessages: number;
    memoryBlockTokens: number;
    memoryBlockChars: number;
    overBudget: boolean;
}
export interface StatusSnapshotInput {
    projectId: string;
    projectDir: string;
    sessionId: string | null;
    lastCompile?: StatusCompileSnapshot;
    provider?: string | null;
    model?: string | null;
}
export interface TuiStatusSnapshot {
    version: 1;
    updatedAt: string;
    dataDir: string;
    projectId: string;
    projectDir: string;
    sessionId: string | null;
    provider: string | null;
    model: string | null;
    memory: {
        active: number;
        pinned: number;
    };
    archive: {
        messages: number;
        messageChars: number;
        toolOutputs: number;
        toolChars: number;
        sessionMessages: number;
    };
    requests: {
        count: number;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        uncachedInputTokens: number;
        cacheHitRatio: number | null;
        costUsd: number | null;
    };
    events: Record<string, number>;
    lastCompile?: StatusCompileSnapshot;
    compaction: {
        replaced: number;
        proactiveRequested: number;
    };
}
export declare function tuiStatusPath(dataDir: string): string;
/** Build a small read-only status snapshot for the TUI `/memory` command. */
export declare function buildStatusSnapshot(engine: MemoryEngine, cfg: EngineConfig, input: StatusSnapshotInput): TuiStatusSnapshot;
/** Write the status snapshot for the TUI plugin (best effort; never throws into the adapter). */
export declare function writeStatusSnapshot(engine: MemoryEngine, cfg: EngineConfig, input: StatusSnapshotInput): TuiStatusSnapshot | undefined;
