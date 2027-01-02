import { type ToolResult } from "../../core/tools-service.ts";
export declare const CODEX_ADAPTER_ID = "superagent-codex";
export declare const CODEX_ADAPTER_VERSION = "0.1.0";
export declare function negotiateMcpProtocolVersion(requested: unknown): string;
export declare const CODEX_SESSION_META_KEY = "codex_session_context";
export declare function codexProjectId(projectDir: string): string;
export declare function buildCodexMemoryContext(blockText: string): string;
export interface CodexHookWarning {
    where: string;
    message: string;
}
export interface CodexHookResult {
    /** JSON object to print on stdout (undefined = no output). */
    output?: Record<string, unknown>;
    /** Non-fatal diagnostics for tests/debugging; never printed on stdout. */
    warning?: CodexHookWarning;
}
/**
 * Handles one Codex lifecycle hook event. The process is expected to read the
 * JSON event from stdin (see hook.ts) and print the returned `output` as JSON.
 */
export declare function handleCodexHook(rawEvent: unknown, env?: NodeJS.ProcessEnv): CodexHookResult;
export interface CodexMcpResponse {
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
export declare function createCodexMcpServer(env?: NodeJS.ProcessEnv): {
    handle: (message: unknown) => CodexMcpResponse | null;
    close: () => void;
    executeTool: (name: string, input: unknown) => ToolResult;
};
