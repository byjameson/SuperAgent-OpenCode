#!/usr/bin/env node
/**
 * One-command installer for SuperAgent-OpenCode.
 * Usage: npx superagent-opencode [--opencode <path>] [--git]
 */
import { spawnSync } from "node:child_process";

function runCommand(command, commandArgs) {
  const useCmd =
    process.platform === "win32" &&
    (/\.(cmd|bat)$/i.test(command) || (!/[\\/]/.test(command) && !/\.[A-Za-z0-9]+$/.test(command)));
  if (useCmd) {
    const quote = (value) => `"${String(value).replace(/"/g, '""').replace(/%/g, "%%")}"`;
    const line = `"${[command, ...commandArgs].map(quote).join(" ")}"`;
    return spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", line], {
      stdio: "inherit",
      windowsVerbatimArguments: true,
    });
  }
  return spawnSync(command, commandArgs, { stdio: "inherit" });
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("Usage: npx superagent-opencode [--opencode <path>] [--git]");
  console.log("Runs: opencode plugin add superagent-opencode (or github:byjameson/SuperAgent-OpenCode with --git)");
  process.exit(0);
}
const idx = args.indexOf("--opencode");
const opencodeBin = (idx >= 0 && args[idx + 1]) || process.env.OPENCODE_BIN || "opencode";
const target = args.includes("--git") ? "github:byjameson/SuperAgent-OpenCode" : "superagent-opencode";
const r = runCommand(opencodeBin, ["plugin", "add", target]);
if ((r.status ?? 1) !== 0) {
  console.error("SuperAgent-OpenCode install failed. Ensure OpenCode is on PATH (or pass --opencode <path>).");
  process.exit(r.status ?? 1);
}
console.log("SuperAgent-OpenCode installed. Restart OpenCode.");
