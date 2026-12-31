import type { MemoryBlock, MemoryBlockOptions } from "./memory-types.ts";
import { type MemoryStore } from "./memory.ts";
import type { MemoryRecord, MemorySearchFilter, MemorySearchResult, TaskSelectionMode } from "./types.ts";
export interface AutoRetrievalOptions {
    projectId: string;
    sessionId?: string | null;
    branchId?: string;
    queryText: string;
    files?: string[];
    errorText?: string;
    taskId?: string;
    limit?: number;
    /** "focused" structurally includes only pinned + already-selected focused ids; keyword search still applies. */
    taskSelection?: TaskSelectionMode;
    focusedIds?: string[];
}
export interface AutoRetrievalResult {
    results: Array<{
        record: MemoryRecord;
        reason: string;
    }>;
    queryUsed: string;
}
/**
 * Deterministic retrieval engine (FTS5 + LIKE fallback + metadata + recency +
 * importance + task/file relationships). No embedding model or extra LLM call.
 */
export declare class RetrievalEngine {
    private readonly store;
    private readonly now;
    constructor(store: MemoryStore, options?: {
        now?: () => number;
    });
    search(query: string, filter: MemorySearchFilter, opts?: {
        limit?: number;
    }): MemorySearchResult[];
    retrieve(ids: string[], filter?: MemorySearchFilter): MemoryRecord[];
    /**
     * Builds the deterministic, cache-stable memory block injected into the
     * request. Pinned records are always included, even if they exceed the
     * configured token budget (overflow is flagged, never silently truncated).
     *
     * Selection order:
     *  - "focused" (default): pinned -> current task + linked records
     *    (taskId / relatedIds / shared fileRefs) -> active Goals -> trusted
     *    guardrail categories -> auto-retrieval keyword/file hits. Unrelated open
     *    tasks and unrelated high-importance records are left out (accessible via
     *    memory_search), so the block stays small when the task list grows.
     *  - "all": pinned -> auto-retrieval -> all Goals/Subgoals -> importance/trust fill.
     */
    buildMemoryBlock(opts: MemoryBlockOptions): MemoryBlock;
    /**
     * Automatic retrieval combining last user messages, active task fields,
     * files and error text. Deterministic: only FTS/metadata scoring.
     */
    autoRetrieve(opts: AutoRetrievalOptions): AutoRetrievalResult;
}
