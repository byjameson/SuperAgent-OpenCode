#!/usr/bin/env node
/**
 * Generates a DeepSeek Harness plugin package:
 *   node dist/adapters/deepseek-harness/install.js --out <dir> [--data-dir <dir>] [--config <file>] [--project-dir <dir>]
 * Then add the package to the DSH profile (or place it in
 * $DSH_HOME/profiles/node_modules/adaptive-memory-engine-dsh) and insert the
 * printed Cordis patch row into that profile's cordis.patch.yml:
 *   - insert:
 *       - id: adaptive-memory
 *         name: adaptive-memory-engine-dsh
 *         config:
 *           dataDir: "..."
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { writeDshPluginPackage } from "./plugin.ts";

const args = process.argv.slice(2);
const arg = (name: string, fallback?: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const out = arg("out");
if (!out) {
  console.error("usage: install --out <dir> [--data-dir <dir>] [--config <file>] [--project-dir <dir>] [--patch-out <file>]");
  process.exit(2);
}
const result = writeDshPluginPackage(out, {
  dataDir: arg("data-dir"),
  configPath: arg("config"),
  projectDir: arg("project-dir"),
});
const patchOut = arg("patch-out");
if (patchOut) writeFileSync(resolve(patchOut), result.cordisPatchYaml, "utf8");
console.log(`package: ${result.targetDir}`);
console.log(`package name: ${result.packageName}`);
console.log(`data dir: ${result.dataDir}`);
console.log("cordis.patch.yml entry:");
console.log(result.cordisPatchYaml.trimEnd());
