import { writeFileSync } from "node:fs";
import { join } from "node:path";
export function tuiStatusPath(dataDir) {
    return join(dataDir, "tui-status.json");
}
/** Build a small read-only status snapshot for the TUI `/memory` command. */
export function buildStatusSnapshot(engine, cfg, input) {
    const active = Number(engine.db.get("SELECT COUNT(*) c FROM memories WHERE project_id = ? AND status = 'active'", input.projectId)?.c ?? 0);
    const pinned = Number(engine.db.get("SELECT COUNT(*) c FROM memories WHERE project_id = ? AND status = 'active' AND pinned = 1", input.projectId)?.c ?? 0);
    const msgRow = engine.db.get("SELECT COUNT(*) c, COALESCE(SUM(LENGTH(text)), 0) chars FROM archived_messages WHERE project_id = ?", input.projectId);
    const toolRow = engine.db.get("SELECT COUNT(*) c, COALESCE(SUM(LENGTH(content)), 0) chars FROM tool_outputs WHERE project_id = ?", input.projectId);
    const sessionMessages = input.sessionId ? engine.archive.sessionMessageCount(input.sessionId) : 0;
    const stats = engine.metrics.getStats({ projectId: input.projectId });
    const events = stats.events ?? {};
    return {
        version: 1,
        updatedAt: new Date().toISOString(),
        dataDir: cfg.dataDir,
        projectId: input.projectId,
        projectDir: input.projectDir,
        sessionId: input.sessionId,
        provider: input.provider ?? null,
        model: input.model ?? null,
        memory: { active, pinned },
        archive: {
            messages: Number(msgRow?.c ?? 0),
            messageChars: Number(msgRow?.chars ?? 0),
            toolOutputs: Number(toolRow?.c ?? 0),
            toolChars: Number(toolRow?.chars ?? 0),
            sessionMessages,
        },
        requests: {
            count: stats.requests.count,
            inputTokens: stats.requests.inputTokens,
            outputTokens: stats.requests.outputTokens,
            cacheReadTokens: stats.requests.cacheReadTokens,
            uncachedInputTokens: stats.requests.uncachedInputTokens,
            cacheHitRatio: stats.requests.cacheHitRatio,
            costUsd: stats.requests.costUsd,
        },
        events,
        ...(input.lastCompile ? { lastCompile: input.lastCompile } : {}),
        compaction: {
            replaced: Number(events.compaction_replaced ?? 0),
            proactiveRequested: Number(events.proactive_compaction_requested ?? 0),
        },
    };
}
/** Write the status snapshot for the TUI plugin (best effort; never throws into the adapter). */
export function writeStatusSnapshot(engine, cfg, input) {
    try {
        const snapshot = buildStatusSnapshot(engine, cfg, input);
        writeFileSync(tuiStatusPath(cfg.dataDir), JSON.stringify(snapshot, null, 2), { encoding: "utf8" });
        return snapshot;
    }
    catch {
        return undefined;
    }
}
