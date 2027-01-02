import type { MemoryEngine } from "./engine.ts";
import type { MemoryRecord } from "./types.ts";
export interface ToolCallContext {
    projectId: string;
    sessionId?: string | null;
    branchId?: string;
    agent?: string;
    /** Project root directory, used to resolve relative fileRefs and track their hashes. */
    projectDir?: string;
}
export interface ToolResult {
    content: string;
    isError?: boolean;
}
export declare function compactRecord(r: MemoryRecord, contentLimit?: number): Record<string, unknown>;
/**
 * Harness-independent implementation of the agent-driven memory tools.
 *
 * Tool consolidation (fewer tool schemas keep the cached prefix small):
 *  - `memory`        -> write/update/merge/invalidate/supersede/archive/retrieve/verify/repair (batch)
 *  - `memory_search` -> search/retrieve/list (metadata + FTS5, no extra LLM call)
 *  - `history`       -> history_search/history_retrieve/memory_get_source (raw archive access)
 */
export declare class MemoryToolService {
    private readonly engine;
    constructor(engine: MemoryEngine);
    private responseCapChars;
    private historyRetrieveCapChars;
    private sliceSourceText;
    private finish;
    memory(input: {
        ops?: unknown[];
    }, ctx: ToolCallContext): ToolResult;
    memorySearch(input: {
        query?: string;
        retrieve?: string[];
        categories?: string[];
        statuses?: string[];
        pinned_only?: boolean;
        include_archived?: boolean;
        limit?: number;
    }, ctx: ToolCallContext): ToolResult;
    history(input: {
        action?: "search" | "retrieve" | "source";
        query?: string;
        ref?: string;
        memory_id?: string;
        id?: string;
        session_scope?: "session" | "project";
        line_start?: number;
        line_end?: number;
        limit?: number;
    }, ctx: ToolCallContext): ToolResult;
}
export declare const MEMORY_TOOL_SCHEMAS: {
    readonly memory: {
        readonly name: "memory";
        readonly description: string;
        readonly inputSchema: {
            readonly type: "object";
            readonly properties: {
                readonly ops: {
                    readonly type: "array";
                    readonly maxItems: 50;
                    readonly items: {
                        readonly type: "object";
                        readonly properties: {
                            readonly op: {
                                readonly type: "string";
                            };
                        };
                        readonly required: readonly ["op"];
                        readonly additionalProperties: true;
                    };
                };
            };
            readonly required: readonly ["ops"];
            readonly additionalProperties: false;
        };
    };
    readonly memory_search: {
        readonly name: "memory_search";
        readonly description: "Search structured memory: query, retrieve:[ids], or neither to list; optional categories, statuses, pinned_only, include_archived, limit.";
        readonly inputSchema: {
            readonly type: "object";
            readonly properties: {
                readonly query: {
                    readonly type: "string";
                };
                readonly retrieve: {
                    readonly type: "array";
                    readonly items: {
                        readonly type: "string";
                    };
                };
                readonly categories: {
                    readonly type: "array";
                    readonly items: {
                        readonly type: "string";
                    };
                };
                readonly statuses: {
                    readonly type: "array";
                    readonly items: {
                        readonly type: "string";
                    };
                };
                readonly pinned_only: {
                    readonly type: "boolean";
                };
                readonly include_archived: {
                    readonly type: "boolean";
                };
                readonly limit: {
                    readonly type: "number";
                };
            };
            readonly additionalProperties: false;
        };
    };
    readonly history: {
        readonly name: "history";
        readonly description: "Lossless archive: action 'search' (query, session_scope?) | 'retrieve' (ref 'tool:<id>'|'message:<id>', line_start?, line_end?) | 'source' (memory_id).";
        readonly inputSchema: {
            readonly type: "object";
            readonly properties: {
                readonly action: {
                    readonly type: "string";
                    readonly enum: readonly ["search", "retrieve", "source"];
                };
                readonly query: {
                    readonly type: "string";
                };
                readonly ref: {
                    readonly type: "string";
                };
                readonly memory_id: {
                    readonly type: "string";
                };
                readonly id: {
                    readonly type: "string";
                };
                readonly session_scope: {
                    readonly type: "string";
                    readonly enum: readonly ["session", "project"];
                };
                readonly line_start: {
                    readonly type: "number";
                };
                readonly line_end: {
                    readonly type: "number";
                };
                readonly limit: {
                    readonly type: "number";
                };
            };
            readonly additionalProperties: false;
        };
    };
};
/**
 * Normalizes snake_case tool inputs (model-facing JSON schema) into the
 * camelCase shapes used by core APIs.
 */
export declare function normalizeMemoryOps(ops: unknown[]): Array<Record<string, unknown>>;
