import type { Db } from "./db.ts";
import type { MemoryStore } from "./memory.ts";
import type { CheckpointRecord } from "./types.ts";
/**
 * Versioned memory checkpoints for session undo/revert/fork. Rollback restores
 * memory state to the checkpoint without deleting version history, and archives
 * branch-local records created after the checkpoint. It never touches files.
 */
export declare class CheckpointManager {
    private readonly db;
    private readonly store;
    private readonly now;
    constructor(db: Db, store: MemoryStore, options?: {
        now?: () => number;
    });
    private scopeRecords;
    create(input: {
        sessionId: string;
        projectId: string;
        branchId?: string;
        messageId?: string | null;
        seq?: number | null;
        label?: string;
    }): CheckpointRecord;
    get(id: string): CheckpointRecord | undefined;
    list(sessionId: string): CheckpointRecord[];
    rollback(checkpointId: string): {
        restored: number;
        archived: number;
        checkpoint: CheckpointRecord;
    };
    /**
     * Creates the memory branch for a forked session and copies the old session's
     * branch-local memories into it. Project/global memory stays shared; the new
     * branch never writes back into the old branch's session-scoped records.
     */
    forkSession(input: {
        fromSessionId: string;
        toSessionId: string;
        projectId: string;
        now?: number;
    }): {
        copied: number;
    };
}
