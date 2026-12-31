#!/usr/bin/env node
/**
 * Claude lifecycle hook entrypoint. Reads one JSON event from stdin, runs the
 * matching adapter handler, and prints the JSON hook output (if any) to stdout.
 * Errors are fail-open: exit 0 with no output so the Claude session continues.
 */
import { handleClaudeHook } from "./index.js";
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
    input += chunk;
});
process.stdin.on("end", () => {
    try {
        const event = input.trim() ? JSON.parse(input) : {};
        const result = handleClaudeHook(event, process.env);
        if (result.warning && process.env.ADAPTIVE_MEMORY_DEBUG) {
            process.stderr.write(`[superagent-claude] ${result.warning.where}: ${result.warning.message}\n`);
        }
        if (typeof result.stdout === "string" && result.stdout.length > 0)
            process.stdout.write(result.stdout.endsWith("\n") ? result.stdout : `${result.stdout}\n`);
        else if (result.output)
            process.stdout.write(`${JSON.stringify(result.output)}\n`);
        process.exitCode = 0;
    }
    catch (err) {
        if (process.env.ADAPTIVE_MEMORY_DEBUG)
            process.stderr.write(`[superagent-claude] hook error: ${String(err)}\n`);
        process.exitCode = 0;
    }
});
