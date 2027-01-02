import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { lookupPricing, resolveConfig } from "./config.js";
import { ArchiveStore } from "./archive.js";
import { decideBudget } from "./budget.js";
import { CheckpointManager } from "./checkpoint.js";
import { compileContext } from "./context.js";
import { computeCost } from "./cost.js";
import { Db, openDb } from "./db.js";
import { EnvironmentTracker } from "./environment.js";
import { MessageJournal } from "./journal.js";
import { isMemoryVisible, MemoryStore } from "./memory.js";
import { MaintenanceService } from "./maintenance.js";
import { createRedactor, redactSecrets } from "./redaction.js";
import { MetricsEngine } from "./metrics.js";
import { optimizeSystemPrompt } from "./prompt-optimizer.js";
import { RetrievalEngine } from "./retrieval.js";
import { estimateTokens } from "./token.js";
import { VerificationEngine } from "./verification.js";
function isTrustedForPin(trust) {
    return trust === "user" || trust === "project" || trust === "system" || trust === "developer";
}
/**
 * Public facade of the independent memory core. Contains zero harness imports.
 */
export class MemoryEngine {
    cfg;
    db;
    journal;
    archive;
    memory;
    retrieval;
    environment;
    verification;
    checkpoints;
    metrics;
    maintenance;
    now;
    constructor(options = {}) {
        this.now = options.now ?? (() => Date.now());
        this.cfg = resolveConfig({ overrides: options.overrides, configPath: options.configPath, dataDir: options.dataDir });
        const filename = options.filename ?? join(this.cfg.dataDir, "memory.db");
        this.db = openDb(filename);
        this.journal = new MessageJournal(this.db);
        const redactor = createRedactor(this.cfg.retention.redactSecrets, this.cfg.retention.redactionPatterns);
        this.archive = new ArchiveStore(this.db, { now: this.now, redact: redactor });
        this.memory = new MemoryStore(this.db, { now: this.now, redact: redactor });
        this.retrieval = new RetrievalEngine(this.memory, { now: this.now });
        this.environment = new EnvironmentTracker(this.db, { now: this.now });
        this.verification = new VerificationEngine(this.db, this.memory, this.archive, this.environment, this.cfg, this.now);
        this.checkpoints = new CheckpointManager(this.db, this.memory, { now: this.now });
        this.metrics = new MetricsEngine(this.db, { now: this.now, enabled: this.cfg.metrics.enabled });
        this.maintenance = new MaintenanceService(this.db, { now: this.now });
        const retentionCaps = this.cfg.retention;
        if (options.autoMaintenance !== false &&
            (retentionCaps.maxArchivedMessages > 0 ||
                retentionCaps.maxToolOutputs > 0 ||
                retentionCaps.maxMetricEvents > 0 ||
                retentionCaps.maxMetricAgeDays > 0)) {
            try {
                this.maintenance.prune({
                    maxArchivedMessages: retentionCaps.maxArchivedMessages,
                    maxToolOutputs: retentionCaps.maxToolOutputs,
                    maxMetricEvents: retentionCaps.maxMetricEvents,
                    maxMetricAgeMs: retentionCaps.maxMetricAgeDays > 0 ? retentionCaps.maxMetricAgeDays * 86_400_000 : 0,
                    now: this.now(),
                });
            }
            catch {
                // Retention is opt-in and best-effort; a maintenance failure must not block engine startup.
            }
        }
        if (this.cfg.queue.recoverOnOpen) {
            this.journal.recoverStaleInFlight(this.cfg.queue.inFlightTimeoutMs, this.now());
        }
    }
    close() {
        this.db.close();
    }
    backup(destination) {
        const target = resolve(destination).replace(/'/g, "''");
        this.db.exec(`VACUUM INTO '${target}'`);
    }
    // ---------------------------------------------------------------- journal
    journalMessage(input) {
        return this.journal.journal(input);
    }
    /**
     * Returns accepted-but-not-yet-in-request messages that are missing from an
     * outgoing message list. `delivery: "queue"` messages stay in the host's own
     * inbox until the current work finishes; injecting them into an in-progress
     * request would violate OpenCode's queue semantics. Only steer (the default)
     * messages may be carried into the next provider request as a safety net.
     */
    pendingForInjection(sessionId, presentJournalIds) {
        const present = new Set(presentJournalIds);
        const pending = this.journal
            .pending(sessionId, { includeUncertain: false })
            .filter((m) => m.delivery !== "queue" && !present.has(m.messageId));
        return {
            pending: pending.map((m) => ({ messageId: m.messageId, seq: m.seq, content: m.content, attachments: m.attachments })),
            presentMessageIds: [...present],
        };
    }
    markInFlight(messageIds, requestRef) {
        return this.journal.markInFlight(messageIds, requestRef);
    }
    markProviderAccepted(messageIds) {
        return this.journal.markProviderAccepted(messageIds);
    }
    markProcessed(messageIds) {
        return this.journal.markProcessed(messageIds);
    }
    cancelMessage(messageId) {
        return this.journal.cancel(messageId);
    }
    // ---------------------------------------------------------------- memory
    /**
     * Trust sanitization for records written by the main model via tools:
     * a model cannot self-assign user/system/project trust or pin records unless
     * the claim is grounded in an original user message or original tool output.
     */
    sanitizeWrite(input, ctx) {
        const warnings = [];
        const out = { ...input };
        const actor = ctx.actor;
        const requestedTrust = (out.trust ?? (actor === "user" ? "user" : actor === "adapter" || actor === "system" ? "system" : "model"));
        out.trust = requestedTrust;
        if (actor === "model" || actor === "tool") {
            const sourceMsg = out.sourceMessageId ? this.journal.getMessage(out.sourceMessageId) : undefined;
            const archivedMsg = out.sourceMessageId ? this.archive.getArchivedMessage(out.sourceMessageId) : undefined;
            const sourceProject = sourceMsg?.projectId ?? archivedMsg?.projectId;
            const sameProjectSource = !sourceProject || !out.projectId || sourceProject === out.projectId;
            const isUserSource = sameProjectSource && (sourceMsg?.role === "user" || archivedMsg?.role === "user");
            const isModelGroundedSource = sameProjectSource && (sourceMsg?.role === "assistant" || archivedMsg?.role === "assistant");
            const toolRefResolved = out.sourceRef ? this.archive.getSource(out.sourceRef, out.projectId) : undefined;
            if (requestedTrust === "user" || requestedTrust === "project" || requestedTrust === "system" || requestedTrust === "developer") {
                if (isUserSource) {
                    out.trust = "user";
                }
                else {
                    out.trust = "model";
                    warnings.push("trust claim downgraded to 'model': no original user message backs it");
                    this.memory.recordEvent("trust_downgrade", out.projectId, out.sessionId ?? null, { claimed: requestedTrust, reason: "no_user_source" });
                }
            }
            else if (requestedTrust === "tool") {
                if (toolRefResolved && toolRefResolved.kind === "tool_output") {
                    out.trust = "tool";
                }
                else {
                    out.trust = "model";
                    warnings.push("trust claim downgraded to 'model': no archived tool output backs it");
                    this.memory.recordEvent("trust_downgrade", out.projectId, out.sessionId ?? null, { claimed: requestedTrust, reason: "no_tool_source" });
                }
            }
            else if (requestedTrust === "external") {
                out.trust = "external";
            }
            else if (isUserSource) {
                // Model writing a record explicitly attributed to a real user message gets user trust for that record.
                out.trust = "user";
            }
            else if (isModelGroundedSource && requestedTrust === "model") {
                out.trust = "model";
            }
            else {
                out.trust = "model";
            }
            const effectiveTrust = String(out.trust);
            const trustedForPin = isTrustedForPin(effectiveTrust);
            if (out.pinned === true && !trustedForPin) {
                out.pinned = false;
                warnings.push("pinned flag ignored: pinning requires user-grounded provenance");
            }
        }
        return { input: out, warnings };
    }
    /** Resolves relative file refs against the project directory and registers current file hashes. */
    resolveAndTrackFileRefs(projectId, fileRefs, projectDir) {
        if (!fileRefs)
            return fileRefs;
        return fileRefs.map((ref) => {
            const abs = isAbsolute(ref) || !projectDir ? ref : resolve(projectDir, ref);
            try {
                if (this.cfg.environment.trackToolFiles && existsSync(abs))
                    this.environment.trackFile(projectId, abs);
            }
            catch {
                // Environment tracking is best-effort and must never block a memory write.
            }
            return abs;
        });
    }
    writeMemory(input, ctx = { actor: "model" }) {
        const resolvedRefs = this.resolveAndTrackFileRefs(input.projectId, input.fileRefs, ctx.projectDir);
        const { input: safe, warnings } = this.sanitizeWrite({ ...input, fileRefs: resolvedRefs }, ctx);
        const { record, created } = this.memory.insert(safe, { changedBy: ctx.actor });
        return { record, created, warnings };
    }
    applyMemoryOps(ops, context) {
        const results = [];
        const ctx = { actor: context.actor, projectDir: context.projectDir };
        const projectDir = context.projectDir;
        const visibility = {
            projectId: context.projectId,
            sessionId: context.sessionId ?? null,
            branchId: context.branchId ?? (context.sessionId ? context.sessionId : undefined),
        };
        const visibleRecord = (id) => {
            if (typeof id !== "string" || !id)
                return undefined;
            const rec = this.memory.get(id);
            return rec && isMemoryVisible(rec, visibility) ? rec : undefined;
        };
        const deny = (opName, id) => {
            results.push({ ok: false, op: opName, id: typeof id === "string" ? id : undefined, error: "memory not found" });
        };
        for (const raw of ops) {
            const op = raw;
            if (!op || typeof op.op !== "string") {
                results.push({ ok: false, op: "unknown", error: "each op needs an op field" });
                continue;
            }
            if (op.op === "verify") {
                const v = this.verify(context.projectId);
                results.push({ ok: true, op: "verify", record: undefined, created: false, error: undefined, relatedId: String(v.newIssues) });
                continue;
            }
            if (op.op === "repair") {
                const rec = visibleRecord(raw.id);
                if (!rec) {
                    deny("repair", raw.id);
                    continue;
                }
                let repairOp = raw;
                if (context.actor === "model" || context.actor === "tool") {
                    // Repair must obey the same trust rules as update/insert: no trust
                    // escalation, no pinning of untrusted records, and no rewriting a
                    // trusted record's meaning while keeping its trust.
                    const trusted = isTrustedForPin(rec.trust);
                    const next = { ...repairOp };
                    if (repairOp.patch && typeof repairOp.patch === "object") {
                        const patch = { ...repairOp.patch };
                        delete patch.trust;
                        const semantic = patch.content !== undefined ||
                            patch.category !== undefined ||
                            patch.sourceMessageId !== undefined ||
                            patch.sourceRef !== undefined;
                        if (trusted && semantic) {
                            patch.trust = "model";
                            patch.pinned = false;
                            this.memory.recordEvent("trust_downgrade", context.projectId, context.sessionId ?? null, {
                                memoryId: rec.id,
                                reason: "trusted_record_repaired_without_user_provenance",
                            });
                        }
                        else if (patch.pinned === true && !trusted) {
                            patch.pinned = false;
                            this.memory.recordEvent("trust_downgrade", context.projectId, context.sessionId ?? null, {
                                memoryId: rec.id,
                                reason: "repair_pin_without_provenance",
                            });
                        }
                        next.patch = patch;
                    }
                    if (repairOp.newRecord && typeof repairOp.newRecord === "object") {
                        const nr = { ...repairOp.newRecord };
                        const claimedTrusted = nr.trust === "user" || nr.trust === "project" || nr.trust === "system" || nr.trust === "developer";
                        if (trusted || claimedTrusted || nr.pinned === true) {
                            this.memory.recordEvent("trust_downgrade", context.projectId, context.sessionId ?? null, {
                                memoryId: rec.id,
                                reason: "repair_supersede_without_user_provenance",
                            });
                        }
                        nr.trust = "model";
                        nr.pinned = false;
                        next.newRecord = nr;
                    }
                    repairOp = next;
                }
                const r = this.repair(context.projectId, [repairOp], context.actor);
                const first = r[0];
                results.push({ ok: first?.ok ?? false, op: "repair", id: first?.id, record: first?.recordId ? this.memory.get(first.recordId) : undefined, error: first?.error });
                continue;
            }
            if (op.op === "update") {
                const existing = visibleRecord(raw.id);
                if (!existing) {
                    deny("update", raw.id);
                    continue;
                }
                if (raw.patch && typeof raw.patch === "object") {
                    // Trust isolation for updates: a model/tool actor cannot escalate trust,
                    // pin a model-authored record, rewrite provenance, or silently rewrite the
                    // content of a trusted (user/project/system/developer) record while keeping its trust.
                    const copy = { ...raw };
                    const patch = { ...raw.patch };
                    if (context.actor === "model" || context.actor === "tool") {
                        delete patch.trust;
                        const trustedExisting = existing.trust === "user" || existing.trust === "project" || existing.trust === "system" || existing.trust === "developer";
                        const semanticChange = patch.content !== undefined ||
                            patch.category !== undefined ||
                            patch.sourceMessageId !== undefined ||
                            patch.sourceRef !== undefined;
                        if (trustedExisting && semanticChange) {
                            patch.trust = "model";
                            patch.pinned = false;
                            this.memory.recordEvent("trust_downgrade", context.projectId, context.sessionId ?? null, {
                                memoryId: existing.id,
                                reason: "trusted_record_rewritten_without_user_provenance",
                            });
                        }
                        else if (patch.pinned === true && !trustedExisting) {
                            patch.pinned = false;
                            this.memory.recordEvent("trust_downgrade", context.projectId, context.sessionId ?? null, {
                                memoryId: existing.id,
                                reason: "pin_update_without_provenance",
                            });
                        }
                    }
                    if (patch.fileRefs)
                        patch.fileRefs = this.resolveAndTrackFileRefs(context.projectId, patch.fileRefs, projectDir);
                    copy.patch = patch;
                    const res = this.memory.applyBatch([copy], context.projectId, context.sessionId ?? null, context.actor);
                    results.push(res[0]);
                    continue;
                }
            }
            if (op.op === "supersede" && !visibleRecord(raw.oldId)) {
                deny("supersede", raw.oldId);
                continue;
            }
            if (op.op === "insert" || op.op === "write" || (op.op === "supersede" && raw.record)) {
                const rec = raw.record;
                if (rec) {
                    const refs = this.resolveAndTrackFileRefs(context.projectId, rec.fileRefs, projectDir);
                    const { input: safe, warnings } = this.sanitizeWrite({
                        ...rec,
                        fileRefs: refs,
                        projectId: context.projectId,
                        sessionId: context.sessionId ?? null,
                    }, ctx);
                    const copy = { ...raw };
                    copy.record = safe;
                    const res = this.memory.applyBatch([copy], context.projectId, context.sessionId ?? null, context.actor);
                    const r = res[0];
                    if (warnings.length && r)
                        r.error = r.ok ? undefined : r.error;
                    results.push(r);
                    continue;
                }
            }
            if (op.op === "merge") {
                const ids = Array.isArray(raw.ids) ? raw.ids.map(String) : [];
                if (ids.length === 0 || ids.some((id) => !visibleRecord(id))) {
                    deny("merge");
                    continue;
                }
                const records = ids.map((id) => visibleRecord(id)).filter(Boolean);
                const primary = records[0];
                const mergeOpts = {
                    content: typeof raw.content === "string" ? raw.content : undefined,
                    category: typeof raw.category === "string" ? raw.category : undefined,
                    importance: typeof raw.importance === "number" ? raw.importance : undefined,
                    reason: typeof raw.reason === "string" ? raw.reason : undefined,
                    changedBy: context.actor,
                };
                if (context.actor === "model" || context.actor === "tool") {
                    // Model/tool merges must not launder trust or inherit a pin: merging into a
                    // trusted primary rewrites it as model content (downgrade + unpin), and a
                    // pin on a secondary record is never transferred to an untrusted primary.
                    const trustedPrimary = !!primary && isTrustedForPin(primary.trust);
                    const anyPinned = records.some((r) => r.pinned);
                    if (trustedPrimary) {
                        mergeOpts.trust = "model";
                        mergeOpts.pinned = false;
                        this.memory.recordEvent("trust_downgrade", context.projectId, context.sessionId ?? null, {
                            memoryId: primary.id,
                            reason: "trusted_record_merged_without_user_provenance",
                        });
                    }
                    else if (anyPinned || primary?.pinned) {
                        mergeOpts.pinned = false;
                        this.memory.recordEvent("trust_downgrade", context.projectId, context.sessionId ?? null, {
                            memoryId: primary?.id ?? ids[0],
                            reason: "merge_pin_inheritance_blocked",
                        });
                    }
                }
                const merged = this.memory.merge(ids, mergeOpts);
                results.push(merged
                    ? { ok: true, op: "merge", id: merged.id, record: merged }
                    : { ok: false, op: "merge", error: "memories not found" });
                continue;
            }
            if (op.op === "invalidate" || op.op === "archive" || op.op === "retrieve") {
                if (!visibleRecord(raw.id)) {
                    deny(op.op, raw.id);
                    continue;
                }
            }
            if (op.op === "supersede") {
                if (!visibleRecord(raw.oldId) || (raw.newId !== undefined && !visibleRecord(raw.newId))) {
                    deny("supersede", raw.oldId);
                    continue;
                }
            }
            const batch = this.memory.applyBatch([raw], context.projectId, context.sessionId ?? null, context.actor);
            results.push(batch[0]);
        }
        return results;
    }
    // ---------------------------------------------------------------- context
    compileContext(req) {
        const now = req.now ?? this.now();
        const taskText = req.taskText ??
            [...req.messages].reverse().find((m) => m.role === "user")?.text ??
            "";
        const promptOptimization = optimizeSystemPrompt(req.system, taskText, this.cfg);
        const blockOpts = {
            projectId: req.projectId,
            sessionId: req.sessionId,
            branchId: req.branchId,
            maxTokens: this.cfg.memoryInjection.maxTokens,
            maxRecords: this.cfg.memoryInjection.maxRecords,
            minImportance: this.cfg.memoryInjection.minImportance,
            includeCategories: this.cfg.memoryInjection.includeCategories,
            queryText: taskText,
            files: req.files,
            errorText: req.errorText,
            taskId: req.taskId,
            autoRetrieveLimit: this.cfg.memoryInjection.autoRetrieveLimit,
            taskSelection: this.cfg.memoryInjection.taskSelection,
            focusedFallbackRecords: this.cfg.memoryInjection.focusedFallbackRecords,
            now,
        };
        const block = this.retrieval.buildMemoryBlock(blockOpts);
        if (block.overflow) {
            this.verification.createIssue(req.projectId, null, "pinned_over_budget", `Pinned memory block (${block.tokens} tokens, ${block.recordIds.length} records) exceeds memoryInjection limits (maxTokens=${this.cfg.memoryInjection.maxTokens}, maxRecords=${this.cfg.memoryInjection.maxRecords}). No instruction was dropped.`);
            this.metrics.recordEvent("memory_budget_overflow", { sessionId: req.sessionId, projectId: req.projectId, data: { tokens: block.tokens } });
        }
        const activeTaskCount = this.memory
            .list({ projectId: req.projectId, sessionId: req.sessionId, branchId: req.branchId, statuses: ["active"], categories: ["TODO", "In Progress", "Blockers", "Next Steps"] }, { limit: 5 })
            .length;
        const lastUserTokens = estimateTokens(taskText);
        const toolCount = req.messages.filter((m) => m.role === "tool").length;
        const signals = {
            messageCount: req.messages.length,
            pendingCount: (req.pending ?? []).length,
            activeMemoryCount: block.recordIds.length,
            hasErrors: !!req.errorText || req.messages.slice(-3).some((m) => /error|exception|traceback|failed/i.test(m.text ?? "")),
            hasOpenTasks: activeTaskCount > 0,
            userMessageTokens: lastUserTokens,
            toolHeavy: toolCount > 0 && toolCount >= req.messages.length / 3,
        };
        const ctxState = this.readContextState(req.sessionId);
        const budget = decideBudget({
            config: this.cfg,
            modelLimitTokens: req.modelLimitTokens,
            signals,
            previousTierTokens: ctxState?.tierTokens,
            previousOverBudget: ctxState?.overBudget,
        });
        const plan = compileContext({
            sessionId: req.sessionId,
            projectId: req.projectId,
            system: promptOptimization.system.map((p) => ({ text: p.text })),
            messages: req.messages,
            memoryBlock: { text: block.text, tokens: block.tokens, versionHash: block.versionHash },
            pending: req.pending ?? [],
            budgetTokens: budget.budgetTokens,
            budgetReason: budget.reason,
            config: this.cfg,
            removedSystemTokens: promptOptimization.removedTokens,
            removedSystemSources: promptOptimization.removedSources,
            isArchived: req.isArchived ?? ((id) => this.archive.hasArchivedMessage(id) || !!this.journal.getMessage(id)),
            stickyCompressedIds: ctxState?.compressedIds,
            stickyDropWatermarkId: ctxState?.dropWatermarkId,
            now,
        });
        this.metrics.recordEvent("context_compile", {
            sessionId: req.sessionId,
            projectId: req.projectId,
            data: {
                beforeTokens: plan.estimatedTokensBefore,
                afterTokens: plan.estimatedTokensAfter,
                budgetTokens: plan.budgetTokens,
                memoryBlockTokens: block.tokens,
                memoryBlockVersion: block.versionHash,
                dropped: plan.dropMessageIds.length,
                compressed: plan.compressMessageIds.length,
                injectedPending: plan.injectedPending.length,
                removedSystemTokens: plan.removedSystemTokens,
                overBudget: plan.overBudget,
            },
        });
        if (plan.overBudget) {
            this.metrics.recordEvent("context_over_budget", { sessionId: req.sessionId, projectId: req.projectId, data: { budget: plan.budgetTokens, after: plan.estimatedTokensAfter } });
        }
        // Persist sticky budget + monotonic compression/drop state for the next request of this session.
        if (this.cfg.budgets.stickyTier || plan.compressMessageIds.length > 0 || plan.dropMessageIds.length > 0 || ctxState?.dropWatermarkId) {
            const merged = [...new Set([...(ctxState?.compressedIds ?? []), ...plan.compressMessageIds])];
            this.writeContextState(req.sessionId, {
                tierTokens: budget.tierTokens,
                overBudget: plan.overBudget,
                compressedIds: merged.slice(-400),
                dropWatermarkId: plan.dropMessageIds.length > 0 ? plan.dropMessageIds[plan.dropMessageIds.length - 1] : ctxState?.dropWatermarkId,
            });
        }
        return {
            plan,
            optimizedSystem: promptOptimization.system,
            promptOptimization,
            memoryBlock: block,
            budget,
            findings: promptOptimization.findings,
            memoryRecordCount: block.recordIds.length,
        };
    }
    contextStateKey(sessionId) {
        return `context_state:${sessionId}`;
    }
    readContextState(sessionId) {
        try {
            const row = this.db.get("SELECT value FROM meta WHERE key = ?", this.contextStateKey(sessionId));
            if (!row)
                return undefined;
            const parsed = JSON.parse(row.value);
            return {
                tierTokens: typeof parsed.tierTokens === "number" ? parsed.tierTokens : undefined,
                overBudget: parsed.overBudget === true,
                compressedIds: Array.isArray(parsed.compressedIds) ? parsed.compressedIds.filter((x) => typeof x === "string") : undefined,
                dropWatermarkId: typeof parsed.dropWatermarkId === "string" ? parsed.dropWatermarkId : undefined,
            };
        }
        catch {
            return undefined;
        }
    }
    writeContextState(sessionId, state) {
        try {
            this.db.run("INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)", this.contextStateKey(sessionId), JSON.stringify(state));
        }
        catch {
            // best effort: state persistence must never break a request
        }
    }
    // ---------------------------------------------------------------- cost/metrics
    recordUsage(input) {
        const pricing = input.provider && input.model ? lookupPricing(this.cfg.cacheOptimizer.pricing, input.provider, input.model) : undefined;
        return this.metrics.recordRequest({ ...input, pricing });
    }
    stats(filter = {}) {
        const stats = this.metrics.getStats(filter);
        const clauses = [];
        const params = [];
        if (filter.sessionId) {
            clauses.push("session_id = ?");
            params.push(filter.sessionId);
        }
        if (filter.projectId) {
            clauses.push("project_id = ?");
            params.push(filter.projectId);
        }
        const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = this.db.all(`SELECT state, COUNT(*) c FROM messages ${where} GROUP BY state`, ...params);
        let pending = 0;
        for (const r of rows)
            if (["received", "queued", "in_flight", "failed", "delivery_unknown"].includes(r.state))
                pending += r.c;
        stats.pendingMessages = pending;
        stats.messageStates = Object.fromEntries(rows.map((r) => [r.state, r.c]));
        return stats;
    }
    // ---------------------------------------------------------------- verification
    verify(projectId) {
        return this.verification.verify(projectId);
    }
    repair(projectId, ops, actor = "model") {
        return this.verification.repair(projectId, ops, actor);
    }
    // ---------------------------------------------------------------- environment
    trackFile(projectId, path) {
        return this.environment.trackFile(projectId, path);
    }
    revalidateEnvironment(projectId) {
        return this.environment.revalidate(projectId);
    }
    /** Resolves the original source of a memory record (conversation message, tool output, or file). */
    getMemorySource(memoryId) {
        const rec = this.memory.get(memoryId);
        if (!rec)
            return undefined;
        if (rec.sourceRef) {
            const src = this.archive.getSource(rec.sourceRef, rec.projectId);
            if (src)
                return { ref: rec.sourceRef, kind: src.kind, id: src.id, text: src.text, label: src.label };
        }
        if (rec.sourceMessageId) {
            const src = this.archive.getSource(`message:${rec.sourceMessageId}`, rec.projectId);
            if (src)
                return { ref: `message:${rec.sourceMessageId}`, kind: src.kind, id: src.id, text: src.text, label: src.label };
        }
        return { ref: rec.sourceRef, kind: "unknown", id: null, text: "", label: "" };
    }
}
export { computeCost };
