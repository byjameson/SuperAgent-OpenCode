#!/usr/bin/env node
/**
 * Human/operator CLI for the SuperAgent memory core.
 *
 * Deliberately harness-agnostic: it only uses `node:` builtins and the public
 * core API. No network access, no telemetry, no LLM calls.
 *
 * Usage:
 *   node --disable-warning=ExperimentalWarning src/cli.ts <command> [options]
 *   (or: npm run cli -- <command> [options])
 *
 * Global options:
 *   --data-dir <dir>   engine data directory (default: $ADAPTIVE_MEMORY_DIR / $SUPERAGENT_DIR or ~/.superagent/engine)
 *   --config <path>    explicit config.json path (default: <data-dir>/config.json when present)
 *   --json             machine-readable JSON output where supported
 *   --help             show help (also: `help`, `--version`)
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { MemoryEngine, decryptBackup, encryptBackup, formatMetricsReport, isEncryptedBackup } from "./core/index.js";
import { readNearestPackageVersion } from "./core/version.js";
const VERSION = readNearestPackageVersion(import.meta.url);
const VALUE_FLAGS = new Set([
    "data-dir",
    "config",
    "project",
    "session",
    "query",
    "limit",
    "status",
    "out",
    "file",
    "ops",
    "actor",
    "label",
    "category",
    "ref",
    "max-archived-messages",
    "max-tool-outputs",
    "max-metric-events",
    "max-metric-age-days",
]);
function parseArgs(argv) {
    const positional = [];
    const flags = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith("--")) {
            const eq = a.indexOf("=");
            if (eq > 0) {
                flags[a.slice(2, eq)] = a.slice(eq + 1);
            }
            else {
                const key = a.slice(2);
                if (VALUE_FLAGS.has(key) && i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
                    flags[key] = argv[++i];
                }
                else {
                    flags[key] = true;
                }
            }
        }
        else {
            positional.push(a);
        }
    }
    return { command: positional.shift() ?? "help", positional, flags };
}
function flagStr(p, key) {
    const v = p.flags[key];
    return typeof v === "string" ? v : undefined;
}
function flagNum(p, key, fallback) {
    const v = flagStr(p, key);
    if (v === undefined)
        return fallback;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}
function flagNonNegNum(p, key) {
    const v = flagStr(p, key);
    if (v === undefined)
        return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0)
        throw new Error(`invalid --${key}: ${v} (expected a non-negative number)`);
    return n;
}
function out(p, obj, text) {
    if (p.flags.json)
        process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
    else
        process.stdout.write(text() + "\n");
}
function openEngine(p, opts) {
    const dataDir = flagStr(p, "data-dir") ?? process.env.ADAPTIVE_MEMORY_DIR;
    const configPath = flagStr(p, "config") ?? process.env.ADAPTIVE_MEMORY_CONFIG;
    return new MemoryEngine({ dataDir, configPath, autoMaintenance: opts?.autoMaintenance });
}
function requireProject(p) {
    const project = flagStr(p, "project");
    if (!project)
        throw new Error("--project <projectId> is required (list known ids with: projects)");
    return project;
}
function printHelp() {
    process.stdout.write(`superagent CLI v${VERSION}

Usage: superagent <command> [options]  (or: npm run cli -- <command>)

Commands:
  stats [--project id] [--session id]        Show token/cache/cost metrics and event counts
  projects                                   List project ids seen in memory, journal and archive
  memories [--project id] [--session id]     List memory records (active by default)
           [--status active|invalidated|superseded|archived|unresolved|all]
           [--query text] [--limit n] [--json]
  search <query> [--project id] [--session id]  Full-text memory search (FTS5)
  history <query> [--project id] [--session id] [--limit n]  Search the lossless message/tool archive
  retrieve <ref> [--out file]                Retrieve message:<id> / tool:<id> from the archive
  verify --project id                        Run deterministic self-healing checks
  repair --project id --ops <file|->         Apply evidence-based repair ops (JSON array of RepairOp)
         [--actor user|system|model|adapter]
  checkpoints --session id                   List memory checkpoints for a session
  rollback <checkpointId>                    Restore memory to a checkpoint (versions are kept)
  backup <destination.db> [--encrypt]         Consistent SQLite backup (VACUUM INTO); --encrypt uses AES-256-GCM
                                             with ADAPTIVE_MEMORY_BACKUP_KEY (>=8 chars, never logged)
  restore-backup <src> <dest.db>              Restore a plain or encrypted backup after magic/decryption check
  prune [--max-archived-messages n] [--max-tool-outputs n] [--max-metric-events n]
        [--max-metric-age-days n] [--apply] [--vacuum] [--json]
                                             Show (or with --apply delete) oldest archive/metric rows beyond limits;
                                             omitted limits come from config retention.*; requires at least one limit
  vacuum [--json]                            Checkpoint WAL + VACUUM + PRAGMA optimize; reports reclaimed bytes
  export-memory --project id [--out file]    Export active memory records as JSON
  import-memory --file <file> [--project id] Import records previously exported (actor: user)
  help | --help | --version

Global options:
  --data-dir <dir>  default: $ADAPTIVE_MEMORY_DIR / $SUPERAGENT_DIR or ~/.superagent/engine
  --config <path>   default: <data-dir>/config.json when present
  --json            JSON output for stats/memories/search/history/verify/checkpoints
`);
}
function memoryListText(records) {
    if (records.length === 0)
        return "(no memory records)";
    return records
        .map((r) => `${r.id} [${r.category}] (${r.status}, trust=${r.trust}, scope=${r.scope}, imp=${r.importance}${r.pinned ? ", pinned" : ""}) ${r.content.replace(/\s+/g, " ").slice(0, 300)}`)
        .join("\n");
}
function collectMemoryList(engine, filter, limit, includeArchived) {
    const out = [];
    let offset = 0;
    while (out.length < limit) {
        const pageSize = Math.min(500, limit - out.length);
        const batch = engine.memory.list(filter, { limit: pageSize, offset, includeArchived });
        out.push(...batch);
        if (batch.length < pageSize)
            break;
        offset += batch.length;
    }
    return out;
}
function restoreBackupCommand(p) {
    const src = p.positional[0] ?? "";
    const dest = p.positional[1] ?? "";
    if (!src || !dest)
        throw new Error("restore-backup needs source and destination: restore-backup <src> <dest.db>");
    const data = readFileSync(resolve(src));
    let plain = data;
    let encrypted = false;
    if (isEncryptedBackup(data)) {
        const key = process.env.ADAPTIVE_MEMORY_BACKUP_KEY ?? "";
        if (key.length < 8)
            throw new Error("encrypted backup needs ADAPTIVE_MEMORY_BACKUP_KEY (at least 8 characters)");
        plain = decryptBackup(data, key);
        encrypted = true;
    }
    if (plain.length < 16 || plain.subarray(0, 16).toString("latin1") !== "SQLite format 3\u0000") {
        throw new Error("restored data is not a valid SQLite backup (wrong key or corrupted file)");
    }
    const target = resolve(dest);
    mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.restore-${process.pid}`;
    try {
        writeFileSync(tmp, plain);
        try {
            renameSync(tmp, target);
        }
        catch {
            // Windows may refuse rename-over-existing; replace explicitly and retry.
            try {
                unlinkSync(target);
            }
            catch {
                // ignore if target does not exist
            }
            renameSync(tmp, target);
        }
        for (const sidecar of [`${target}-wal`, `${target}-shm`]) {
            try {
                unlinkSync(sidecar);
            }
            catch {
                // no stale sidecar
            }
        }
    }
    catch (err) {
        try {
            unlinkSync(tmp);
        }
        catch {
            // ignore cleanup
        }
        throw err;
    }
    process.stdout.write(`restored ${encrypted ? "encrypted " : ""}backup to ${target} (${plain.length} bytes)\n`);
    return 0;
}
async function main() {
    const p = parseArgs(process.argv.slice(2));
    if (p.command === "--version" || p.command === "version" || p.flags.version) {
        process.stdout.write(`superagent ${VERSION}\n`);
        return 0;
    }
    if (p.command === "help" || p.command === "--help" || p.flags.help) {
        printHelp();
        return 0;
    }
    if (p.command === "restore-backup")
        return restoreBackupCommand(p);
    const engine = openEngine(p, { autoMaintenance: p.command !== "prune" && p.command !== "vacuum" });
    try {
        switch (p.command) {
            case "stats": {
                const stats = engine.stats({ projectId: flagStr(p, "project"), sessionId: flagStr(p, "session") });
                out(p, stats, () => formatMetricsReport(stats));
                return 0;
            }
            case "projects": {
                const ids = new Set();
                for (const r of engine.db.all("SELECT DISTINCT project_id FROM memories"))
                    if (r.project_id)
                        ids.add(r.project_id);
                for (const r of engine.db.all("SELECT DISTINCT project_id FROM messages"))
                    if (r.project_id)
                        ids.add(r.project_id);
                for (const r of engine.db.all("SELECT DISTINCT project_id FROM tool_outputs"))
                    if (r.project_id)
                        ids.add(r.project_id);
                for (const r of engine.db.all("SELECT DISTINCT project_id FROM archived_messages"))
                    if (r.project_id)
                        ids.add(r.project_id);
                const list = [...ids].sort();
                out(p, list, () => (list.length ? list.join("\n") : "(no projects recorded)"));
                return 0;
            }
            case "memories": {
                const statusFlag = flagStr(p, "status") ?? "active";
                const statuses = statusFlag === "all" ? undefined : statusFlag.split(",");
                const filter = {
                    projectId: flagStr(p, "project"),
                    sessionId: flagStr(p, "session"),
                    statuses,
                    includeArchived: statusFlag === "all",
                };
                const limit = flagNum(p, "limit", 100);
                const query = flagStr(p, "query");
                const records = query
                    ? engine.memory.search(query, filter, { limit }).map((h) => h.record)
                    : collectMemoryList(engine, filter, limit, statusFlag === "all");
                out(p, records, () => memoryListText(records));
                return 0;
            }
            case "search": {
                const query = p.positional.join(" ") || flagStr(p, "query") || "";
                if (!query)
                    throw new Error("search needs a query: search <query>");
                const hits = engine.retrieval.search(query, { projectId: flagStr(p, "project"), sessionId: flagStr(p, "session") }, { limit: flagNum(p, "limit", 20) });
                out(p, hits, () => hits.length
                    ? hits.map((h) => `${h.record.id} [${h.record.category}] score=${h.score.toFixed(3)} (${h.matchedBy}) ${h.record.content.replace(/\s+/g, " ").slice(0, 240)}`).join("\n")
                    : "(no memory matches)");
                return 0;
            }
            case "history": {
                const query = p.positional.join(" ") || flagStr(p, "query") || "";
                if (!query)
                    throw new Error("history needs a query: history <query>");
                const hits = engine.archive.searchHistory(query, {
                    projectId: flagStr(p, "project"),
                    sessionId: flagStr(p, "session"),
                    limit: flagNum(p, "limit", 10),
                });
                out(p, hits, () => hits.length
                    ? hits.map((h) => `${h.kind === "message" ? `message:${h.id}` : `tool:${h.id}`} (${h.label}, session=${h.sessionId}) ${h.snippet.replace(/\s+/g, " ").slice(0, 240)}`).join("\n")
                    : "(no archive matches)");
                return 0;
            }
            case "retrieve": {
                const ref = p.positional[0] ?? flagStr(p, "ref") ?? "";
                if (!ref)
                    throw new Error("retrieve needs a reference: retrieve message:<id> | tool:<id>");
                const src = engine.archive.getSource(ref, flagStr(p, "project"));
                if (!src) {
                    process.stderr.write(`not found in archive: ${ref}\n`);
                    return 2;
                }
                const outFile = flagStr(p, "out");
                if (outFile) {
                    writeFileSync(resolve(outFile), src.text, "utf8");
                    process.stdout.write(`wrote ${src.text.length} chars (${src.kind} ${src.id}, ${src.label}) to ${outFile}\n`);
                }
                else if (p.flags.json) {
                    process.stdout.write(JSON.stringify(src, null, 2) + "\n");
                }
                else {
                    process.stdout.write(src.text + "\n");
                }
                return 0;
            }
            case "verify": {
                const project = requireProject(p);
                const res = engine.verify(project);
                out(p, res, () => [
                    `new issues: ${res.newIssues}`,
                    `open issues: ${res.openIssues.length}`,
                    ...res.openIssues.map((i) => `  - ${i.id} [${i.kind}]${i.memoryId ? ` ${i.memoryId}:` : ":"} ${i.detail}`),
                    `stale files: ${res.staleFiles.length}`,
                    ...res.staleFiles.map((f) => `  - ${f}`),
                ].join("\n"));
                return 0;
            }
            case "repair": {
                const project = requireProject(p);
                const opsFile = flagStr(p, "ops") ?? flagStr(p, "file");
                if (!opsFile)
                    throw new Error("repair needs --ops <file.json|-> (JSON array of RepairOp)");
                const raw = opsFile === "-" ? readFileSync(0, "utf8") : readFileSync(resolve(opsFile), "utf8");
                const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
                const ops = (Array.isArray(parsed) ? parsed : parsed.ops);
                if (!Array.isArray(ops))
                    throw new Error("repair ops must be a JSON array");
                const actorFlag = flagStr(p, "actor") ?? "user";
                if (!["user", "system", "model", "adapter", "tool"].includes(actorFlag))
                    throw new Error(`invalid --actor: ${actorFlag}`);
                const results = engine.repair(project, ops, actorFlag);
                out(p, results, () => results.map((r) => `${r.ok ? "ok" : "FAIL"} ${r.action} ${r.id}${r.recordId ? " -> " + r.recordId : ""}${r.resolvedIssues ? ` (resolved ${r.resolvedIssues} issues)` : ""}${r.error ? " :: " + r.error : ""}`).join("\n"));
                return results.every((r) => r.ok) ? 0 : 1;
            }
            case "checkpoints": {
                const session = flagStr(p, "session");
                if (!session)
                    throw new Error("--session <sessionId> is required");
                const cps = engine.checkpoints.list(session);
                out(p, cps, () => cps.length
                    ? cps.map((c) => `${c.id} seq=${c.seq ?? "?"} ${new Date(c.createdAt).toISOString()} ${c.label}`).join("\n")
                    : "(no checkpoints for this session)");
                return 0;
            }
            case "rollback": {
                const id = p.positional[0] ?? "";
                if (!id)
                    throw new Error("rollback needs a checkpoint id (see: checkpoints --session <id>)");
                const res = engine.checkpoints.rollback(id);
                out(p, res, () => `rolled back to ${res.checkpoint.id}: restored=${res.restored} archived=${res.archived}`);
                return 0;
            }
            case "prune": {
                const retention = engine.cfg.retention;
                const limits = {
                    maxArchivedMessages: flagNonNegNum(p, "max-archived-messages") ?? retention.maxArchivedMessages,
                    maxToolOutputs: flagNonNegNum(p, "max-tool-outputs") ?? retention.maxToolOutputs,
                    maxMetricEvents: flagNonNegNum(p, "max-metric-events") ?? retention.maxMetricEvents,
                    maxMetricAgeDays: flagNonNegNum(p, "max-metric-age-days") ?? retention.maxMetricAgeDays,
                };
                if (limits.maxArchivedMessages <= 0 && limits.maxToolOutputs <= 0 && limits.maxMetricEvents <= 0 && limits.maxMetricAgeDays <= 0) {
                    throw new Error("prune needs at least one limit: pass --max-archived-messages / --max-tool-outputs / --max-metric-events / --max-metric-age-days or set retention.* in config");
                }
                const apply = p.flags.apply === true;
                const res = engine.maintenance.prune({
                    maxArchivedMessages: limits.maxArchivedMessages,
                    maxToolOutputs: limits.maxToolOutputs,
                    maxMetricEvents: limits.maxMetricEvents,
                    maxMetricAgeMs: limits.maxMetricAgeDays > 0 ? limits.maxMetricAgeDays * 86_400_000 : 0,
                    dryRun: !apply,
                });
                const vacuum = apply && p.flags.vacuum === true ? engine.maintenance.vacuum() : undefined;
                const payload = { ...res, limits, vacuum };
                out(p, payload, () => [
                    `${res.dryRun ? "would delete" : "deleted"}: ${res.archivedMessages} archived messages, ${res.toolOutputs} tool outputs, ${res.metricEvents} metric events`,
                    res.dryRun ? "dry-run (pass --apply to delete)" : "applied",
                    vacuum ? `vacuum: ${vacuum.beforeBytes} -> ${vacuum.afterBytes} bytes (reclaimed ${vacuum.reclaimedBytes})` : "",
                ]
                    .filter(Boolean)
                    .join("\n"));
                return 0;
            }
            case "vacuum": {
                const res = engine.maintenance.vacuum();
                out(p, res, () => `vacuum complete: ${res.beforeBytes} -> ${res.afterBytes} bytes (reclaimed ${res.reclaimedBytes})${res.optimized ? ", optimized" : ""}`);
                return 0;
            }
            case "backup": {
                const dest = p.positional[0] ?? flagStr(p, "out") ?? "";
                if (!dest)
                    throw new Error("backup needs a destination path: backup <destination.db>");
                const target = resolve(dest);
                if (p.flags.encrypt === true) {
                    const key = process.env.ADAPTIVE_MEMORY_BACKUP_KEY ?? "";
                    if (key.length < 8)
                        throw new Error("--encrypt needs ADAPTIVE_MEMORY_BACKUP_KEY (at least 8 characters)");
                    const tmp = `${target}.tmp-${process.pid}`;
                    try {
                        engine.backup(tmp);
                        const encrypted = encryptBackup(readFileSync(tmp), key);
                        writeFileSync(target, encrypted);
                        process.stdout.write(`encrypted backup written to ${target} (${encrypted.length} bytes)\n`);
                    }
                    finally {
                        try {
                            unlinkSync(tmp);
                        }
                        catch {
                            // temp file may not exist if backup failed
                        }
                    }
                }
                else {
                    engine.backup(dest);
                    process.stdout.write(`backup written to ${target}\n`);
                }
                return 0;
            }
            case "export-memory": {
                const project = requireProject(p);
                const records = collectMemoryList(engine, { projectId: project, statuses: ["active"] }, 100_000, false);
                const payload = { format: "adaptive-memory-export", version: 1, exportedAt: new Date().toISOString(), projectId: project, records };
                const outFile = flagStr(p, "out");
                if (outFile) {
                    writeFileSync(resolve(outFile), JSON.stringify(payload, null, 2), "utf8");
                    process.stdout.write(`exported ${records.length} records to ${outFile}\n`);
                }
                else if (p.flags.json) {
                    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
                }
                else {
                    process.stdout.write(memoryListText(records) + "\n");
                }
                return 0;
            }
            case "import-memory": {
                const file = flagStr(p, "file");
                if (!file)
                    throw new Error("import-memory needs --file <export.json>");
                const parsed = JSON.parse(readFileSync(resolve(file), "utf8").replace(/^\uFEFF/, ""));
                const list = (Array.isArray(parsed) ? parsed : (parsed.records ?? []));
                const forcedProject = flagStr(p, "project");
                const ops = [];
                for (const r of list) {
                    const projectId = forcedProject ?? (typeof r.projectId === "string" ? r.projectId : "");
                    if (!projectId)
                        continue;
                    if (typeof r.category !== "string" || typeof r.content !== "string")
                        continue;
                    const record = {
                        projectId,
                        category: r.category,
                        content: r.content,
                        scope: r.scope ?? "project",
                        importance: typeof r.importance === "number" ? r.importance : undefined,
                        confidence: typeof r.confidence === "number" ? r.confidence : undefined,
                        trust: typeof r.trust === "string" ? r.trust : undefined,
                        pinned: r.pinned === true,
                        verification: r.verification ?? undefined,
                        taskId: typeof r.taskId === "string" ? r.taskId : undefined,
                        relatedIds: Array.isArray(r.relatedIds) ? r.relatedIds : undefined,
                        fileRefs: Array.isArray(r.fileRefs) ? r.fileRefs : undefined,
                        dedupe: true,
                    };
                    ops.push({ op: "insert", record });
                }
                if (ops.length === 0) {
                    process.stdout.write("no importable records found\n");
                    return 0;
                }
                const defaultProject = forcedProject ?? ops[0].record.projectId;
                const results = engine.applyMemoryOps(ops, { projectId: defaultProject, actor: "user" });
                const ok = results.filter((r) => r.ok).length;
                out(p, results, () => `imported ${ok}/${results.length} records`);
                return ok === results.length ? 0 : 1;
            }
            default:
                process.stderr.write(`unknown command: ${p.command}\n\n`);
                printHelp();
                return 2;
        }
    }
    finally {
        engine.close();
    }
}
main()
    .then((code) => {
    process.exitCode = code;
})
    .catch((err) => {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
});
