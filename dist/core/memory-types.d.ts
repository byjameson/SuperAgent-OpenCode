import type { MemoryRecord, MemoryScope, MemorySearchFilter, MemorySearchResult, MemoryUpdatePatch, MemoryWriteInput, TaskSelectionMode, TrustLevel } from "./types.ts";
export type { MemorySearchFilter, MemorySearchResult, MemoryUpdatePatch, MemoryWriteInput };
export interface MemoryFilterOptions {
    limit?: number;
    offset?: number;
    includeArchived?: boolean;
}
export type MemoryMutation = {
    op: "insert" | "write";
    record: MemoryWriteInput;
} | {
    op: "update";
    id: string;
    patch: MemoryUpdatePatch;
    reason?: string;
} | {
    op: "merge";
    ids: string[];
    content?: string;
    category?: string;
    importance?: number;
    reason?: string;
} | {
    op: "invalidate";
    id: string;
    reason: string;
} | {
    op: "archive";
    id: string;
    reason?: string;
} | {
    op: "supersede";
    oldId: string;
    newId?: string;
    record?: MemoryWriteInput;
    reason?: string;
} | {
    op: "retrieve";
    id: string;
} | {
    op: "verify";
    id?: string;
    query?: string;
} | {
    op: "repair";
    id: string;
    action: "update" | "invalidate" | "archive" | "supersede";
    patch?: MemoryUpdatePatch;
    newRecord?: MemoryWriteInput;
    evidenceMessageIds?: string[];
    reason: string;
};
export interface MemoryMutationResult {
    ok: boolean;
    op: string;
    id?: string;
    created?: boolean;
    record?: MemoryRecord;
    relatedId?: string;
    error?: string;
}
export interface MemoryBlockOptions {
    projectId: string;
    sessionId?: string | null;
    branchId?: string;
    maxTokens: number;
    maxRecords: number;
    minImportance?: number;
    includeCategories?: string[];
    /** Latest task/prompt text; enables deterministic task-relevant auto-retrieval. */
    queryText?: string;
    files?: string[];
    errorText?: string;
    taskId?: string;
    /** Max auto-retrieved records added ahead of importance-ranked ones (0 disables). */
    autoRetrieveLimit?: number;
    /** "focused" (default) keeps only the current task chain; "all" restores the full-list selection. */
    taskSelection?: TaskSelectionMode;
    /** Focused mode: max non-task records injected when no current task chain is found (default 5; 0 disables). */
    focusedFallbackRecords?: number;
    now?: number;
}
export interface MemoryBlock {
    /** Deterministic text, stable across calls while memory content is unchanged. */
    text: string;
    tokens: number;
    recordIds: string[];
    /** Hash over the selected record versions; changes only when memory changes. */
    versionHash: string;
    /** True when protected pinned records alone exceed maxTokens (never silently truncated). */
    overflow: boolean;
}
export interface AutoRetrievalInput {
    projectId: string;
    sessionId?: string | null;
    branchId?: string;
    queryText: string;
    files?: string[];
    errorText?: string;
    taskId?: string;
    limit?: number;
    /** "focused" limits the structural pass to pinned/focused records; keyword search still applies. */
    taskSelection?: TaskSelectionMode;
    /** Record ids already selected as the focused task chain (pinned/current/linked/goals/guardrails). */
    focusedIds?: string[];
}
export interface TrustContext {
    actor: "model" | "user" | "system" | "tool" | "adapter";
    /** Journal lookup used to validate provenance claims. */
    messageExists?: (messageId: string) => {
        role: string;
    } | undefined;
}
export type { MemoryScope, TaskSelectionMode, TrustLevel };
