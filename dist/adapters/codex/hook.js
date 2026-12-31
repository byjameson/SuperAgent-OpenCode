#!/usr/bin/env node
/**
 * Codex lifecycle hook entrypoint. Reads one JSON event from stdin, runs the
 * matching adapter handler, and prints the JSON hook output (if any) to stdout.
 * Errors are fail-open: exit 0 with no output so the Codex session continues.
 */
import { handleCodexHook } from "./index.js";
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
    input += chunk;
});
process.stdin.on("end", () => {
    try {
        const event = input.trim() ? JSON.parse(input) : {};
        const result = handleCodexHook(event, process.env);
        if (result.warning && process.env.ADAPTIVE_MEMORY_DEBUG) {
            process.stderr.write(`[adaptive-memory-codex] ${result.warning.where}: ${result.warning.message}\n`);
        }
        if (result.output)
            process.stdout.write(`${JSON.stringify(result.output)}\n`);
        process.exitCode = 0;
    }
    catch (err) {
        if (process.env.ADAPTIVE_MEMORY_DEBUG)
            process.stderr.write(`[adaptive-memory-codex] hook error: ${String(err)}\n`);
        process.exitCode = 0;
    }
});
