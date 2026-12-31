#!/usr/bin/env node
/**
 * One-command installer for SuperAgent-OpenCode.
 * Usage: npx superagent-opencode [--opencode <path>] [--git]
 */
import { spawnSync } from "node:child_process";

const quoteArg = (value) => (/[\s"]/u.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value);
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("Usage: npx superagent-opencode [--opencode <path>] [--git]");
  console.log("Runs: opencode plugin add superagent-opencode (or github:byjameson/SuperAgent-OpenCode with --git)");
  process.exit(0);
}
const idx = args.indexOf("--opencode");
const opencodeBin = (idx >= 0 && args[idx + 1]) || process.env.OPENCODE_BIN || "opencode";
const target = args.includes("--git") ? "github:byjameson/SuperAgent-OpenCode" : "superagent-opencode";
const r = spawnSync([quoteArg(opencodeBin), "plugin", "add", quoteArg(target)].join(" "), {
  stdio: "inherit",
  shell: true,
});
if ((r.status ?? 1) !== 0) {
  console.error("SuperAgent-OpenCode install failed. Ensure OpenCode is on PATH (or pass --opencode <path>).");
  process.exit(r.status ?? 1);
}
console.log("SuperAgent-OpenCode installed. Restart OpenCode.");
