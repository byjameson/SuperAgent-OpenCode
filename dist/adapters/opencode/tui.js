/**
 * SuperAgent OpenCode TUI part: registers the `/memory` command (palette + slash)
 * and shows a read-only status screen from `<dataDir>/tui-status.json`, written
 * by the server part of the plugin after context compiles, compactions and idle.
 *
 * No database access and no network calls happen in the TUI process.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { tuiStatusPath } from "./status.js";
function resolveDataDir(options) {
    const opt = typeof options?.dataDir === "string" && options.dataDir ? resolve(options.dataDir) : "";
    if (opt)
        return opt;
    const env = process.env.SUPERAGENT_DIR || process.env.ADAPTIVE_MEMORY_DIR;
    if (env && env.trim())
        return resolve(env);
    const current = join(homedir(), ".superagent", "engine");
    if (!existsSync(current)) {
        const legacy = join(homedir(), ".adaptive-memory", "engine");
        if (existsSync(legacy))
            return legacy;
    }
    return current;
}
function formatInt(n) {
    return new Intl.NumberFormat("en-US").format(Math.round(n));
}
export function formatStatusMessage(status) {
    const r = status.requests;
    const hit = r.cacheHitRatio === null ? "n/a" : `${(r.cacheHitRatio * 100).toFixed(1)}%`;
    const lines = [
        `Project: ${status.projectDir || status.projectId}`,
        `Data dir: ${status.dataDir}`,
        "",
        `Memory: ${formatInt(status.memory.active)} active (${formatInt(status.memory.pinned)} pinned)`,
        `Archive: ${formatInt(status.archive.messages)} messages (${formatInt(status.archive.messageChars)} chars), ${formatInt(status.archive.toolOutputs)} tool outputs (${formatInt(status.archive.toolChars)} chars)`,
        `Session archived messages: ${formatInt(status.archive.sessionMessages)}`,
        "",
        `Requests: ${formatInt(r.count)}  |  cache hit: ${hit}`,
        `Tokens: input ${formatInt(r.inputTokens)} (cached ${formatInt(r.cacheReadTokens)}, uncached ${formatInt(r.uncachedInputTokens)})  |  output ${formatInt(r.outputTokens)}`,
        `Estimated cost: ${r.costUsd === null ? "n/a (pricing not configured)" : "$" + r.costUsd.toFixed(6)}`,
        `Compaction: ${formatInt(status.compaction.replaced)} replaced, ${formatInt(status.compaction.proactiveRequested)} proactive requests`,
    ];
    if (status.lastCompile) {
        const c = status.lastCompile;
        lines.push("", `Last compile: budget ${formatInt(c.budgetTokens)} tok (${c.budgetReason}), estimated ${formatInt(c.estimatedTokensBefore)} -> ${formatInt(c.estimatedTokensAfter)} tok`, `  compressed ${formatInt(c.compressedMessages)} messages, dropped ${formatInt(c.droppedMessages)}, memory block ${formatInt(c.memoryBlockTokens)} tok${c.overBudget ? "  [OVER BUDGET]" : ""}`);
    }
    if (status.model || status.provider) {
        lines.push("", `Model: ${status.provider ?? "?"}/${status.model ?? "?"}`);
    }
    lines.push("", `Updated: ${status.updatedAt}`);
    return lines.join("\n");
}
export const tuiPlugin = {
    id: "superagent.tui",
    setup(context) {
        const showStatus = async () => {
            const dataDir = resolveDataDir(context?.options);
            const path = tuiStatusPath(dataDir);
            try {
                if (!existsSync(path)) {
                    await context.ui.dialog.alert({
                        title: "SuperAgent memory",
                        message: `No status snapshot yet.\n\nData dir: ${dataDir}\nStart a session with the SuperAgent plugin enabled, then run /memory again.`,
                    });
                    return;
                }
                const parsed = JSON.parse(readFileSync(path, "utf8"));
                await context.ui.dialog.alert({ title: "SuperAgent memory", message: formatStatusMessage(parsed) });
            }
            catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                try {
                    context.ui.toast?.show?.({ title: "SuperAgent", message: `Could not read memory status: ${message}`, variant: "error" });
                }
                catch {
                    // ignore TUI failures
                }
            }
        };
        context.keymap.layer(() => ({
            mode: "global",
            priority: 10,
            commands: [
                {
                    id: "superagent.memory",
                    title: "SuperAgent memory status",
                    description: "Show SuperAgent memory, archive, cache and compaction status",
                    group: "SuperAgent",
                    palette: true,
                    slash: { name: "memory", aliases: ["superagent"] },
                    run: showStatus,
                },
            ],
        }));
        return () => { };
    },
};
export default tuiPlugin;
