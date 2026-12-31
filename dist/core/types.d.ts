/**
 * Core domain types. This file must never import anything from OpenCode or any
 * other harness. The memory core is deterministic infrastructure only; all
 * semantic decisions are made by the main LLM through memory tools.
 */
export declare const KNOWN_CATEGORIES: readonly ["Goals", "Subgoals", "User Instructions", "Hard Constraints", "Forbidden Actions", "TODO", "In Progress", "Completed Tasks", "Next Steps", "Pending Requests", "Technical Decisions", "Architecture", "Bugs", "Resolved Bugs", "Failed Attempts", "Successful Attempts", "Blockers", "Dependencies", "File References", "Code References", "Test Results", "Environment Information", "Configuration", "User Preferences", "Known Facts", "Hypotheses", "Open Questions", "Warnings", "Lessons Learned", "Superseded Information", "Verification Requirements", "Memory Inconsistencies", "Memory Repairs"];
export type KnownCategory = (typeof KNOWN_CATEGORIES)[number];
/** Categories are open-ended; the main model may create new ones. */
export type MemoryCategory = KnownCategory | (string & {});
export type TrustLevel = "system" | "developer" | "user" | "project" | "tool" | "model" | "external" | "retrieved";
export type MemoryStatus = "active" | "invalidated" | "superseded" | "archived" | "unresolved";
export type VerificationStatus = "unverified" | "verified" | "stale" | "disputed";
export type MemoryScope = "session" | "project" | "global";
/**
 * Memory block selection strategy:
 *  - "all": prior behaviour (pinned -> auto-retrieval -> all Goals/Subgoals -> importance/trust fill)
 *  - "focused": pinned -> current task + linked records (taskId/relatedIds/fileRefs) ->
 *    Goals -> trusted guardrails -> auto-retrieval keyword hits; unrelated tasks/records stay out
 */
export type TaskSelectionMode = "all" | "focused";
export interface MemoryRecord {
    id: string;
    projectId: string;
    sessionId: string | null;
    scope: MemoryScope;
    branchId: string;
    category: MemoryCategory;
    content: string;
    contentHash: string;
    sourceMessageId: string | null;
    sourceRef: string | null;
    importance: number;
    confidence: number;
    trust: TrustLevel;
    status: MemoryStatus;
    taskId: string | null;
    relatedIds: string[];
    pinned: boolean;
    verification: VerificationStatus;
    version: number;
    createdAt: number;
    updatedAt: number;
    lastUsedAt: number | null;
    useCount: number;
    supersededBy: string | null;
    invalidatedReason: string | null;
    originSessionId: string | null;
    originSeq: number | null;
    fileRefs: string[];
}
export interface MemoryWriteInput {
    id?: string;
    projectId: string;
    sessionId?: string | null;
    scope?: MemoryScope;
    branchId?: string;
    category: string;
    content: string;
    sourceMessageId?: string | null;
    sourceRef?: string | null;
    importance?: number;
    confidence?: number;
    trust?: TrustLevel;
    status?: MemoryStatus;
    taskId?: string | null;
    relatedIds?: string[];
    pinned?: boolean;
    verification?: VerificationStatus;
    originSeq?: number | null;
    fileRefs?: string[];
    /** When true, an existing active record with identical content hash is returned instead of duplicated. */
    dedupe?: boolean;
}
export interface MemoryUpdatePatch {
    category?: string;
    content?: string;
    sourceMessageId?: string | null;
    sourceRef?: string | null;
    importance?: number;
    confidence?: number;
    trust?: TrustLevel;
    status?: MemoryStatus;
    taskId?: string | null;
    relatedIds?: string[];
    pinned?: boolean;
    verification?: VerificationStatus;
    supersededBy?: string | null;
    invalidatedReason?: string | null;
    fileRefs?: string[];
}
export interface MemorySearchFilter {
    projectId?: string;
    sessionId?: string | null;
    branchId?: string;
    scope?: MemoryScope;
    categories?: string[];
    statuses?: MemoryStatus[];
    pinnedOnly?: boolean;
    includeArchived?: boolean;
    trust?: TrustLevel[];
    taskId?: string;
    fileRef?: string;
    relatedTo?: string;
}
export interface MemorySearchResult {
    record: MemoryRecord;
    score: number;
    matchedBy: "fts" | "like" | "metadata";
}
export type MessageState = "received" | "queued" | "in_flight" | "provider_accepted" | "processed" | "failed" | "cancelled" | "delivery_unknown";
export type DeliveryMode = "steer" | "queue";
export interface JournalInput {
    messageId: string;
    sessionId: string;
    projectId?: string;
    role?: string;
    content: string;
    attachments?: unknown[];
    metadata?: Record<string, unknown>;
    delivery?: DeliveryMode;
    receivedAt?: number;
}
export interface JournalMessage {
    messageId: string;
    sessionId: string;
    projectId: string;
    seq: number;
    role: string;
    content: string;
    attachments: unknown[];
    metadata: Record<string, unknown>;
    delivery: DeliveryMode;
    state: MessageState;
    retryCount: number;
    requestRef: string | null;
    error: string | null;
    receivedAt: number;
    updatedAt: number;
    deliveredAt: number | null;
}
export interface ToolOutputRecord {
    id: string;
    sessionId: string;
    projectId: string;
    tool: string;
    callId: string | null;
    messageId: string | null;
    content: string;
    contentHash: string;
    summary: string;
    exitCode: number | null;
    bytes: number;
    createdAt: number;
}
export interface ArchivedMessage {
    messageId: string;
    sessionId: string;
    projectId: string;
    role: string;
    contentJson: string;
    text: string;
    contentHash: string;
    createdAt: number;
}
export interface MemoryIssue {
    id: string;
    projectId: string;
    memoryId: string | null;
    kind: string;
    detail: string;
    status: "open" | "resolved" | "unresolved";
    createdAt: number;
    resolvedAt: number | null;
    resolution: string | null;
}
export interface CheckpointRecord {
    id: string;
    sessionId: string;
    projectId: string;
    branchId: string;
    messageId: string | null;
    seq: number | null;
    label: string;
    createdAt: number;
    memorySnapshot: unknown;
}
export interface TokenUsageLike {
    input: number;
    output: number;
    reasoning?: number;
    cacheRead?: number;
    cacheWrite?: number;
}
export interface ModelPricing {
    /** Currency label, default "USD". Purely informational. */
    currency?: string;
    inputPerMillion: number;
    /** Price of tokens served from provider cache. Falls back to inputPerMillion when absent. */
    cachedInputPerMillion?: number;
    /** Price of tokens written to provider cache. Falls back to inputPerMillion when absent. */
    cacheWritePerMillion?: number;
    outputPerMillion: number;
}
export interface ContextMessageLike {
    /** Harness message id when available. */
    id?: string;
    role: "system" | "user" | "assistant" | "tool" | string;
    /** Estimated token count for this message. */
    tokens: number;
    text?: string;
    /** Journal message id when this is a user message known to the journal. */
    journalMessageId?: string;
    /** True when the message is part of an assistant tool-call block or its result. */
    protocolGroup?: string;
    hasToolCalls?: boolean;
    isToolResult?: boolean;
    /**
     * True for user-role synthetic background/subagent result messages
     * (`<background-result ...>`); archived originals can be compressed into an
     * archive note when old, unlike real user instructions.
     */
    isBackgroundResult?: boolean;
    /** Tool name(s) that produced this tool result (e.g. ["read"], ["history"]). */
    toolNames?: string[];
    /** Tool output archive id if this tool result has already been archived. */
    archiveId?: string;
}
export interface PendingInjection {
    messageId: string;
    seq: number;
    content: string;
    attachments?: unknown[];
}
export interface CompiledContextPlan {
    budgetTokens: number;
    budgetReason: string;
    estimatedTokensBefore: number;
    estimatedTokensAfter: number;
    keepMessageIds: string[];
    dropMessageIds: string[];
    compressMessageIds: string[];
    injectedPending: PendingInjection[];
    memoryBlockText: string;
    memoryBlockTokens: number;
    memoryBlockVersionHash: string;
    prefixStable: boolean;
    removedSystemTokens: number;
    removedSystemSources: string[];
    compressedTokensSaved: number;
    overBudget: boolean;
    notes: string[];
}
export interface SystemPartLike {
    text: string;
    metadata?: Record<string, unknown> | undefined;
    cache?: unknown;
}
