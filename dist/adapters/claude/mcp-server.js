#!/usr/bin/env node
/**
 * Claude MCP stdio server exposing the memory tools. Wire format is
 * newline-delimited JSON-RPC 2.0 (MCP stdio transport).
 */
import { createInterface } from "node:readline";
import { createClaudeMcpServer } from "./index.js";
const server = createClaudeMcpServer(process.env);
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed)
        return;
    let message;
    try {
        message = JSON.parse(trimmed);
    }
    catch {
        return;
    }
    const response = server.handle(message);
    if (response)
        process.stdout.write(`${JSON.stringify(response)}\n`);
});
rl.on("close", () => {
    server.close();
});
process.on("SIGTERM", () => {
    server.close();
    process.exit(0);
});
process.on("SIGINT", () => {
    server.close();
    process.exit(0);
});
