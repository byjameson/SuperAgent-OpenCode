#!/usr/bin/env node
/**
 * Generates a local Codex plugin + marketplace:
 *   node dist/adapters/codex/install.js --out <dir> [--data-dir <dir>] [--config <file>]
 * Then:
 *   codex plugin marketplace add <dir>
 *   codex plugin add superagent@adaptive-local
 *   (restart Codex; review/trust the plugin hooks, or use --dangerously-bypass-hook-trust for automation)
 */
import { writeCodexMarketplace } from "./plugin.ts";

const args = process.argv.slice(2);
const arg = (name: string, fallback?: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};

const out = arg("out");
if (!out) {
  console.error("usage: install --out <dir> [--data-dir <dir>] [--config <file>] [--node <node.exe>] [--hook-node <command>]");
  process.exit(2);
}
const result = writeCodexMarketplace(out, {
  dataDir: arg("data-dir"),
  configPath: arg("config"),
  nodePath: arg("node"),
  hookNodeCommand: arg("hook-node"),
});
console.log(`marketplace: ${result.marketplacePath}`);
console.log(`plugin: ${result.pluginDir}`);
console.log(`plugin id: ${result.pluginName}@${result.marketplaceName}`);
console.log(`next: codex plugin marketplace add "${result.rootDir}"`);
console.log(`      codex plugin add ${result.pluginName}@${result.marketplaceName}`);
