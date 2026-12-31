export declare const CLAUDE_PLUGIN_NAME = "superagent";
export declare const CLAUDE_MARKETPLACE_NAME = "superagent-marketplace";
export interface ClaudePluginOptions {
    version?: string;
    dataDir?: string;
    configPath?: string;
}
export declare function writeClaudePlugin(rootDir: string, options?: ClaudePluginOptions): {
    rootDir: string;
    manifestPath: string;
    marketplacePath: string;
    mcpPath: string;
    hooksPath: string;
    iconPath: string;
    pluginName: string;
    marketplaceName: string;
};
