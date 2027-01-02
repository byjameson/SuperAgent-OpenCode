import { type ToolResult } from "../../core/tools-service.ts";
export declare const CLAUDE_ADAPTER_ID = "superagent-claude";
export declare const CLAUDE_ADAPTER_VERSION = "0.1.0";
export declare function negotiateMcpProtocolVersion(requested: unknown): string;
export declare const CLAUDE_SESSION_META_KEY = "claude_session_context";
export declare function claudeProjectId(projectDir: string): string;
export declare function buildClaudeMemoryContext(blockText: string): string;
export interface ClaudeHookWarning {
    where: string;
    message: string;
}
export interface ClaudeHookResult {
    /** JSON object to print on stdout (undefined = no output). */
    output?: Record<string, unknown>;
    /** Plain-text stdout (used by PreCompact as instructions for the compaction summary). */
    stdout?: string;
    /** Non-fatal diagnostics for tests/debugging; never printed on stdout. */
    warning?: ClaudeHookWarning;
}
/**
 * Handles one Claude lifecycle hook event. The process is expected to read the
 * JSON event from stdin (see hook.ts) and print the returned `output` as JSON
 * (or `stdout` as plain text for PreCompact).
 */
export declare function handleClaudeHook(rawEvent: unknown, env?: NodeJS.ProcessEnv): ClaudeHookResult;
export interface ClaudeMcpResponse {
    jsonrpc: "2.0";
    id: string | number | null;
    result?: unknown;
    error?: {
        code: number;
        message: string;
    };
}
/**
 * Pure-ish MCP JSON-RPC request handler. `engine` is opened lazily for the
 * lifetime of the stdio server; `close()` releases it.
 */
export declare function createClaudeMcpServer(env?: NodeJS.ProcessEnv): {
    handle: (message: unknown) => ClaudeMcpResponse | null;
    close: () => void;
    executeTool: (name: string, input: unknown) => ToolResult;
};
