import type { Db } from "./db.ts";
export interface FileState {
    projectId: string;
    path: string;
    hash: string;
    size: number;
    mtimeMs: number;
    checkedAt: number;
}
export interface RevalidationResult {
    checked: number;
    changed: Array<{
        path: string;
        previousHash: string;
        currentHash: string | null;
    }>;
    /** Active-memory ids whose referenced file changed or disappeared. */
    staleMemoryIds: string[];
}
/**
 * Lightweight environment state tracking. It hashes only files explicitly
 * registered (by tool hooks or memory fileRefs), never the whole repository.
 */
export declare class EnvironmentTracker {
    private readonly db;
    private readonly now;
    constructor(db: Db, options?: {
        now?: () => number;
    });
    static hashFile(path: string): {
        hash: string;
        size: number;
        mtimeMs: number;
    } | null;
    trackFile(projectId: string, path: string, provided?: {
        hash: string;
        size?: number;
        mtimeMs?: number;
    }): FileState | undefined;
    getFileState(projectId: string, path: string): FileState | undefined;
    /** Re-hashes registered files only (optionally capped) and reports changed files + affected memories. */
    revalidate(projectId: string, opts?: {
        maxFiles?: number;
    }): RevalidationResult;
    /** Marks a file hash in memory_file_refs as current after a memory is verified against the fresh file. */
    refreshMemoryRef(memoryId: string, projectId: string, path: string): void;
}
