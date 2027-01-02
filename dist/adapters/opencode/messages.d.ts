import type { CompiledContextPlan, ContextMessageLike, EngineConfig, PendingInjection, TokenUsageLike } from "../../core/index.ts";
export interface OcPart {
    type: string;
    [key: string]: unknown;
}
/** Structural shape of a message passed to OpenCode's session `context` hook. */
export interface OcMessage {
    id?: string;
    role?: string;
    content?: unknown;
    metadata?: Record<string, unknown>;
    [key: string]: unknown;
}
export type AnalyzedKind = "user" | "assistant" | "tool" | "other";
export interface AnalyzedMessage extends ContextMessageLike {
    index: number;
    id: string;
    kind: AnalyzedKind;
    role: string;
    tokens: number;
    text: string;
    toolCallIds: string[];
    toolResultCallIds: string[];
    errorText?: string;
    archiveId?: string;
    protocolGroup?: string;
    original: OcMessage;
}
export declare function partsOf(message: OcMessage): OcPart[];
export declare function messageRole(message: OcMessage): string;
/**
 * Extracts the model-visible text of a `tool-result` part payload
 * (`{type: "text"|"json"|"error"|"content", value}`).
 */
export declare function extractResultValue(result: unknown): {
    text: string;
    isError: boolean;
};
/** Extracts plain text from an OpenCode tool result object (`{output?, content?, metadata?}`). */
export declare function toolResultToText(result: unknown): string;
/** Deterministic archive id for a tool call (session-scoped to avoid call-id reuse collisions). */
export declare function toolOutputArchiveId(sessionId: string, callId: string): string;
/** Synthetic user-role background/subagent results injected by the host. */
export declare function isBackgroundResultText(text: string): boolean;
/** Deterministic archive id for the combined output of a multi-result tool message. */
export declare function combinedToolOutputArchiveId(sessionId: string, messageKey: string): string;
export declare function syntheticToolMessageId(callIds: string[], index: number): string;
/**
 * Converts OpenCode request messages into the core's harness-independent
 * `ContextMessageLike` shape, tracking protocol groups so an assistant
 * tool-call message and its tool results are always dropped together.
 */
export declare function analyzeMessages(messages: OcMessage[], opts?: {
    sessionId?: string;
}): AnalyzedMessage[];
/**
 * Applies a compiled context plan to a copy of the request messages:
 *  - dropped messages are removed (whole protocol groups at a time)
 *  - compressed tool results keep their tool-result part structure and ids,
 *    only their payload is replaced by a short archive note so provider
 *    tool-call/tool-result protocol pairing stays intact.
 */
export declare function applyPlanToMessages(messages: OcMessage[], analyzed: AnalyzedMessage[], plan: CompiledContextPlan, cfg: EngineConfig): OcMessage[];
export declare function pendingToOcMessages(pending: PendingInjection[]): OcMessage[];
/**
 * Appends `text` as an extra text part on the last user message. The memory
 * block is injected here (not into the system prompt) so the system prompt and
 * older history stay byte-stable for provider prompt caching.
 */
/**
 * Legacy helper: appends text as an extra part of the last user message. The adapter
 * now sends the memory block as a trailing user-role message instead (see
 * `buildMemoryInjectionText` usage in index.ts) so the real user message stays
 * byte-identical across requests and the prefix cache stays warm. Kept exported for
 * callers/tests that explicitly want in-place appending.
 */
export declare function appendTextToLastUserMessage(messages: OcMessage[], text: string): boolean;
export declare const MEMORY_USAGE_HINT = "Keep `memory` current (update/merge, never duplicate; maintain Goals/Subgoals and task progress; supersede/invalidate/archive obsolete, contradictory, or nonsense records instead of keeping them active). If a task is interrupted/paused, keep it as `In Progress` with its `task_id` so it can be resumed later. Use `memory_search` for records not shown, and `history` for original messages/archived tool output.";
export declare const LATE_ATTACH_BOOTSTRAP_HINT = "Late-attach bootstrap (one time): this session already had earlier conversation history before memory tracking started and has no Goals/In Progress memory yet. Review the existing conversation (use history search/retrieve if details are needed) and save the current goal(s) as category:\"Goals\", the active task as category:\"In Progress\" with task_id, and durable constraints/decisions via the memory tool. Do not redo completed work or duplicate existing memory.";
export declare const EMPTY_MEMORY_ONBOARDING_HINT = "Task continuity (one time): no structured memory exists yet for this session. If a task is ongoing, persist the current `Goals` and active task as `In Progress` with a stable `task_id` via the memory tool. When the user interrupts or switches tasks, keep the paused task as `In Progress` with its `task_id` so it can be resumed later (use `history` if earlier details were archived).";
export declare function buildMemoryInjectionText(blockText: string, extraInstruction?: string): string;
/** Extracts candidate file paths from a tool call input (best-effort, bounded). */
export declare function extractFilePathsFromInput(input: unknown): string[];
export interface CumulativeUsage {
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
    cost: number;
}
export declare function normalizeCumulativeUsage(raw: {
    tokens?: unknown;
    cost?: unknown;
} | undefined): CumulativeUsage;
export interface UsageDelta {
    usage: TokenUsageLike;
    costDelta: number;
    changed: boolean;
    cumulative: CumulativeUsage;
}
/**
 * OpenCode's `session.usage.updated` payload is cumulative per session. This
 * tracker turns it into per-request deltas so each model call is recorded once.
 */
export declare class CumulativeUsageTracker {
    private readonly sessions;
    has(sessionId: string): boolean;
    /** Restores the cumulative baseline persisted by an earlier plugin process (avoids double counting across restarts). */
    seed(sessionId: string, cumulative: CumulativeUsage): void;
    update(sessionId: string, raw: {
        tokens?: unknown;
        cost?: unknown;
    } | undefined): UsageDelta;
    reset(sessionId?: string): void;
}
