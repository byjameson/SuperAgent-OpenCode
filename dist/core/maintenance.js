import { existsSync, statSync } from "node:fs";
function positiveInt(value) {
    return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
function chunks(items, size = 400) {
    const out = [];
    for (let i = 0; i < items.length; i += size)
        out.push(items.slice(i, i + size));
    return out;
}
/**
 * Opt-in maintenance for the SQLite store. By default nothing is pruned (the
 * lossless archive stays lossless); explicit caps/config can bound disk growth.
 */
export class MaintenanceService {
    db;
    now;
    constructor(db, options) {
        this.db = db;
        this.now = options?.now ?? (() => Date.now());
    }
    fileBytes() {
        const path = this.db.filename;
        if (!path || path === ":memory:")
            return 0;
        let total = 0;
        for (const p of [path, `${path}-wal`, `${path}-shm`]) {
            try {
                if (existsSync(p))
                    total += statSync(p).size;
            }
            catch {
                // ignore transient fs errors
            }
        }
        return total;
    }
    /** Computes what `prune` would delete without modifying the database. */
    plan(options = {}) {
        const maxMessages = positiveInt(options.maxArchivedMessages);
        const maxTools = positiveInt(options.maxToolOutputs);
        const maxMetrics = positiveInt(options.maxMetricEvents);
        const maxAge = positiveInt(options.maxMetricAgeMs);
        const now = options.now ?? this.now();
        let archivedMessages = 0;
        if (maxMessages > 0) {
            const total = this.db.get("SELECT COUNT(*) c FROM archived_messages")?.c ?? 0;
            archivedMessages = Math.max(0, total - maxMessages);
        }
        let toolOutputs = 0;
        if (maxTools > 0) {
            const total = this.db.get("SELECT COUNT(*) c FROM tool_outputs")?.c ?? 0;
            toolOutputs = Math.max(0, total - maxTools);
        }
        let metricEvents = 0;
        // memory_repair events are the persisted repair-attempt budget; never prune them as metrics.
        if (maxAge > 0) {
            metricEvents += this.db.get("SELECT COUNT(*) c FROM metric_events WHERE ts < ? AND kind <> 'memory_repair'", now - maxAge)?.c ?? 0;
        }
        if (maxMetrics > 0) {
            const remaining = (this.db.get("SELECT COUNT(*) c FROM metric_events WHERE kind <> 'memory_repair'")?.c ?? 0) - (maxAge > 0 ? metricEvents : 0);
            metricEvents += Math.max(0, remaining - maxMetrics);
        }
        return { archivedMessages, toolOutputs, metricEvents };
    }
    /**
     * Deletes oldest archived messages/tool outputs beyond the caps, and metric
     * events by age/count. Archive FTS rows are deleted with their source rows.
     * Use `dryRun` to preview; wrap with `vacuum()` afterwards to reclaim disk.
     */
    prune(options = {}) {
        const counts = this.plan(options);
        if (options.dryRun)
            return { ...counts, dryRun: true, applied: false };
        if (counts.archivedMessages === 0 && counts.toolOutputs === 0 && counts.metricEvents === 0) {
            return { ...counts, dryRun: false, applied: true };
        }
        const maxMessages = positiveInt(options.maxArchivedMessages);
        const maxTools = positiveInt(options.maxToolOutputs);
        const maxMetrics = positiveInt(options.maxMetricEvents);
        const maxAge = positiveInt(options.maxMetricAgeMs);
        const now = options.now ?? this.now();
        this.db.tx(() => {
            if (maxMessages > 0 && counts.archivedMessages > 0) {
                const ids = this.db
                    .all("SELECT message_id FROM archived_messages ORDER BY created_at ASC, message_id ASC LIMIT ?", counts.archivedMessages)
                    .map((r) => r.message_id);
                for (const part of chunks(ids)) {
                    const ph = part.map(() => "?").join(",");
                    this.db.run(`DELETE FROM archived_messages_fts WHERE message_id IN (${ph})`, ...part);
                    this.db.run(`DELETE FROM archived_messages WHERE message_id IN (${ph})`, ...part);
                }
            }
            if (maxTools > 0 && counts.toolOutputs > 0) {
                const ids = this.db
                    .all("SELECT id FROM tool_outputs ORDER BY created_at ASC, id ASC LIMIT ?", counts.toolOutputs)
                    .map((r) => r.id);
                for (const part of chunks(ids)) {
                    const ph = part.map(() => "?").join(",");
                    this.db.run(`DELETE FROM tool_outputs_fts WHERE id IN (${ph})`, ...part);
                    this.db.run(`DELETE FROM tool_outputs WHERE id IN (${ph})`, ...part);
                }
            }
            if (counts.metricEvents > 0) {
                if (maxAge > 0) {
                    this.db.run("DELETE FROM metric_events WHERE ts < ? AND kind <> 'memory_repair'", now - maxAge);
                }
                if (maxMetrics > 0) {
                    const threshold = this.db.get("SELECT id FROM metric_events WHERE kind <> 'memory_repair' ORDER BY id DESC LIMIT 1 OFFSET ?", maxMetrics - 1);
                    if (threshold)
                        this.db.run("DELETE FROM metric_events WHERE id < ? AND kind <> 'memory_repair'", threshold.id);
                }
            }
        });
        return { ...counts, dryRun: false, applied: true };
    }
    /** Checkpoints WAL, runs VACUUM and PRAGMA optimize, returning byte delta. */
    vacuum() {
        const beforeBytes = this.fileBytes();
        try {
            this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        }
        catch {
            // WAL may be unavailable for in-memory or network filesystems.
        }
        this.db.exec("VACUUM");
        let optimized = false;
        try {
            this.db.exec("PRAGMA optimize");
            optimized = true;
        }
        catch {
            // optimize is best-effort
        }
        const afterBytes = this.fileBytes();
        return { beforeBytes, afterBytes, reclaimedBytes: Math.max(0, beforeBytes - afterBytes), optimized };
    }
    /** Runs PRAGMA optimize without a full VACUUM (cheap maintenance). */
    optimize() {
        this.db.exec("PRAGMA optimize");
    }
}
