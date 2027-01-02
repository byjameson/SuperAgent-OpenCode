import { contentHash, newId } from "./ids.js";
function buildSummary(tool, content, exitCode) {
    const lines = content.split(/\r?\n/).map((l) => l.trimEnd());
    const nonEmpty = lines.filter((l) => l.trim().length > 0);
    const errorLines = nonEmpty.filter((l) => /error|exception|failed|traceback|fatal/i.test(l)).slice(0, 3);
    const head = nonEmpty.slice(0, 3);
    const parts = [`tool=${tool}`, `bytes=${content.length}`, `lines=${lines.length}`];
    if (exitCode !== undefined && exitCode !== null)
        parts.push(`exit=${exitCode}`);
    const picked = errorLines.length ? errorLines : head;
    const preview = picked.join(" | ").slice(0, 300);
    return `${parts.join(" ")}${preview ? ` :: ${preview}` : ""}`;
}
function extractText(value, depth = 0) {
    if (depth > 8 || value === null || value === undefined)
        return "";
    if (typeof value === "string")
        return value;
    if (typeof value === "number" || typeof value === "boolean")
        return String(value);
    if (Array.isArray(value))
        return value.map((v) => extractText(v, depth + 1)).filter(Boolean).join("\n");
    if (typeof value === "object") {
        const obj = value;
        if (typeof obj.text === "string")
            return obj.text;
        if (typeof obj.content === "string")
            return obj.content;
        if (Array.isArray(obj.content))
            return extractText(obj.content, depth + 1);
        if (Array.isArray(obj.parts))
            return extractText(obj.parts, depth + 1);
        if (obj.output !== undefined)
            return extractText(obj.output, depth + 1);
        if (obj.value !== undefined)
            return extractText(obj.value, depth + 1);
    }
    return "";
}
export function textFromContent(content) {
    return extractText(content).slice(0, 200_000);
}
function escapeLike(query) {
    return query.replace(/[%_]/g, " ");
}
function ftsQuery(query) {
    const tokens = query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
    if (tokens.length === 0)
        return null;
    return [...new Set(tokens)].slice(0, 16).map((t) => `"${t}"*`).join(" OR ");
}
/**
 * Lossless archive of raw conversation messages and tool outputs. Nothing here
 * is ever pruned automatically; it is the ground truth self-healing can inspect.
 */
export class ArchiveStore {
    db;
    now;
    redact;
    constructor(db, options) {
        this.db = db;
        this.now = options?.now ?? (() => Date.now());
        this.redact = options?.redact ?? ((text) => text);
    }
    archiveToolOutput(input) {
        const createdAt = input.createdAt ?? this.now();
        const content = this.redact(String(input.content ?? ""));
        const id = input.id ?? newId("out");
        const projectId = input.projectId ?? "";
        const hash = contentHash(content);
        const summary = input.summary?.trim() || buildSummary(input.tool, content, input.exitCode);
        return this.db.tx(() => {
            const existing = this.db.get("SELECT id FROM tool_outputs WHERE id = ?", id);
            if (existing) {
                return this.getToolOutput(id);
            }
            this.db.run(`INSERT INTO tool_outputs(id, session_id, project_id, tool, call_id, message_id, content, content_hash, summary, exit_code, bytes, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, input.sessionId, projectId, input.tool, input.callId ?? null, input.messageId ?? null, content, hash, summary, input.exitCode ?? null, Buffer.byteLength(content, "utf8"), createdAt);
            this.db.run("INSERT INTO tool_outputs_fts(id, session_id, project_id, tool, content) VALUES(?, ?, ?, ?, ?)", id, input.sessionId, projectId, input.tool, content.slice(0, 500_000));
            this.db.run("INSERT INTO metric_events(ts, kind, session_id, project_id, data_json) VALUES(?, 'tool_output_archived', ?, ?, ?)", createdAt, input.sessionId, projectId, JSON.stringify({ id, tool: input.tool, bytes: content.length }));
            return this.getToolOutput(id);
        });
    }
    getToolOutput(id) {
        const row = this.db.get("SELECT * FROM tool_outputs WHERE id = ?", id);
        if (!row)
            return undefined;
        return {
            id: row.id,
            sessionId: row.session_id,
            projectId: row.project_id,
            tool: row.tool,
            callId: row.call_id,
            messageId: row.message_id,
            content: row.content,
            contentHash: row.content_hash,
            summary: row.summary,
            exitCode: row.exit_code,
            bytes: row.bytes,
            createdAt: row.created_at,
        };
    }
    findToolOutputByCallId(sessionId, callId) {
        const row = this.db.get("SELECT id FROM tool_outputs WHERE session_id = ? AND call_id = ? ORDER BY created_at DESC LIMIT 1", sessionId, callId);
        return row ? this.getToolOutput(row.id) : undefined;
    }
    /** Returns a line range of the original output. 1-based inclusive line numbers. */
    getToolOutputSlice(id, opts) {
        const record = this.getToolOutput(id);
        if (!record)
            return undefined;
        const lines = record.content.split(/\r?\n/);
        const start = Math.max(1, opts?.lineStart ?? 1);
        const end = Math.min(lines.length, opts?.lineEnd ?? lines.length);
        let text = lines.slice(start - 1, end).join("\n");
        const maxChars = opts?.maxChars ?? 20_000;
        let truncated = false;
        if (text.length > maxChars) {
            truncated = true;
            text = `${text.slice(0, maxChars)}\n...[truncated ${text.length - maxChars} chars; total ${lines.length} lines; request narrower line_start/line_end slice]`;
        }
        return { record, text, totalLines: lines.length, truncated };
    }
    archiveMessage(input) {
        const text = this.redact((input.text ?? textFromContent(input.content)) || "");
        const contentJson = this.redact(JSON.stringify(input.content ?? text));
        const hash = contentHash(text || contentJson);
        const createdAt = this.now();
        return this.db.tx(() => {
            const existing = this.db.get("SELECT message_id FROM archived_messages WHERE message_id = ?", input.messageId);
            if (existing) {
                return this.getArchivedMessage(input.messageId);
            }
            this.db.run("INSERT INTO archived_messages(message_id, session_id, project_id, role, content_json, text, content_hash, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)", input.messageId, input.sessionId, input.projectId ?? "", input.role, contentJson, text, hash, createdAt);
            this.db.run("INSERT INTO archived_messages_fts(message_id, session_id, project_id, text) VALUES(?, ?, ?, ?)", input.messageId, input.sessionId, input.projectId ?? "", text.slice(0, 500_000));
            return this.getArchivedMessage(input.messageId);
        });
    }
    getArchivedMessage(messageId) {
        const row = this.db.get("SELECT * FROM archived_messages WHERE message_id = ?", messageId);
        if (!row)
            return undefined;
        return {
            messageId: row.message_id,
            sessionId: row.session_id,
            projectId: row.project_id,
            role: row.role,
            contentJson: row.content_json,
            text: row.text,
            contentHash: row.content_hash,
            createdAt: row.created_at,
        };
    }
    /** Recent archived messages in chronological order (bounded snippets for compaction summaries). */
    recentArchivedMessages(sessionId, limit = 5) {
        const n = Math.max(1, Math.min(20, Math.floor(limit)));
        const rows = this.db.all("SELECT message_id FROM archived_messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?", sessionId, n);
        return rows
            .reverse()
            .map((r) => this.getArchivedMessage(r.message_id))
            .filter((m) => !!m);
    }
    /** Recent archived tool outputs in chronological order (without loading full content). */
    recentToolOutputs(sessionId, limit = 5) {
        const n = Math.max(1, Math.min(20, Math.floor(limit)));
        const rows = this.db.all(`SELECT id, session_id, project_id, tool, call_id, message_id, summary, exit_code, bytes, created_at
       FROM tool_outputs WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`, sessionId, n);
        return rows.reverse().map((row) => ({
            id: row.id,
            sessionId: row.session_id,
            projectId: row.project_id,
            tool: row.tool,
            callId: row.call_id,
            messageId: row.message_id,
            summary: row.summary,
            exitCode: row.exit_code,
            bytes: row.bytes,
            createdAt: row.created_at,
        }));
    }
    hasArchivedMessage(messageId) {
        return !!this.db.get("SELECT 1 AS c FROM archived_messages WHERE message_id = ?", messageId);
    }
    sessionMessageCount(sessionId) {
        return this.db.get("SELECT COUNT(*) c FROM archived_messages WHERE session_id = ?", sessionId)?.c ?? 0;
    }
    searchHistory(query, filter = {}) {
        const limit = Math.max(1, Math.min(50, filter.limit ?? 10));
        const trimmed = query.trim();
        const hits = [];
        const fts = ftsQuery(trimmed);
        if (!trimmed)
            return hits;
        const msgFilter = [];
        const msgParams = [];
        if (filter.projectId) {
            msgFilter.push("m.project_id = ?");
            msgParams.push(filter.projectId);
        }
        if (filter.sessionId) {
            msgFilter.push("m.session_id = ?");
            msgParams.push(filter.sessionId);
        }
        const msgWhere = msgFilter.length ? `AND ${msgFilter.join(" AND ")}` : "";
        if (fts) {
            try {
                const rows = this.db.all(`SELECT m.message_id, m.session_id, m.project_id, m.role, m.text, bm25(archived_messages_fts) AS rank
           FROM archived_messages_fts JOIN archived_messages m ON m.message_id = archived_messages_fts.message_id
           WHERE archived_messages_fts MATCH ? ${msgWhere} ORDER BY rank LIMIT ?`, fts, ...msgParams, limit);
                for (const r of rows) {
                    const rank = r.rank;
                    const mag = Math.abs(rank);
                    const score = rank <= 0 ? mag / (1 + mag) : 1 / (1 + mag);
                    hits.push({ kind: "message", id: r.message_id, sessionId: r.session_id, projectId: r.project_id, label: r.role, snippet: r.text.slice(0, 240), score });
                }
            }
            catch {
                // fall through to LIKE
            }
            const toolFilter = [];
            const toolParams = [];
            if (filter.projectId) {
                toolFilter.push("o.project_id = ?");
                toolParams.push(filter.projectId);
            }
            if (filter.sessionId) {
                toolFilter.push("o.session_id = ?");
                toolParams.push(filter.sessionId);
            }
            const toolWhere = toolFilter.length ? `AND ${toolFilter.join(" AND ")}` : "";
            try {
                const rows = this.db.all(`SELECT o.id, o.session_id, o.project_id, o.tool, o.summary, o.content, bm25(tool_outputs_fts) AS rank
           FROM tool_outputs_fts JOIN tool_outputs o ON o.id = tool_outputs_fts.id
           WHERE tool_outputs_fts MATCH ? ${toolWhere} ORDER BY rank LIMIT ?`, fts, ...toolParams, limit);
                for (const r of rows) {
                    const rank = r.rank;
                    const mag = Math.abs(rank);
                    const score = rank <= 0 ? mag / (1 + mag) : 1 / (1 + mag);
                    hits.push({ kind: "tool_output", id: r.id, sessionId: r.session_id, projectId: r.project_id, label: r.tool, snippet: r.summary || r.content.slice(0, 240), score });
                }
            }
            catch {
                // ignore
            }
        }
        if (hits.length === 0) {
            const like = `%${escapeLike(trimmed)}%`;
            const msgRows = this.db.all(`SELECT m.message_id, m.session_id, m.project_id, m.role, m.text FROM archived_messages m
         WHERE (m.text LIKE ? COLLATE NOCASE OR m.content_json LIKE ? COLLATE NOCASE) ${msgWhere} ORDER BY m.created_at DESC LIMIT ?`, like, like, ...msgParams, limit);
            for (const r of msgRows) {
                hits.push({ kind: "message", id: r.message_id, sessionId: r.session_id, projectId: r.project_id, label: r.role, snippet: r.text.slice(0, 240), score: 0.5 });
            }
            const toolRows = this.db.all(`SELECT o.id, o.session_id, o.project_id, o.tool, o.summary FROM tool_outputs o
         WHERE (o.content LIKE ? COLLATE NOCASE OR o.summary LIKE ? COLLATE NOCASE) ${filter.projectId ? "AND o.project_id = ?" : ""} ${filter.sessionId ? "AND o.session_id = ?" : ""}
         ORDER BY o.created_at DESC LIMIT ?`, like, like, ...(filter.projectId ? [filter.projectId] : []), ...(filter.sessionId ? [filter.sessionId] : []), limit);
            for (const r of toolRows) {
                hits.push({ kind: "tool_output", id: r.id, sessionId: r.session_id, projectId: r.project_id, label: r.tool, snippet: r.summary, score: 0.5 });
            }
        }
        hits.sort((a, b) => b.score - a.score);
        this.db.run("INSERT INTO metric_events(ts, kind, project_id, session_id, data_json) VALUES(?, 'history_search', ?, ?, ?)", this.now(), filter.projectId ?? "", filter.sessionId ?? null, JSON.stringify({ query: trimmed.slice(0, 200), hits: Math.min(hits.length, limit) }));
        return hits.slice(0, limit);
    }
    /**
     * Resolves an original source reference:
     *  - message:<id> or raw message id -> archived message or journal message
     *  - tool:<id> or out_<id> -> tool output
     */
    getSource(ref, projectId) {
        const trimmed = ref.trim();
        const inProject = (sourceProject) => !projectId || !sourceProject || sourceProject === projectId;
        const fromMessageId = (id) => {
            const archived = this.getArchivedMessage(id);
            if (archived) {
                if (!inProject(archived.projectId))
                    return undefined;
                return { kind: "message", id, text: archived.text, label: archived.role };
            }
            const journal = this.db.get("SELECT content, role, project_id FROM messages WHERE message_id = ?", id);
            if (journal) {
                if (!inProject(journal.project_id))
                    return undefined;
                return { kind: "message", id, text: journal.content, label: journal.role };
            }
            return undefined;
        };
        const fromToolId = (id) => {
            const out = this.getToolOutput(id);
            if (!out || !inProject(out.projectId))
                return undefined;
            return { kind: "tool_output", id: out.id, text: out.content, label: out.tool };
        };
        if (trimmed.startsWith("message:")) {
            return fromMessageId(trimmed.slice("message:".length));
        }
        if (trimmed.startsWith("tool:") || trimmed.startsWith("output:")) {
            return fromToolId(trimmed.slice(trimmed.indexOf(":") + 1));
        }
        return fromMessageId(trimmed) ?? fromToolId(trimmed);
    }
}
