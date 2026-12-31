import type { Db } from "./db.ts";
import type { ArchivedMessage, ToolOutputRecord } from "./types.ts";
export interface ArchiveToolOutputInput {
    id?: string;
    sessionId: string;
    projectId?: string;
    tool: string;
    callId?: string | null;
    messageId?: string | null;
    content: string;
    exitCode?: number | null;
    summary?: string;
    createdAt?: number;
}
export interface HistoryHit {
    kind: "message" | "tool_output";
    id: string;
    sessionId: string;
    projectId: string;
    label: string;
    snippet: string;
    score: number;
}
export declare function textFromContent(content: unknown): string;
/**
 * Lossless archive of raw conversation messages and tool outputs. Nothing here
 * is ever pruned automatically; it is the ground truth self-healing can inspect.
 */
export declare class ArchiveStore {
    private readonly db;
    private readonly now;
    private readonly redact;
    constructor(db: Db, options?: {
        now?: () => number;
        redact?: (text: string) => string;
    });
    archiveToolOutput(input: ArchiveToolOutputInput): ToolOutputRecord;
    getToolOutput(id: string): ToolOutputRecord | undefined;
    findToolOutputByCallId(sessionId: string, callId: string): ToolOutputRecord | undefined;
    /** Returns a line range of the original output. 1-based inclusive line numbers. */
    getToolOutputSlice(id: string, opts?: {
        lineStart?: number;
        lineEnd?: number;
        maxChars?: number;
    }): {
        record: ToolOutputRecord;
        text: string;
        totalLines: number;
        truncated: boolean;
    } | undefined;
    archiveMessage(input: {
        messageId: string;
        sessionId: string;
        projectId?: string;
        role: string;
        content?: unknown;
        text?: string;
    }): ArchivedMessage;
    getArchivedMessage(messageId: string): ArchivedMessage | undefined;
    /** Recent archived messages in chronological order (bounded snippets for compaction summaries). */
    recentArchivedMessages(sessionId: string, limit?: number): ArchivedMessage[];
    /** Recent archived tool outputs in chronological order (without loading full content). */
    recentToolOutputs(sessionId: string, limit?: number): Array<Omit<ToolOutputRecord, "content" | "contentHash">>;
    hasArchivedMessage(messageId: string): boolean;
    sessionMessageCount(sessionId: string): number;
    searchHistory(query: string, filter?: {
        projectId?: string;
        sessionId?: string;
        limit?: number;
    }): HistoryHit[];
    /**
     * Resolves an original source reference:
     *  - message:<id> or raw message id -> archived message or journal message
     *  - tool:<id> or out_<id> -> tool output
     */
    getSource(ref: string, projectId?: string): {
        kind: "message" | "tool_output";
        id: string;
        text: string;
        label: string;
    } | undefined;
}
