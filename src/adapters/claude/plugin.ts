/**
 * Generates a Claude Code plugin + marketplace folder for SuperAgent.
 *
 * The generated folder is a self-contained Claude Code plugin root:
 *   .claude-plugin/plugin.json
 *   .claude-plugin/marketplace.json   (source "./", so the repo itself is the marketplace)
 *   .mcp.json                         (stdio MCP server using ${CLAUDE_PLUGIN_ROOT})
 *   hooks/hooks.json                  (SessionStart/UserPromptSubmit/PostToolUse/Stop/SessionEnd)
 *   skills/superagent-memory/SKILL.md
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CLAUDE_ADAPTER_VERSION } from "./index.ts";
import { SUPERAGENT_ICON_PNG_BASE64 } from "./icon-asset.ts";

export const CLAUDE_PLUGIN_NAME = "superagent";
export const CLAUDE_MARKETPLACE_NAME = "superagent-marketplace";

export interface ClaudePluginOptions {
  version?: string;
  dataDir?: string;
  configPath?: string;
}

function writeNoBom(path: string, content: string): void {
  writeFileSync(path, content, { encoding: "utf8" });
}

export function writeClaudePlugin(rootDir: string, options: ClaudePluginOptions = {}): {
  rootDir: string;
  manifestPath: string;
  marketplacePath: string;
  mcpPath: string;
  hooksPath: string;
  iconPath: string;
  pluginName: string;
  marketplaceName: string;
} {
  const root = resolve(rootDir);
  const version = options.version ?? CLAUDE_ADAPTER_VERSION;
  const pluginMetaDir = join(root, ".claude-plugin");
  const hooksDir = join(root, "hooks");
  const skillDir = join(root, "skills", "superagent-memory");
  for (const dir of [pluginMetaDir, hooksDir, skillDir]) mkdirSync(dir, { recursive: true });

  const author = { name: "Gökhan Çava", email: "gokhancava@gmail.com", url: "https://github.com/byjameson" };
  const description = "SuperAgent for Claude Code: local-first structured memory, lossless archive, and memory/history tools.";
  const manifest = {
    name: CLAUDE_PLUGIN_NAME,
    displayName: "SuperAgent",
    version,
    description,
    author,
    homepage: "https://github.com/byjameson/SuperAgent-Claude#readme",
    repository: "https://github.com/byjameson/SuperAgent-Claude",
    license: "MIT",
    keywords: ["memory", "archive", "sqlite", "claude-code", "superagent"],
    icon: "./.claude-plugin/icon.png",
  };
  const marketplace = {
    name: CLAUDE_MARKETPLACE_NAME,
    description: "SuperAgent marketplace for Claude Code: local-first structured memory, lossless archive, and memory/history tools.",
    owner: author,
    plugins: [
      {
        name: CLAUDE_PLUGIN_NAME,
        source: "./",
        description,
        category: "Developer Tools",
        tags: ["memory", "archive", "sqlite", "context"],
      },
    ],
  };
  const env: Record<string, string> = {};
  if (options.dataDir) env.ADAPTIVE_MEMORY_DIR = resolve(options.dataDir);
  if (options.configPath) env.ADAPTIVE_MEMORY_CONFIG = resolve(options.configPath);
  const mcp = {
    mcpServers: {
      superagent: {
        command: "node",
        args: ["${CLAUDE_PLUGIN_ROOT}/dist/adapters/claude/mcp-server.js"],
        ...(Object.keys(env).length ? { env } : {}),
      },
    },
  };
  const hookCommand = 'node "${CLAUDE_PLUGIN_ROOT}/dist/adapters/claude/hook.js"';
  const hooks = {
    hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: hookCommand, timeout: 10 }] }],
      UserPromptSubmit: [{ hooks: [{ type: "command", command: hookCommand, timeout: 10 }] }],
      PreCompact: [{ hooks: [{ type: "command", command: hookCommand, timeout: 10 }] }],
      PostToolUse: [{ hooks: [{ type: "command", command: hookCommand, timeout: 10 }] }],
      Stop: [{ hooks: [{ type: "command", command: hookCommand, timeout: 10 }] }],
      SessionEnd: [{ hooks: [{ type: "command", command: hookCommand, timeout: 3 }] }],
    },
  };
  const skill = `---
name: superagent-memory
description: Use SuperAgent's local memory and lossless archive tools (memory, memory_search, history) to persist durable facts and recover archived details.
---

# SuperAgent memory

SuperAgent exposes three MCP tools in this plugin:

- \`memory\` — store and curate durable facts, decisions, constraints, tasks and failed attempts (insert/update/merge/invalidate/archive/supersede/retrieve).
- \`memory_search\` — full-text search over stored memory records.
- \`history\` — search and retrieve original archived messages and tool outputs losslessly.

Use \`memory\` to keep Goals, In Progress tasks (with a stable \`task_id\`), user constraints and key decisions current.
Use \`memory_search\` for records not already in the injected memory block, and \`history\` when an old tool output was compressed to an archive note.
Memory and archive data stay local in SQLite; no network calls or telemetry are made.
`;

  const iconPath = join(pluginMetaDir, "icon.png");
  writeFileSync(iconPath, Buffer.from(SUPERAGENT_ICON_PNG_BASE64, "base64"));
  writeNoBom(join(pluginMetaDir, "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeNoBom(join(pluginMetaDir, "marketplace.json"), `${JSON.stringify(marketplace, null, 2)}\n`);
  writeNoBom(join(root, ".mcp.json"), `${JSON.stringify(mcp, null, 2)}\n`);
  writeNoBom(join(hooksDir, "hooks.json"), `${JSON.stringify(hooks, null, 2)}\n`);
  writeNoBom(join(skillDir, "SKILL.md"), skill);

  return {
    rootDir: root,
    manifestPath: join(pluginMetaDir, "plugin.json"),
    marketplacePath: join(pluginMetaDir, "marketplace.json"),
    mcpPath: join(root, ".mcp.json"),
    hooksPath: join(hooksDir, "hooks.json"),
    iconPath,
    pluginName: CLAUDE_PLUGIN_NAME,
    marketplaceName: CLAUDE_MARKETPLACE_NAME,
  };
}
