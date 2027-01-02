import { basename } from "node:path";
import { sha256 } from "./ids.js";
import { isMemoryVisible } from "./memory.js";
import { estimateTokens } from "./token.js";
const SENSITIVE_TRUST = new Set(["system", "developer", "user", "project"]);
const GOAL_CATEGORIES = new Set(["Goals"]);
const PENDING_TASK_CATEGORIES = new Set(["TODO", "Next Steps", "Pending Requests", "Blockers", "Subgoals"]);
const GUARDRAIL_CATEGORIES = new Set([
    "User Instructions",
    "Hard Constraints",
    "Forbidden Actions",
    "Verification Requirements",
]);
const TASK_DOMAIN_CATEGORIES = new Set([
    "Goals", "Subgoals", "TODO", "In Progress", "Completed Tasks", "Next Steps", "Pending Requests", "Blockers", "Dependencies",
]);
const STOP_WORDS = new Set([
    "the", "and", "for", "with", "that", "this", "from", "into", "when", "then", "than", "not", "are", "was", "were",
    "have", "has", "had", "but", "you", "your", "our", "its", "can", "will", "should", "must", "all", "any", "use",
    "using", "run", "fix", "add", "update", "check", "please", "now", "how", "why", "what", "which", "where",
    "continue", "task", "tasks", "src", "lib", "app", "index", "file", "files", "ts", "tsx", "js", "jsx",
    "bir", "ile", "için", "olan", "ama", "daha", "gibi", "bu", "şu", "çok", "sonra", "önce", "değil", "var", "yok",
]);
function matchTokens(text) {
    return (text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
}
function keywordOverlap(text, queryTokens) {
    if (queryTokens.size === 0)
        return 0;
    const seen = new Set(matchTokens(text));
    let hits = 0;
    for (const t of queryTokens)
        if (seen.has(t))
            hits++;
    return hits;
}
/**
 * Deterministic retrieval engine (FTS5 + LIKE fallback + metadata + recency +
 * importance + task/file relationships). No embedding model or extra LLM call.
 */
export class RetrievalEngine {
    store;
    now;
    constructor(store, options) {
        this.store = store;
        this.now = options?.now ?? (() => Date.now());
    }
    search(query, filter, opts) {
        return this.store.search(query, filter, { ...opts, now: this.now() });
    }
    retrieve(ids, filter) {
        const out = [];
        for (const id of ids) {
            // Check visibility before marking usage so foreign ids have no side effects.
            const existing = this.store.get(id);
            if (!existing || (filter && !isMemoryVisible(existing, filter)))
                continue;
            const rec = this.store.retrieve(id);
            if (rec)
                out.push(rec);
        }
        return out;
    }
    /**
     * Builds the deterministic, cache-stable memory block injected into the
     * request. Pinned records are always included, even if they exceed the
     * configured token budget (overflow is flagged, never silently truncated).
     *
     * Selection order:
     *  - "focused" (default): pinned -> current task + linked records
     *    (taskId / relatedIds / shared fileRefs) -> active Goals -> trusted
     *    guardrail categories -> auto-retrieval keyword/file hits. Unrelated open
     *    tasks and unrelated high-importance records are left out (accessible via
     *    memory_search), so the block stays small when the task list grows.
     *  - "all": pinned -> auto-retrieval -> all Goals/Subgoals -> importance/trust fill.
     */
    buildMemoryBlock(opts) {
        const filter = {
            projectId: opts.projectId,
            sessionId: opts.sessionId ?? null,
            branchId: opts.branchId ?? (opts.sessionId ?? undefined),
            statuses: ["active"],
        };
        const active = this.store.list(filter, { limit: 500 });
        const activeById = new Map(active.map((r) => [r.id, r]));
        const pinned = active.filter((r) => r.pinned).sort(compareRecords);
        const includeCategories = opts.includeCategories;
        const passesCategory = (r) => !includeCategories || includeCategories.length === 0 || includeCategories.includes(r.category);
        const minImportance = opts.minImportance ?? 0;
        const taskSelection = opts.taskSelection ?? "focused";
        const maxRecords = Math.max(1, opts.maxRecords);
        const maxTokens = Math.max(1, opts.maxTokens);
        const header = "## Adaptive Memory";
        const lines = [];
        const chosen = [];
        const chosenIds = new Set();
        // The final block includes a version-hash header line and newline separators; account
        // for the actual joined text so budget checks and pinned-overflow detection are accurate.
        const headerPlaceholder = `${header} v0000000000000000 (ids are stable; use the memory tool to update/merge/invalidate)`;
        const tokensForLines = (candidateLines) => estimateTokens([headerPlaceholder, ...candidateLines].join("\n"));
        let tokensUsed = estimateTokens(headerPlaceholder);
        let overflow = false;
        // 1) Pinned records are protected; include all of them even past maxRecords/maxTokens.
        for (const rec of pinned) {
            lines.push(formatRecord(rec));
            chosen.push(rec);
            chosenIds.add(rec.id);
        }
        tokensUsed = tokensForLines(lines);
        if (tokensUsed > maxTokens || pinned.length > maxRecords)
            overflow = true;
        const addIfFits = (rec) => {
            if (rec.pinned || chosenIds.has(rec.id) || !passesCategory(rec))
                return false;
            if (chosen.length >= maxRecords)
                return false;
            const line = formatRecord(rec);
            const nextTokens = tokensForLines([...lines, line]);
            if (nextTokens > maxTokens)
                return false;
            lines.push(line);
            chosen.push(rec);
            chosenIds.add(rec.id);
            tokensUsed = nextTokens;
            return true;
        };
        const autoLimit = opts.autoRetrieveLimit ?? 8;
        const hasQuerySignals = Boolean((opts.queryText && opts.queryText.trim()) || (opts.files && opts.files.length) || (opts.errorText && opts.errorText.trim()) || opts.taskId);
        const addAutoRetrievalHits = (autoOpts) => {
            const added = [];
            if (autoLimit <= 0 || !hasQuerySignals)
                return added;
            const auto = this.autoRetrieve({
                projectId: opts.projectId,
                sessionId: opts.sessionId ?? null,
                branchId: opts.branchId,
                queryText: opts.queryText ?? "",
                files: opts.files,
                errorText: opts.errorText,
                taskId: opts.taskId,
                limit: Math.min(autoLimit, maxRecords),
                taskSelection,
                focusedIds: autoOpts.focusedIds,
            });
            for (const hit of auto.results) {
                const rec = activeById.get(hit.record.id) ?? hit.record;
                if (rec.pinned || chosenIds.has(rec.id) || !passesCategory(rec))
                    continue;
                if (chosen.length >= maxRecords)
                    break;
                if (addIfFits(rec))
                    added.push(rec);
            }
            return added;
        };
        if (taskSelection === "focused") {
            const candidates = active.filter((r) => !r.pinned && passesCategory(r));
            // 2) Pick the current task deterministically: explicit taskId -> latest "In Progress"
            //    -> best keyword/file-matching pending task -> best pending task when no query signals.
            const seeds = [];
            const seedIds = new Set();
            const addSeed = (r) => {
                if (!r || r.pinned || seedIds.has(r.id) || !passesCategory(r))
                    return;
                seedIds.add(r.id);
                seeds.push(r);
            };
            if (opts.taskId) {
                for (const r of candidates.filter((r) => r.taskId === opts.taskId).sort(compareRecords).slice(0, 5))
                    addSeed(r);
            }
            if (seeds.length === 0) {
                const inProgress = candidates
                    .filter((r) => r.category === "In Progress")
                    .sort((a, b) => b.updatedAt - a.updatedAt || compareRecords(a, b));
                if (inProgress.length > 0)
                    addSeed(inProgress[0]);
            }
            if (seeds.length === 0) {
                const qTokens = new Set([
                    ...matchTokens(opts.queryText ?? ""),
                    ...matchTokens(opts.errorText ?? ""),
                    ...(opts.files ?? []).flatMap((f) => matchTokens(basename(f))),
                ]);
                const pool = candidates.filter((r) => PENDING_TASK_CATEGORIES.has(r.category));
                if (pool.length > 0) {
                    const scored = pool
                        .map((r) => ({
                        r,
                        overlap: keywordOverlap(`${r.category} ${r.content} ${r.fileRefs.map((f) => basename(f)).join(" ")}`, qTokens),
                    }))
                        .sort((a, b) => b.overlap - a.overlap || compareRecords(a.r, b.r) || b.r.updatedAt - a.r.updatedAt);
                    const best = scored[0];
                    // With query signals and zero overlap, no task is clearly current: rely on
                    // Goals/guardrails/keyword hits instead of injecting an unrelated task.
                    if (best.overlap > 0 || qTokens.size === 0)
                        addSeed(best.r);
                }
            }
            // Expand one hop from the given sources: explicit relatedIds (both directions) ->
            // same taskId group -> shared fileRefs. Links preserve the selected chain and
            // are bounded by the caller's maxRecords/maxTokens through addIfFits.
            // With explicitOnly, only explicit relatedIds are followed (no same-taskId or
            // shared-file expansion), so an incidental keyword hit cannot drag in a whole
            // unrelated task chain.
            const oneHopLinks = (sources, linkOpts) => {
                const explicitOnly = linkOpts?.explicitOnly === true;
                const sourceIds = new Set(sources.map((r) => r.id));
                const linked = new Map();
                const considerLink = (rec, priority) => {
                    if (!rec || rec.pinned || sourceIds.has(rec.id) || chosenIds.has(rec.id) || !passesCategory(rec))
                        return;
                    const existing = linked.get(rec.id);
                    if (existing) {
                        if (priority < existing.priority)
                            existing.priority = priority;
                        return;
                    }
                    linked.set(rec.id, { rec, priority });
                };
                for (const seed of sources) {
                    for (const relatedId of seed.relatedIds)
                        considerLink(activeById.get(relatedId), 0);
                    for (const rec of candidates) {
                        if (rec.relatedIds.includes(seed.id))
                            considerLink(rec, 0);
                    }
                    if (explicitOnly)
                        continue;
                    if (seed.taskId) {
                        for (const rec of candidates) {
                            if (rec.taskId === seed.taskId)
                                considerLink(rec, 1);
                        }
                    }
                    if (seed.fileRefs.length > 0) {
                        const files = new Set(seed.fileRefs);
                        const shared = candidates
                            .filter((rec) => rec.id !== seed.id && rec.fileRefs.some((f) => files.has(f)))
                            .sort(compareRecords)
                            .slice(0, 4);
                        for (const rec of shared)
                            considerLink(rec, 2);
                    }
                }
                return [...linked.values()].sort((a, b) => a.priority - b.priority || compareRecords(a.rec, b.rec)).map((x) => x.rec);
            };
            // 3) Seeds + one-hop links around the current task.
            for (const rec of [...seeds, ...oneHopLinks(seeds)])
                addIfFits(rec);
            // 4) Active Goals give direction; trusted guardrails are always worth their small size.
            const goals = candidates.filter((r) => GOAL_CATEGORIES.has(r.category) && !chosenIds.has(r.id)).sort(compareRecords);
            for (const rec of goals)
                addIfFits(rec);
            const guardrails = candidates
                .filter((r) => GUARDRAIL_CATEGORIES.has(r.category) && SENSITIVE_TRUST.has(r.trust) && !chosenIds.has(r.id))
                .sort(compareRecords);
            for (const rec of guardrails)
                addIfFits(rec);
            // 5) Deterministic keyword/file auto-retrieval (no structural all-task dump).
            //    If a keyword hit explicitly links records (decision, blocker, ...),
            //    bring those along so the model can answer without an extra lookup.
            const autoAdded = addAutoRetrievalHits({ focusedIds: [...chosenIds] });
            for (const rec of oneHopLinks(autoAdded, { explicitOnly: true }))
                addIfFits(rec);
            // 6) If no current task was identified at all (simple sessions without task markers),
            //    keep a bounded number of high-importance non-task records as a safe fallback.
            //    When a task chain exists, unrelated records stay out and remain searchable.
            const fallbackLimit = Math.max(0, opts.focusedFallbackRecords ?? 5);
            if (seeds.length === 0 && fallbackLimit > 0) {
                const taskDomainIds = new Set(active.filter((r) => TASK_DOMAIN_CATEGORIES.has(r.category)).map((r) => r.id));
                const taskLinkedIds = new Set();
                for (const r of active) {
                    if (!taskDomainIds.has(r.id))
                        continue;
                    for (const id of r.relatedIds)
                        taskLinkedIds.add(id);
                }
                const extras = active
                    .filter((r) => !r.pinned && !chosenIds.has(r.id) && !taskDomainIds.has(r.id))
                    .filter((r) => !r.taskId && !taskLinkedIds.has(r.id) && !r.relatedIds.some((id) => taskDomainIds.has(id)))
                    .filter((r) => r.importance >= minImportance && passesCategory(r))
                    .sort((a, b) => {
                    const sa = a.importance + (SENSITIVE_TRUST.has(a.trust) ? 0.1 : 0);
                    const sb = b.importance + (SENSITIVE_TRUST.has(b.trust) ? 0.1 : 0);
                    if (sb !== sa)
                        return sb - sa;
                    return compareRecords(a, b);
                })
                    .slice(0, fallbackLimit);
                for (const rec of extras)
                    addIfFits(rec);
            }
        }
        else {
            // Legacy "all" selection: pinned -> auto-retrieval -> Goals/Subgoals -> importance/trust fill.
            addAutoRetrievalHits({});
            const goals = active
                .filter((r) => !r.pinned && !chosenIds.has(r.id) && (r.category === "Goals" || r.category === "Subgoals") && passesCategory(r))
                .sort(compareRecords);
            for (const rec of goals) {
                if (chosen.length >= maxRecords)
                    break;
                addIfFits(rec);
            }
            const candidates = active
                .filter((r) => !r.pinned && !chosenIds.has(r.id))
                .filter((r) => r.importance >= minImportance)
                .filter(passesCategory)
                .sort((a, b) => {
                const sa = a.importance + (SENSITIVE_TRUST.has(a.trust) ? 0.1 : 0);
                const sb = b.importance + (SENSITIVE_TRUST.has(b.trust) ? 0.1 : 0);
                if (sb !== sa)
                    return sb - sa;
                return compareRecords(a, b);
            });
            for (const rec of candidates) {
                if (chosen.length >= maxRecords)
                    break;
                addIfFits(rec);
            }
        }
        if (chosen.length === 0) {
            return { text: "", tokens: 0, recordIds: [], versionHash: "", overflow: false };
        }
        // Pinned part first (fixed order), then injected active records in priority order.
        const ordered = [...pinned.filter((r) => chosenIds.has(r.id)), ...chosen.filter((r) => !r.pinned)];
        const versionHash = sha256(ordered.map((r) => `${r.id}:${r.version}`).join("|")).slice(0, 16);
        const textLines = [
            `${header} v${versionHash} (ids are stable; use the memory tool to update/merge/invalidate)`,
            ...ordered.map(formatRecord),
        ];
        if (overflow) {
            textLines.push("> WARNING: protected pinned memory exceeds the configured memory budget (maxTokens/maxRecords). Do not drop pinned instructions; increase memoryInjection limits or resolve the overflow with the user.");
        }
        const text = textLines.join("\n");
        const tokens = estimateTokens(text);
        return { text, tokens, recordIds: ordered.map((r) => r.id), versionHash, overflow };
    }
    /**
     * Automatic retrieval combining last user messages, active task fields,
     * files and error text. Deterministic: only FTS/metadata scoring.
     */
    autoRetrieve(opts) {
        const limit = Math.max(1, Math.min(30, opts.limit ?? 8));
        const filter = {
            projectId: opts.projectId,
            sessionId: opts.sessionId ?? null,
            branchId: opts.branchId ?? (opts.sessionId ?? undefined),
            statuses: ["active"],
        };
        const picked = new Map();
        const focusedMode = opts.taskSelection === "focused";
        const focusedSet = new Set(opts.focusedIds ?? []);
        // 1) Structural pass. In focused mode only pinned + already-selected focused ids
        //    qualify; unrelated Goals/active tasks are not injected just for existing.
        const structural = this.store.list(filter, { limit: 60 });
        // When called by buildMemoryBlock, focusedIds/pinned are already in the memory block.
        // Do not count them against the auto-retrieval limit or they can starve new search hits.
        const preselected = focusedMode && opts.focusedIds ? new Set([...focusedSet, ...structural.filter((r) => r.pinned).map((r) => r.id)]) : new Set();
        const goalCategories = new Set(["Goals", "Subgoals"]);
        const activeTaskCategories = ["In Progress", "TODO", "Blockers", "Next Steps", "User Instructions", "Hard Constraints", "Forbidden Actions"];
        for (const r of structural) {
            if (picked.size >= limit)
                break;
            if (preselected.has(r.id))
                continue;
            if (r.pinned) {
                picked.set(r.id, { record: r, reason: "pinned" });
            }
            else if (focusedMode) {
                if (focusedSet.has(r.id))
                    picked.set(r.id, { record: r, reason: "focused" });
            }
            else if (goalCategories.has(r.category)) {
                picked.set(r.id, { record: r, reason: "goal" });
            }
            else if (activeTaskCategories.includes(r.category) && r.importance >= 0.6) {
                picked.set(r.id, { record: r, reason: "active-task" });
            }
        }
        // 2) Metadata: explicit task id.
        if (opts.taskId) {
            for (const r of this.store.list({ ...filter, taskId: opts.taskId }, { limit: 5 })) {
                if (!preselected.has(r.id) && !picked.has(r.id))
                    picked.set(r.id, { record: r, reason: "task" });
            }
        }
        // 3) File references from tracked memory.
        for (const file of opts.files ?? []) {
            if (picked.size >= limit)
                break;
            for (const r of this.store.list({ ...filter, fileRef: file }, { limit: 3 })) {
                if (!preselected.has(r.id) && !picked.has(r.id))
                    picked.set(r.id, { record: r, reason: `file:${basename(file)}` });
            }
        }
        // 4) Keyword/FTS search over the meaningful query tokens + file names + error text.
        //    Common words ("in", "to", "the", generic verbs/path noise) are dropped before
        //    the OR query so they cannot pull unrelated tasks/facts into the block.
        const queryParts = [opts.queryText, ...(opts.files ?? []).map((f) => basename(f)), opts.errorText ?? ""].filter(Boolean);
        const queryUsed = queryParts.join(" ").slice(0, 600);
        const queryTokens = new Set(matchTokens(queryUsed));
        const searchQuery = [...queryTokens].slice(0, 16).join(" ");
        if (searchQuery) {
            for (const hit of this.store.search(searchQuery, filter, { limit, now: this.now(), recordMetric: false })) {
                if (picked.size >= limit)
                    break;
                if (preselected.has(hit.record.id) || picked.has(hit.record.id))
                    continue;
                const hitText = `${hit.record.category} ${hit.record.content} ${hit.record.fileRefs.map((f) => basename(f)).join(" ")}`;
                if (keywordOverlap(hitText, queryTokens) === 0)
                    continue;
                picked.set(hit.record.id, { record: hit.record, reason: "search" });
            }
        }
        const results = [...picked.values()].slice(0, limit);
        this.store.recordEvent("auto_retrieval", opts.projectId, opts.sessionId ?? null, { count: results.length, query: queryUsed.slice(0, 160) });
        return { results, queryUsed };
    }
}
function compareRecords(a, b) {
    if (a.importance !== b.importance)
        return b.importance - a.importance;
    if (a.category !== b.category)
        return a.category.localeCompare(b.category);
    return a.id.localeCompare(b.id);
}
function formatRecord(r) {
    const content = r.content.replace(/\r\n/g, "\n").replace(/\n/g, "\n  ");
    const flags = [`id=${r.id}`, `[${r.category}]`];
    if (r.pinned)
        flags.push("[pinned]");
    if (r.trust === "user" || r.trust === "system" || r.trust === "project" || r.trust === "developer")
        flags.push(`[trust=${r.trust}]`);
    if (r.verification === "stale" || r.verification === "disputed")
        flags.push(`[${r.verification}]`);
    return `- ${flags.join(" ")} ${content}`;
}
