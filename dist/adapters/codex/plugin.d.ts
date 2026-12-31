import { CODEX_ADAPTER_ID, CODEX_ADAPTER_VERSION } from "./index.ts";
export interface CodexPluginOptions {
    /** Where memory.db/config.json live for the plugin (ADAPTIVE_MEMORY_DIR). */
    dataDir?: string;
    /** Optional explicit config.json path (ADAPTIVE_MEMORY_CONFIG). */
    configPath?: string;
    /** Node executable used by the MCP server command (default: current process.execPath). */
    nodePath?: string;
    /** Node command token used in Codex hook command strings (default: "node" on PATH). */
    hookNodeCommand?: string;
    /** Hook script path override (default: sibling hook.ts/js). */
    hookEntry?: string;
    /** MCP server path override (default: sibling mcp-server.ts/js). */
    mcpEntry?: string;
}
export declare function codexPluginConfig(options?: CodexPluginOptions): {
    nodePath: string;
    hookEntry: string;
    mcpEntry: string;
    dataDir: string;
    configPath?: string;
};
/** Writes marketplace + plugin files under `rootDir`; returns the plugin and marketplace paths. */
export declare function writeCodexMarketplace(rootDir: string, options?: CodexPluginOptions): {
    rootDir: string;
    marketplacePath: string;
    pluginDir: string;
    pluginName: string;
    marketplaceName: string;
};
export { CODEX_ADAPTER_ID, CODEX_ADAPTER_VERSION };
