#!/usr/bin/env node
/**
 * Generates a Claude Code plugin + marketplace folder:
 *   node dist/adapters/claude/install.js --out <dir> [--version 0.1.0]
 * Then install locally with:
 *   claude plugin marketplace add <dir>
 *   claude plugin install superagent@superagent-marketplace
 */
import { writeClaudePlugin } from "./plugin.ts";

const args = process.argv.slice(2);
const arg = (name: string, fallback?: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const out = arg("out");
if (!out) {
  console.error("usage: install --out <dir> [--version x.y.z]");
  process.exit(2);
}
const result = writeClaudePlugin(out, { version: arg("version") });
console.log(`plugin: ${result.rootDir}`);
console.log(`name: ${result.pluginName}@${result.marketplaceName}`);
console.log(`manifest: ${result.manifestPath}`);
console.log(`marketplace: ${result.marketplacePath}`);
