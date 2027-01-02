import type { SqlValue } from "./db.ts";
export interface LoopGuardSettings {
    /** Detect repeated identical tool calls / assistant messages and add a non-destructive warning to the model context or tool result. */
    enabled: boolean;
    /** Number of identical tool calls within the recent window before a warning is emitted. */
    repeatedToolCalls: number;
    /** Number of identical consecutive assistant messages before a warning is emitted (OpenCode context hook). */
    repeatedAssistantMessages: number;
    /** Recent per-session signature window kept in the meta table. */
    windowSize: number;
}
export interface LoopGuardWarning {
    kind: "tool" | "assistant";
    count: number;
    label: string;
    text: string;
}
export interface LoopGuardDb {
    get<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T | undefined;
    run(sql: string, ...params: SqlValue[]): unknown;
}
/** Deterministic JSON for tool inputs (object key order does not affect identity). */
export declare function stableStringify(value: unknown): string;
export declare function stableLoopSignature(tool: string, input: unknown): string;
export declare function stableTextSignature(text: string): string;
export declare function formatLoopGuardWarning(w: Omit<LoopGuardWarning, "text">): string;
/** Find the most frequent signature at or above threshold in the trailing window. */
export declare function findRepeatedSignature(signatures: string[], threshold: number, windowSize: number): {
    signature: string;
    count: number;
} | null;
/**
 * Persistent, DB-backed loop guard state. Codex/Claude hooks are separate CLI
 * processes, so counts must survive process boundaries; OpenCode/DSH share the
 * same SQLite meta table and get persistence across restarts for free.
 */
export declare class LoopGuardStore {
    private readonly db;
    private readonly settings;
    constructor(db: LoopGuardDb, settings: LoopGuardSettings);
    private key;
    private record;
    recordToolCall(sessionId: string, tool: string, input: unknown): LoopGuardWarning | null;
    recordAssistantMessage(sessionId: string, text: string): LoopGuardWarning | null;
    clear(sessionId: string): void;
}
