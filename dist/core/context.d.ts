import type { EngineConfig } from "./config.ts";
import type { CompiledContextPlan, ContextMessageLike, PendingInjection } from "./types.ts";
export interface CompileContextInput {
    sessionId: string;
    projectId: string;
    system: Array<{
        text: string;
    }>;
    messages: ContextMessageLike[];
    memoryBlock: {
        text: string;
        tokens: number;
        versionHash: string;
    };
    /** Pending accepted user messages that are NOT already in `messages`. */
    pending: PendingInjection[];
    budgetTokens: number;
    budgetReason: string;
    config: EngineConfig;
    removedSystemTokens: number;
    removedSystemSources: string[];
    /** Coverage check: can this dropped message be recovered from the archive? */
    isArchived?: (messageId: string) => boolean;
    /**
     * Message ids that were already compressed on an earlier request of this session.
     * Compression must be monotonic: un-compressing an old message rewrites the prompt
     * prefix and invalidates the provider prompt cache for every following request.
     */
    stickyCompressedIds?: readonly string[];
    /**
     * Id of the newest message dropped on an earlier request of this session. Previously dropped
     * archived groups stay dropped while the request fits, keeping the kept prompt prefix stable
     * so the provider prompt cache keeps hitting between drop batches.
     */
    stickyDropWatermarkId?: string;
    notes?: string[];
    now?: number;
}
/**
 * True when a tool result came from a tool listed in `context.protectedToolOutputs`
 * (default: ["history"]). These results are explicit on-demand archive reads; rewriting
 * them into archive notes causes the model to retrieve the same content again (observed
 * live as a retrieve -> recompress -> retrieve loop). They stay verbatim until their
 * protocol group is dropped by the normal budget watermark.
 */
export declare function isProtectedToolName(toolName: string, protectedTools: readonly string[]): boolean;
export declare function isProtectedToolResult(toolNames: readonly string[] | undefined, config: EngineConfig): boolean;
/**
 * Deterministic context compiler. It plans what to keep, compress or drop from
 * the outgoing request without touching persisted history. The adapter applies
 * this plan to the harness request.
 *
 * Safety invariants:
 *  - system messages are never dropped; user messages stay verbatim while keepAllUserMessages is on
 *  - messages newer than context.dropOldAssistantAfterMessages are never dropped
 *  - pending (accepted, not yet delivered) messages are always injected
 *  - a message without archive coverage is not dropped
 *  - a protocol group (assistant tool call + results) is dropped or kept together
 */
export declare function compileContext(input: CompileContextInput): CompiledContextPlan;
/** Applies the plan to a tool result text; used by adapters and tests. */
export declare function compressedToolResultText(preview: string, archiveId: string, originalTokens: number, config: EngineConfig): string;
/** Archive-note text for a compressed user-role `<background-result>` message; used by adapters and tests. */
export declare function compressedBackgroundResultText(preview: string, messageId: string, originalTokens: number, config: EngineConfig): string;
