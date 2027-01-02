import { isMemoryVisible } from "./memory.js";
function truncate(text, max) {
    if (text.length <= max)
        return text;
    return `${text.slice(0, max)}\n...[truncated ${text.length - max} chars]`;
}
export function compactRecord(r, contentLimit = 600) {
    return {
        id: r.id,
        category: r.category,
        content: truncate(r.content, contentLimit),
        importance: r.importance,
        confidence: r.confidence,
        trust: r.trust,
        status: r.status,
        pinned: r.pinned,
        verification: r.verification,
        version: r.version,
        scope: r.scope,
        source: r.sourceMessageId ? `message:${r.sourceMessageId}` : r.sourceRef,
        related: r.relatedIds.length ? r.relatedIds : undefined,
        updatedAt: r.updatedAt,
    };
}
/**
 * Harness-independent implementation of the agent-driven memory tools.
 *
 * Tool consolidation (fewer tool schemas keep the cached prefix small):
 *  - `memory`        -> write/update/merge/invalidate/supersede/archive/retrieve/verify/repair (batch)
 *  - `memory_search` -> search/retrieve/list (metadata + FTS5, no extra LLM call)
 *  - `history`       -> history_search/history_retrieve/memory_get_source (raw archive access)
 */
export class MemoryToolService {
    engine;
    constructor(engine) {
        this.engine = engine;
    }
    responseCapChars() {
        const configured = Number(this.engine.cfg.tools?.maxResponseChars);
        return Number.isFinite(configured) && configured > 0 ? configured : 8_000;
    }
    historyRetrieveCapChars() {
        const configured = Number(this.engine.cfg.tools?.historyRetrieveMaxChars);
        const requested = Number.isFinite(configured) && configured > 0 ? configured : 6_000;
        // Leave room for JSON metadata so historyRetrieveMaxChars > maxResponseChars cannot
        // produce a serialized response cut mid-JSON by finish().
        return Math.max(128, Math.min(requested, this.responseCapChars() - 1_200));
    }
    sliceSourceText(text, opts) {
        const lines = text.split(/\r?\n/);
        const rawStart = Number(opts.lineStart);
        const rawEnd = Number(opts.lineEnd);
        const start = Number.isFinite(rawStart) && rawStart > 0 ? Math.max(1, Math.floor(rawStart)) : 1;
        const end = Number.isFinite(rawEnd) ? Math.min(lines.length, Math.floor(rawEnd)) : lines.length;
        let sliced = end < start || start > lines.length ? "" : lines.slice(start - 1, end).join("\n");
        let truncated = false;
        if (sliced.length > opts.maxChars) {
            truncated = true;
            sliced = `${sliced.slice(0, opts.maxChars)}\n...[truncated ${sliced.length - opts.maxChars} chars; total ${lines.length} lines; request narrower line_start/line_end slice]`;
        }
        return { text: sliced, totalLines: lines.length, truncated };
    }
    finish(payload, isError = false, maxChars) {
        const configured = Number(this.engine.cfg.tools?.maxResponseChars);
        const cap = maxChars && Number.isFinite(maxChars) && maxChars > 0
            ? maxChars
            : Number.isFinite(configured) && configured > 0
                ? configured
                : 8_000;
        return { content: truncate(JSON.stringify(payload), cap), isError };
    }
    memory(input, ctx) {
        const ops = Array.isArray(input?.ops) ? input.ops.slice(0, 50) : [];
        if (ops.length === 0)
            return this.finish({ ok: false, error: "ops must be a non-empty array" }, true);
        // Stamp new records with the journal sequence currently being served so checkpoint
        // rollback can archive exactly the records created after the reverted prompt.
        let latestSeq = null;
        if (ctx.sessionId) {
            try {
                const msgs = this.engine.journal.listMessages(ctx.sessionId);
                if (msgs.length > 0)
                    latestSeq = msgs[msgs.length - 1].seq;
            }
            catch {
                latestSeq = null;
            }
        }
        const normalized = normalizeMemoryOps(ops).map((op) => {
            // Long-term memory written through the tool is project-scoped unless the model explicitly asks for session/global scope.
            const withDefaultScope = (rec) => {
                if (!rec || typeof rec !== "object")
                    return rec;
                const r = rec;
                const out = r.scope === undefined ? { ...r, scope: "project" } : { ...r };
                // originSeq is internal provenance for checkpoint rollback; never trust a tool-provided value.
                delete out.originSeq;
                delete out.origin_seq;
                if (latestSeq !== null)
                    out.originSeq = latestSeq;
                return out;
            };
            if (op && typeof op === "object") {
                const copy = { ...op };
                if (copy.record)
                    copy.record = withDefaultScope(copy.record);
                if (copy.newRecord)
                    copy.newRecord = withDefaultScope(copy.newRecord);
                return copy;
            }
            return op;
        });
        const results = this.engine.applyMemoryOps(normalized, {
            projectId: ctx.projectId,
            sessionId: ctx.sessionId ?? null,
            branchId: ctx.branchId,
            actor: "model",
            projectDir: ctx.projectDir,
        });
        this.engine.metrics.recordEvent("memory_tool_call", {
            sessionId: ctx.sessionId ?? null,
            projectId: ctx.projectId,
            data: { tool: "memory", ops: ops.length },
        });
        const compact = results.map((r) => ({
            ok: r.ok,
            op: r.op,
            id: r.id,
            created: r.created,
            error: r.error,
            record: r.record ? compactRecord(r.record, 300) : undefined,
        }));
        return this.finish({ ok: results.every((r) => r.ok), results: compact }, results.some((r) => !r.ok));
    }
    memorySearch(input, ctx) {
        this.engine.metrics.recordEvent("memory_tool_call", { sessionId: ctx.sessionId ?? null, projectId: ctx.projectId, data: { tool: "memory_search" } });
        const limit = Math.max(1, Math.min(30, Number(input?.limit ?? 10) || 10));
        const visibility = {
            projectId: ctx.projectId,
            sessionId: ctx.sessionId ?? null,
            branchId: ctx.branchId ?? (ctx.sessionId ? ctx.sessionId : undefined),
        };
        if (Array.isArray(input?.retrieve) && input.retrieve.length > 0) {
            const records = this.engine.retrieval.retrieve(input.retrieve.slice(0, 20).map(String), visibility);
            return this.finish({ ok: true, results: records.map((r) => compactRecord(r, 2000)) });
        }
        const filter = {
            projectId: ctx.projectId,
            sessionId: ctx.sessionId ?? null,
            branchId: ctx.branchId ?? (ctx.sessionId ? ctx.sessionId : undefined),
            categories: Array.isArray(input?.categories) ? input.categories.map(String).slice(0, 20) : undefined,
            statuses: Array.isArray(input?.statuses) ? input.statuses.map(String) : undefined,
            pinnedOnly: input?.pinned_only === true,
            includeArchived: input?.include_archived === true,
        };
        const query = typeof input?.query === "string" ? input.query : "";
        const hits = this.engine.retrieval.search(query, filter, { limit });
        return this.finish({
            ok: true,
            results: hits.map((h) => ({ ...compactRecord(h.record), score: Math.round(h.score * 1000) / 1000, matchedBy: h.matchedBy })),
        });
    }
    history(input, ctx) {
        this.engine.metrics.recordEvent("memory_tool_call", { sessionId: ctx.sessionId ?? null, projectId: ctx.projectId, data: { tool: "history", action: input?.action ?? "search" } });
        const action = input?.action ?? "search";
        const retrieveMax = this.historyRetrieveCapChars();
        if (action === "source" || input?.memory_id) {
            const memoryId = String(input?.memory_id ?? input?.ref ?? "");
            const rec = this.engine.memory.get(memoryId);
            const visible = rec && isMemoryVisible(rec, { projectId: ctx.projectId, sessionId: ctx.sessionId ?? null, branchId: ctx.branchId ?? (ctx.sessionId ? ctx.sessionId : undefined) });
            const src = visible ? this.engine.getMemorySource(memoryId) : undefined;
            if (!src)
                return this.finish({ ok: false, error: "memory not found" }, true);
            const sliced = this.sliceSourceText(src.text, { lineStart: input?.line_start, lineEnd: input?.line_end, maxChars: retrieveMax });
            return this.finish({ ok: true, ref: src.ref, kind: src.kind, label: src.label, totalLines: sliced.totalLines, text: sliced.text, truncated: sliced.truncated });
        }
        if (action === "retrieve" || input?.ref) {
            const ref = String(input?.ref ?? input?.id ?? "");
            if (!ref)
                return this.finish({ ok: false, error: "ref, id or memory_id is required" }, true);
            const rawId = ref.replace(/^(tool|output|message):/, "");
            const slice = !ref.startsWith("message:")
                ? this.engine.archive.getToolOutputSlice(rawId, { lineStart: input?.line_start, lineEnd: input?.line_end, maxChars: retrieveMax })
                : undefined;
            if (slice && (!ctx.projectId || !slice.record.projectId || slice.record.projectId === ctx.projectId)) {
                return this.finish({
                    ok: true,
                    kind: "tool_output",
                    ref: `tool:${slice.record.id}`,
                    tool: slice.record.tool,
                    totalLines: slice.totalLines,
                    totalBytes: slice.record.bytes,
                    summary: slice.record.summary,
                    text: slice.text,
                    truncated: slice.truncated,
                });
            }
            const src = this.engine.archive.getSource(ref, ctx.projectId);
            if (!src)
                return this.finish({ ok: false, error: `source not found: ${ref}` }, true);
            const sliced = this.sliceSourceText(src.text, { lineStart: input?.line_start, lineEnd: input?.line_end, maxChars: retrieveMax });
            return this.finish({ ok: true, ref: src.kind === "tool_output" ? `tool:${src.id}` : `message:${src.id}`, kind: src.kind, label: src.label, totalLines: sliced.totalLines, text: sliced.text, truncated: sliced.truncated });
        }
        // search
        const query = String(input?.query ?? "");
        if (!query.trim())
            return this.finish({ ok: false, error: "query is required for history search" }, true);
        const hits = this.engine.archive.searchHistory(query, {
            projectId: ctx.projectId,
            sessionId: input?.session_scope === "project" ? undefined : (ctx.sessionId ?? undefined),
            limit: Math.max(1, Math.min(20, Number(input?.limit ?? 8) || 8)),
        });
        return this.finish({
            ok: true,
            results: hits.map((h) => ({ kind: h.kind, ref: h.kind === "tool_output" ? `tool:${h.id}` : `message:${h.id}`, label: h.label, snippet: h.snippet, sessionId: h.sessionId })),
        });
    }
}
export const MEMORY_TOOL_SCHEMAS = {
    memory: {
        name: "memory",
        description: "Durable project memory. ops[]: " +
            "{op:'insert',record:{category,content,scope?,importance?,pinned?,source_message_id?,file_refs?,task_id?,related_ids?,trust?}} | " +
            "{op:'update',id,patch,reason?} | {op:'merge',ids,content?,category?,reason?} | {op:'invalidate',id,reason} | " +
            "{op:'archive',id,reason?} | {op:'supersede',old_id,new_id?|record,reason?} | {op:'retrieve',id} | {op:'verify'} | " +
            "{op:'repair',id,action,patch?,new_record?,evidence_message_ids?,reason}. " +
            "Quote user claims verbatim with source_message_id; record user-approved designs/decisions; link related notes via related_ids/file_refs; " +
            "mark the one current task category:'In Progress' with task_id; keep Goals/Subgoals current; update/merge instead of duplicating.",
        inputSchema: {
            type: "object",
            properties: {
                ops: {
                    type: "array",
                    maxItems: 50,
                    items: {
                        type: "object",
                        properties: { op: { type: "string" } },
                        required: ["op"],
                        additionalProperties: true,
                    },
                },
            },
            required: ["ops"],
            additionalProperties: false,
        },
    },
    memory_search: {
        name: "memory_search",
        description: "Search structured memory: query, retrieve:[ids], or neither to list; optional categories, statuses, pinned_only, include_archived, limit.",
        inputSchema: {
            type: "object",
            properties: {
                query: { type: "string" },
                retrieve: { type: "array", items: { type: "string" } },
                categories: { type: "array", items: { type: "string" } },
                statuses: { type: "array", items: { type: "string" } },
                pinned_only: { type: "boolean" },
                include_archived: { type: "boolean" },
                limit: { type: "number" },
            },
            additionalProperties: false,
        },
    },
    history: {
        name: "history",
        description: "Lossless archive: action 'search' (query, session_scope?) | 'retrieve' (ref 'tool:<id>'|'message:<id>', line_start?, line_end?) | 'source' (memory_id).",
        inputSchema: {
            type: "object",
            properties: {
                action: { type: "string", enum: ["search", "retrieve", "source"] },
                query: { type: "string" },
                ref: { type: "string" },
                memory_id: { type: "string" },
                id: { type: "string" },
                session_scope: { type: "string", enum: ["session", "project"] },
                line_start: { type: "number" },
                line_end: { type: "number" },
                limit: { type: "number" },
            },
            additionalProperties: false,
        },
    },
};
/**
 * Normalizes snake_case tool inputs (model-facing JSON schema) into the
 * camelCase shapes used by core APIs.
 */
export function normalizeMemoryOps(ops) {
    return ops.map((raw) => {
        if (!raw || typeof raw !== "object")
            return raw;
        const op = { ...raw };
        if (op.old_id !== undefined) {
            if (op.oldId === undefined)
                op.oldId = op.old_id;
            delete op.old_id;
        }
        if (op.new_id !== undefined) {
            if (op.newId === undefined)
                op.newId = op.new_id;
            delete op.new_id;
        }
        if (op.new_record !== undefined) {
            if (op.newRecord === undefined)
                op.newRecord = op.new_record;
            delete op.new_record;
        }
        if (op.evidence_message_ids !== undefined) {
            if (op.evidenceMessageIds === undefined)
                op.evidenceMessageIds = op.evidence_message_ids;
            delete op.evidence_message_ids;
        }
        if (op.record && typeof op.record === "object") {
            op.record = normalizeRecord(op.record);
        }
        if (op.newRecord && typeof op.newRecord === "object") {
            op.newRecord = normalizeRecord(op.newRecord);
        }
        if (op.patch && typeof op.patch === "object") {
            op.patch = normalizePatch(op.patch);
        }
        return op;
    });
}
function normalizeRecord(rec) {
    const out = { ...rec };
    const map = {
        source_message_id: "sourceMessageId",
        source_ref: "sourceRef",
        file_refs: "fileRefs",
        related_ids: "relatedIds",
        task_id: "taskId",
        session_id: "sessionId",
        project_id: "projectId",
        branch_id: "branchId",
        origin_seq: "originSeq",
    };
    for (const [from, to] of Object.entries(map)) {
        if (out[from] !== undefined && out[to] === undefined) {
            out[to] = out[from];
            delete out[from];
        }
    }
    return out;
}
function normalizePatch(patch) {
    const out = { ...patch };
    const map = {
        source_message_id: "sourceMessageId",
        source_ref: "sourceRef",
        file_refs: "fileRefs",
        related_ids: "relatedIds",
        task_id: "taskId",
        invalidated_reason: "invalidatedReason",
        superseded_by: "supersededBy",
    };
    for (const [from, to] of Object.entries(map)) {
        if (out[from] !== undefined && out[to] === undefined) {
            out[to] = out[from];
            delete out[from];
        }
    }
    return out;
}
