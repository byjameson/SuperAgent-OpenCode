import type { Db } from "./db.ts";
export interface PruneOptions {
    /** Keep only the newest N archived messages globally (0/undefined = unlimited). */
    maxArchivedMessages?: number;
    /** Keep only the newest N archived tool outputs globally (0/undefined = unlimited). */
    maxToolOutputs?: number;
    /** Keep only the newest N metric events after age pruning (0/undefined = unlimited). */
    maxMetricEvents?: number;
    /** Delete metric events older than this age in milliseconds (0/undefined = disabled). */
    maxMetricAgeMs?: number;
    /** Override the clock for age-based metric pruning. */
    now?: number;
    /** Report what would be deleted without changing the database. */
    dryRun?: boolean;
}
export interface PruneCounts {
    archivedMessages: number;
    toolOutputs: number;
    metricEvents: number;
}
export interface PruneResult extends PruneCounts {
    dryRun: boolean;
    applied: boolean;
}
export interface VacuumResult {
    beforeBytes: number;
    afterBytes: number;
    reclaimedBytes: number;
    optimized: boolean;
}
/**
 * Opt-in maintenance for the SQLite store. By default nothing is pruned (the
 * lossless archive stays lossless); explicit caps/config can bound disk growth.
 */
export declare class MaintenanceService {
    private readonly db;
    private readonly now;
    constructor(db: Db, options?: {
        now?: () => number;
    });
    private fileBytes;
    /** Computes what `prune` would delete without modifying the database. */
    plan(options?: PruneOptions): PruneCounts;
    /**
     * Deletes oldest archived messages/tool outputs beyond the caps, and metric
     * events by age/count. Archive FTS rows are deleted with their source rows.
     * Use `dryRun` to preview; wrap with `vacuum()` afterwards to reclaim disk.
     */
    prune(options?: PruneOptions): PruneResult;
    /** Checkpoints WAL, runs VACUUM and PRAGMA optimize, returning byte delta. */
    vacuum(): VacuumResult;
    /** Runs PRAGMA optimize without a full VACUUM (cheap maintenance). */
    optimize(): void;
}
