import type { Db } from "./db.ts";
import type { MemoryMutation, MemoryMutationResult, MemorySearchFilter, MemoryUpdatePatch, MemorySearchResult, MemoryWriteInput } from "./memory-types.ts";
import type { MemoryRecord, MemoryScope, TrustLevel } from "./types.ts";
interface MemoryRow {
    id: string;
    project_id: string;
    session_id: string | null;
    scope: string;
    branch_id: string;
    category: string;
    content: string;
    content_hash: string;
    source_message_id: string | null;
    source_ref: string | null;
    importance: number;
    confidence: number;
    trust: string;
    status: string;
    task_id: string | null;
    related_json: string;
    pinned: number;
    verification: string;
    version: number;
    created_at: number;
    updated_at: number;
    last_used_at: number | null;
    use_count: number;
    superseded_by: string | null;
    invalidated_reason: string | null;
    origin_session_id: string | null;
    origin_seq: number | null;
    file_refs_json: string;
}
export declare function rowToRecord(row: MemoryRow): MemoryRecord;
/** Visibility rule shared by search filters and id-based retrieval. */
export declare function isMemoryVisible(record: Pick<MemoryRecord, "projectId" | "scope" | "sessionId" | "branchId">, filter: {
    projectId?: string;
    scope?: MemoryScope;
    sessionId?: string | null;
    branchId?: string;
}): boolean;
export interface MemoryStoreOptions {
    now?: () => number;
    redact?: (text: string) => string;
}
/**
 * Deterministic memory storage: duplicates, hashing, versioning, indexing,
 * schema validation, metadata and transactions. No semantic decisions here.
 */
export declare class MemoryStore {
    private readonly db;
    private readonly now;
    private readonly redact;
    constructor(db: Db, options?: MemoryStoreOptions);
    private metric;
    /** Public metric hook for engines layered on top of the store. */
    recordEvent(kind: string, projectId: string, sessionId: string | null, data?: Record<string, unknown>): void;
    private ftsInsert;
    private writeVersion;
    private syncFileRefs;
    private getRow;
    get(id: string): MemoryRecord | undefined;
    insert(input: MemoryWriteInput, opts?: {
        changedBy?: string;
        reason?: string;
        dedupe?: boolean;
        skipVersion?: boolean;
    }): {
        record: MemoryRecord;
        created: boolean;
    };
    update(id: string, patch: MemoryUpdatePatch, opts?: {
        changedBy?: string;
        reason?: string;
    }): MemoryRecord | undefined;
    invalidate(id: string, reason: string, opts?: {
        changedBy?: string;
    }): MemoryRecord | undefined;
    archive(id: string, reason: string, opts?: {
        changedBy?: string;
    }): MemoryRecord | undefined;
    supersede(oldId: string, newId: string, opts?: {
        changedBy?: string;
    }): MemoryRecord | undefined;
    merge(ids: string[], opts?: {
        content?: string;
        category?: string;
        importance?: number;
        reason?: string;
        changedBy?: string;
        pinned?: boolean;
        trust?: TrustLevel;
    }): MemoryRecord | undefined;
    retrieve(id: string): MemoryRecord | undefined;
    listVersions(id: string): MemoryRecord[];
    private buildFilter;
    search(query: string, filter: MemorySearchFilter, opts?: {
        limit?: number;
        now?: number;
        recordMetric?: boolean;
    }): MemorySearchResult[];
    list(filter: MemorySearchFilter, opts?: {
        limit?: number;
        offset?: number;
        includeArchived?: boolean;
    }): MemoryRecord[];
    countActive(filter: MemorySearchFilter): number;
    /**
     * Batch mutations executed in a single transaction. Used by the batch memory
     * tool so one inference round can update multiple records.
     */
    applyBatch(ops: MemoryMutation[], defaultProjectId: string, defaultSessionId: string | null, changedBy?: string): MemoryMutationResult[];
    private applyOne;
}
export {};
