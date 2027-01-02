import type { EngineConfig } from "./config.ts";
import type { Db } from "./db.ts";
import type { EnvironmentTracker } from "./environment.ts";
import type { ArchiveStore } from "./archive.ts";
import type { MemoryStore } from "./memory.ts";
import type { MemoryIssue } from "./types.ts";
export interface VerifyResult {
    newIssues: number;
    openIssues: MemoryIssue[];
    staleFiles: string[];
}
export interface RepairOp {
    id: string;
    action: "update" | "invalidate" | "archive" | "supersede";
    patch?: Record<string, unknown>;
    newRecord?: Record<string, unknown>;
    evidenceMessageIds?: string[];
    reason: string;
}
export interface RepairResult {
    ok: boolean;
    id: string;
    action: string;
    recordId?: string;
    error?: string;
    resolvedIssues?: number;
}
/**
 * Deterministic verification + evidence-based repair audit. Semantic judgment
 * (what the correct value is) always belongs to the main model, which supplies
 * evidence message ids from the original conversation/tool archive.
 */
export declare class VerificationEngine {
    private readonly db;
    private readonly store;
    private readonly archive;
    private readonly env;
    private readonly config;
    private readonly now;
    constructor(db: Db, store: MemoryStore, archive: ArchiveStore, env: EnvironmentTracker, config: EngineConfig, now?: () => number);
    createIssue(projectId: string, memoryId: string | null, kind: string, detail: string): {
        id: string;
        created: boolean;
    };
    listIssues(projectId: string, status?: MemoryIssue["status"]): MemoryIssue[];
    private openIssue;
    /**
     * Deterministic checks:
     *  - externally modified files invalidate related memories (stale)
     *  - missing provenance sources
     *  - conflicting pinned user instructions
     *  - duplicate active records
     *  - very low confidence active records
     */
    verify(projectId: string): VerifyResult;
    countRepairs(memoryId: string): number;
    repair(projectId: string, ops: RepairOp[], changedBy?: "model" | "user" | "system" | "adapter" | "tool", sessionId?: string | null): RepairResult[];
}
