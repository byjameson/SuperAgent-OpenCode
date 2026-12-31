import { MemoryEngine } from "../../core/engine.ts";
import type { EngineConfig } from "../../core/index.ts";
export declare const ADAPTER_ID = "superagent";
export declare const ADAPTER_VERSION = "0.1.0";
export declare function resolveProjectInfo(ctx: any): {
    projectId: string;
    projectDir: string;
};
export interface OpenCodeAdapterOptions {
    dataDir?: string;
    configPath?: string;
    /** Deep-partial EngineConfig overrides. */
    config?: Record<string, unknown>;
}
/**
 * Builds the deterministic compaction reconstruction summary. No LLM call is
 * made: the summary is assembled from structured memory, the durable journal,
 * open verification issues and archive pointers.
 */
export declare function buildCompactionSummary(engine: MemoryEngine, projectId: string, sessionId: string, cfg: EngineConfig): {
    summary: string;
    versionHash: string;
    records: number;
};
export declare const plugin: {
    id: string;
    setup(ctx: any): Promise<() => Promise<void>>;
};
export default plugin;
