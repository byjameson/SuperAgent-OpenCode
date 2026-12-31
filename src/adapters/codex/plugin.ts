/**
 * Generates a local Codex plugin + marketplace folder for the memory engine.
 *
 * The generated folder contains:
 *   .agents/plugins/marketplace.json
 *   plugins/superagent/.codex-plugin/plugin.json
 *   plugins/superagent/.mcp.json
 *   plugins/superagent/hooks/hooks.json
 *
 * Hook/MCP entries point at the built (or directly executed TypeScript) sibling
 * scripts of this module, so run `npm run build` before installing into Codex.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CODEX_ADAPTER_ID, CODEX_ADAPTER_VERSION } from "./index.ts";
import { SUPERAGENT_ICON_PNG_BASE64 } from "./icon-asset.ts";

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

const PLUGIN_NAME = "superagent";
const MARKETPLACE_NAME = "adaptive-local";

function siblingScript(name: string): string {
  const self = fileURLToPath(import.meta.url);
  return join(dirname(self), `${name}${extname(self) === ".ts" ? ".ts" : ".js"}`);
}

function quoteCommandPart(value: string): string {
  if (/^[A-Za-z0-9_./:\\-]+$/.test(value) && !/\s/.test(value)) return value;
  return `"${value.replace(/"/g, '\\"')}"`;
}

function writeNoBom(path: string, content: string): void {
  writeFileSync(path, content, { encoding: "utf8" });
}

export function codexPluginConfig(options: CodexPluginOptions = {}): {
  nodePath: string;
  hookEntry: string;
  mcpEntry: string;
  dataDir: string;
  configPath?: string;
} {
  const dataDir = resolve(options.dataDir ?? process.env.ADAPTIVE_MEMORY_DIR ?? process.env.SUPERAGENT_DIR ?? join(process.cwd(), ".superagent"));
  const configPath = options.configPath ?? process.env.ADAPTIVE_MEMORY_CONFIG;
  return {
    nodePath: resolve(options.nodePath ?? process.execPath),
    hookEntry: resolve(options.hookEntry ?? siblingScript("hook")),
    mcpEntry: resolve(options.mcpEntry ?? siblingScript("mcp-server")),
    dataDir,
    configPath: configPath ? resolve(configPath) : undefined,
  };
}

/** Writes marketplace + plugin files under `rootDir`; returns the plugin and marketplace paths. */
export function writeCodexMarketplace(rootDir: string, options: CodexPluginOptions = {}): {
  rootDir: string;
  marketplacePath: string;
  pluginDir: string;
  pluginName: string;
  marketplaceName: string;
} {
  const root = resolve(rootDir);
  const cfg = codexPluginConfig(options);
  const pluginDir = join(root, "plugins", PLUGIN_NAME);
  const marketplaceDir = join(root, ".agents", "plugins");
  const pluginMetaDir = join(pluginDir, ".codex-plugin");
  const hooksDir = join(pluginDir, "hooks");
  const assetsDir = join(pluginDir, "assets");
  for (const dir of [marketplaceDir, pluginMetaDir, hooksDir, assetsDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(assetsDir, "icon.png"), Buffer.from(SUPERAGENT_ICON_PNG_BASE64, "base64"));

  const env: Record<string, string> = { ADAPTIVE_MEMORY_DIR: cfg.dataDir };
  if (cfg.configPath) env.ADAPTIVE_MEMORY_CONFIG = cfg.configPath;

  const marketplace = {
    name: MARKETPLACE_NAME,
    interface: { displayName: "SuperAgent (Local)" },
    plugins: [
      {
        name: PLUGIN_NAME,
        source: { source: "local", path: `./plugins/${PLUGIN_NAME}` },
        policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
        category: "Developer Tools",
      },
    ],
  };
  const manifest = {
    name: PLUGIN_NAME,
    version: CODEX_ADAPTER_VERSION,
    description: "SuperAgent for Codex: lossless archive, structured SQLite memory and memory/history tools.",
    author: { name: "Gökhan Çava" },
    license: "MIT",
    mcpServers: "./.mcp.json",
    hooks: "./hooks/hooks.json",
    interface: {
      displayName: "SuperAgent",
      shortDescription: "Persistent memory and lossless archive for Codex sessions",
      longDescription:
        "Adds workspace-scoped memory tools (memory, memory_search, history) and Codex lifecycle hooks that journal prompts, inject a small memory block and archive tool outputs losslessly.",
      developerName: "Gökhan Çava",
      category: "Developer Tools",
      capabilities: ["Read", "Write"],
      brandColor: "#2563EB",
      composerIcon: "./assets/icon.png",
      logo: "./assets/icon.png",
    },
  };
  const mcp = {
    mcpServers: {
      adaptive_memory: {
        command: cfg.nodePath,
        args: [cfg.mcpEntry],
        env,
        startup_timeout_sec: 20,
        tool_timeout_sec: 60,
      },
    },
  };
  // Codex hook commands inherit the Codex process environment (not .mcp.json env), so
  // generate a tiny wrapper that pins ADAPTIVE_MEMORY_DIR/CONFIG to the same data dir.
  const wrapperPath = join(hooksDir, "codex-hook.mjs");
  const hookModuleUrl = pathToFileURL(cfg.hookEntry).href;
  const wrapperLines = [
    "// Generated by SuperAgent. Runs the Codex hook with the plugin data dir.",
    `process.env.ADAPTIVE_MEMORY_DIR = ${JSON.stringify(cfg.dataDir)};`,
    ...(cfg.configPath ? [`process.env.ADAPTIVE_MEMORY_CONFIG = ${JSON.stringify(cfg.configPath)};`] : []),
    `await import(${JSON.stringify(hookModuleUrl)});`,
    "",
  ];
  writeNoBom(wrapperPath, wrapperLines.join("\n"));
  // Codex on Windows could not launch `"C:\Program Files\nodejs\node.exe" ...` as a hook
  // command string; `node "<wrapper>"` works when Node is on PATH (required by Codex hooks).
  const hookCommand = `${quoteCommandPart(options.hookNodeCommand ?? "node")} ${quoteCommandPart(wrapperPath)}`;
  const hooks = {
    hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: hookCommand, timeout: 10, additionalContextLimit: 4000 }] }],
      UserPromptSubmit: [{ hooks: [{ type: "command", command: hookCommand, timeout: 10, additionalContextLimit: 4000 }] }],
      PreCompact: [{ hooks: [{ type: "command", command: hookCommand, timeout: 10 }] }],
      PostCompact: [{ hooks: [{ type: "command", command: hookCommand, timeout: 10 }] }],
      PostToolUse: [{ hooks: [{ type: "command", command: hookCommand, timeout: 10 }] }],
      Stop: [{ hooks: [{ type: "command", command: hookCommand, timeout: 10 }] }],
      SessionEnd: [{ hooks: [{ type: "command", command: hookCommand, timeout: 3 }] }],
    },
  };

  writeNoBom(join(marketplaceDir, "marketplace.json"), `${JSON.stringify(marketplace, null, 2)}\n`);
  writeNoBom(join(pluginMetaDir, "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeNoBom(join(pluginDir, ".mcp.json"), `${JSON.stringify(mcp, null, 2)}\n`);
  writeNoBom(join(hooksDir, "hooks.json"), `${JSON.stringify(hooks, null, 2)}\n`);

  return {
    rootDir: root,
    marketplacePath: join(marketplaceDir, "marketplace.json"),
    pluginDir,
    pluginName: PLUGIN_NAME,
    marketplaceName: MARKETPLACE_NAME,
  };
}

export { CODEX_ADAPTER_ID, CODEX_ADAPTER_VERSION };
