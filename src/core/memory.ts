import type { Db, SqlValue } from "./db.ts";
import { clamp01, contentHash, newId } from "./ids.ts";
import type {
  MemoryMutation,
  MemoryMutationResult,
  MemorySearchFilter,
  MemoryUpdatePatch,
  MemorySearchResult,
  MemoryWriteInput,
} from "./memory-types.ts";
import type { MemoryRecord, MemoryScope, MemoryStatus, TrustLevel, VerificationStatus } from "./types.ts";

interface MemoryRow {
  id: string;
  project_id: string;
  session_id: string | null;
  scope: string;
  branch_id: string;
  category: string;
  content: string;
  content_hash: string;
  source_message_id: string | null;
  source_ref: string | null;
  importance: number;
  confidence: number;
  trust: string;
  status: string;
  task_id: string | null;
  related_json: string;
  pinned: number;
  verification: string;
  version: number;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
  use_count: number;
  superseded_by: string | null;
  invalidated_reason: string | null;
  origin_session_id: string | null;
  origin_seq: number | null;
  file_refs_json: string;
}

function parseArray(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

export function rowToRecord(row: MemoryRow): MemoryRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    sessionId: row.session_id,
    scope: row.scope as MemoryScope,
    branchId: row.branch_id,
    category: row.category,
    content: row.content,
    contentHash: row.content_hash,
    sourceMessageId: row.source_message_id,
    sourceRef: row.source_ref,
    importance: row.importance,
    confidence: row.confidence,
    trust: row.trust as TrustLevel,
    status: row.status as MemoryStatus,
    taskId: row.task_id,
    relatedIds: parseArray(row.related_json),
    pinned: row.pinned === 1,
    verification: row.verification as VerificationStatus,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at,
    useCount: row.use_count,
    supersededBy: row.superseded_by,
    invalidatedReason: row.invalidated_reason,
    originSessionId: row.origin_session_id,
    originSeq: row.origin_seq,
    fileRefs: parseArray(row.file_refs_json),
  };
}

function ftsTokenize(query: string): string[] {
  const tokens = query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  return [...new Set(tokens.filter((t) => t.length >= 1))].slice(0, 16);
}

function buildFtsQuery(query: string): string | null {
  const tokens = ftsTokenize(query);
  if (tokens.length === 0) return null;
  // Safe FTS5 expression: prefix terms, OR semantics. Tokens are restricted to letters/numbers/underscore.
  return tokens.map((t) => `"${t}"*`).join(" OR ");
}

/** Visibility rule shared by search filters and id-based retrieval. */
export function isMemoryVisible(
  record: Pick<MemoryRecord, "projectId" | "scope" | "sessionId" | "branchId">,
  filter: { projectId?: string; scope?: MemoryScope; sessionId?: string | null; branchId?: string },
): boolean {
  if (filter.projectId !== undefined && record.projectId !== filter.projectId) return false;
  if (filter.scope && record.scope !== filter.scope) return false;
  if (filter.sessionId !== undefined) {
    if (filter.sessionId === null) {
      if (record.scope !== "project" && record.scope !== "global") return false;
    } else if (record.scope === "session") {
      if (record.sessionId !== filter.sessionId) return false;
    } else if (record.scope !== "project" && record.scope !== "global") {
      return false;
    }
  }
  if (filter.branchId && filter.sessionId) {
    if (record.scope === "session" && record.branchId !== filter.branchId) return false;
    if (record.scope !== "session" && record.scope !== "project" && record.scope !== "global") return false;
  }
  return true;
}

export interface MemoryStoreOptions {
  now?: () => number;
  redact?: (text: string) => string;
}

/**
 * Deterministic memory storage: duplicates, hashing, versioning, indexing,
 * schema validation, metadata and transactions. No semantic decisions here.
 */
export class MemoryStore {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly redact: (text: string) => string;

  constructor(db: Db, options?: MemoryStoreOptions) {
    this.db = db;
    this.now = options?.now ?? (() => Date.now());
    this.redact = options?.redact ?? ((text) => text);
  }

  private metric(kind: string, projectId: string, sessionId: string | null, data: Record<string, unknown> = {}): void {
    this.db.run(
      "INSERT INTO metric_events(ts, kind, session_id, project_id, data_json) VALUES(?, ?, ?, ?, ?)",
      this.now(),
      kind,
      sessionId,
      projectId,
      JSON.stringify(data),
    );
  }

  /** Public metric hook for engines layered on top of the store. */
  recordEvent(kind: string, projectId: string, sessionId: string | null, data: Record<string, unknown> = {}): void {
    this.metric(kind, projectId, sessionId, data);
  }

  private ftsInsert(id: string, projectId: string, category: string, content: string): void {
    this.db.run("DELETE FROM memories_fts WHERE memory_id = ?", id);
    this.db.run("INSERT INTO memories_fts(memory_id, project_id, category, content) VALUES(?, ?, ?, ?)", id, projectId, category, content);
  }

  private writeVersion(record: MemoryRecord, reason: string, changedBy: string, sourceMessageId: string | null): void {
    this.db.run(
      "INSERT OR REPLACE INTO memory_versions(memory_id, version, snapshot_json, changed_at, change_reason, changed_by, source_message_id) VALUES(?, ?, ?, ?, ?, ?, ?)",
      record.id,
      record.version,
      JSON.stringify(record),
      record.updatedAt,
      reason,
      changedBy,
      sourceMessageId,
    );
  }

  private syncFileRefs(record: MemoryRecord): void {
    this.db.run("DELETE FROM memory_file_refs WHERE memory_id = ?", record.id);
    for (const path of record.fileRefs) {
      const state = this.db.get<{ hash: string }>("SELECT hash FROM file_states WHERE project_id = ? AND path = ?", record.projectId, path);
      this.db.run(
        "INSERT OR REPLACE INTO memory_file_refs(memory_id, project_id, path, hash_at_write) VALUES(?, ?, ?, ?)",
        record.id,
        record.projectId,
        path,
        state?.hash ?? "",
      );
    }
  }

  private getRow(id: string): MemoryRow | undefined {
    return this.db.get<MemoryRow>("SELECT * FROM memories WHERE id = ?", id);
  }

  get(id: string): MemoryRecord | undefined {
    const row = this.getRow(id);
    return row ? rowToRecord(row) : undefined;
  }

  insert(
    input: MemoryWriteInput,
    opts?: { changedBy?: string; reason?: string; dedupe?: boolean; skipVersion?: boolean },
  ): { record: MemoryRecord; created: boolean } {
    const now = this.now();
    const content = this.redact(String(input.content ?? "").trim());
    if (!content) throw new Error("Memory content must not be empty");
    if (!input.category || !String(input.category).trim()) throw new Error("Memory category is required");
    return this.db.tx(() => {
      const scope: MemoryScope = input.scope ?? (input.sessionId ? "session" : "project");
      const branchId = input.branchId ?? (scope === "session" && input.sessionId ? input.sessionId : "main");
      const hash = contentHash(content);
      const dedupe = input.dedupe !== false && opts?.dedupe !== false;
      if (dedupe) {
        const sessionClause = scope === "session" ? " AND session_id IS ?" : "";
        const params: (string | null)[] = [input.projectId, scope, branchId];
        if (scope === "session") params.push(input.sessionId ?? null);
        params.push(hash);
        const existing = this.db.get<MemoryRow>(
          `SELECT * FROM memories WHERE project_id = ? AND scope = ? AND branch_id = ?${sessionClause} AND content_hash = ? AND status = 'active' ORDER BY created_at ASC LIMIT 1`,
          ...params,
        );
        if (existing) {
          const record = rowToRecord(existing);
          this.metric("memory_dedupe", input.projectId, input.sessionId ?? null, { memoryId: record.id });
          return { record, created: false };
        }
      }
      const id = input.id ?? newId("mem");
      const record: MemoryRecord = {
        id,
        projectId: input.projectId,
        sessionId: input.sessionId ?? null,
        scope,
        branchId,
        category: String(input.category).trim(),
        content,
        contentHash: hash,
        sourceMessageId: input.sourceMessageId ?? null,
        sourceRef: input.sourceRef ?? (input.sourceMessageId ? `message:${input.sourceMessageId}` : null),
        importance: clamp01(input.importance ?? 0.5),
        confidence: clamp01(input.confidence ?? 0.5),
        trust: (input.trust ?? "model") as TrustLevel,
        status: (input.status ?? "active") as MemoryStatus,
        taskId: input.taskId ?? null,
        relatedIds: [...new Set(input.relatedIds ?? [])],
        pinned: input.pinned === true,
        verification: (input.verification ?? "unverified") as VerificationStatus,
        version: 1,
        createdAt: now,
        updatedAt: now,
        lastUsedAt: null,
        useCount: 0,
        supersededBy: null,
        invalidatedReason: null,
        originSessionId: input.sessionId ?? null,
        originSeq: input.originSeq ?? null,
        fileRefs: [...new Set(input.fileRefs ?? [])],
      };
      this.db.run(
        `INSERT INTO memories(id, project_id, session_id, scope, branch_id, category, content, content_hash, source_message_id, source_ref,
          importance, confidence, trust, status, task_id, related_json, pinned, verification, version, created_at, updated_at,
          last_used_at, use_count, superseded_by, invalidated_reason, origin_session_id, origin_seq, file_refs_json)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, NULL, ?, ?, ?)`,
        record.id,
        record.projectId,
        record.sessionId,
        record.scope,
        record.branchId,
        record.category,
        record.content,
        record.contentHash,
        record.sourceMessageId,
        record.sourceRef,
        record.importance,
        record.confidence,
        record.trust,
        record.status,
        record.taskId,
        JSON.stringify(record.relatedIds),
        record.pinned ? 1 : 0,
        record.verification,
        record.version,
        record.createdAt,
        record.updatedAt,
        record.originSessionId,
        record.originSeq,
        JSON.stringify(record.fileRefs),
      );
      this.ftsInsert(record.id, record.projectId, record.category, record.content);
      this.writeVersion(record, opts?.reason ?? "insert", opts?.changedBy ?? "model", record.sourceMessageId);
      this.syncFileRefs(record);
      this.metric("memory_write", record.projectId, record.sessionId, { memoryId: record.id, category: record.category });
      return { record, created: true };
    });
  }

  update(
    id: string,
    patch: MemoryUpdatePatch,
    opts?: { changedBy?: string; reason?: string },
  ): MemoryRecord | undefined {
    const now = this.now();
    return this.db.tx(() => {
      const row = this.getRow(id);
      if (!row) return undefined;
      const before = rowToRecord(row);
      const next: MemoryRecord = { ...before, relatedIds: [...before.relatedIds], fileRefs: [...before.fileRefs] };
      if (patch.category !== undefined) next.category = String(patch.category).trim() || before.category;
      if (patch.content !== undefined) {
        const c = this.redact(String(patch.content).trim());
        if (c) {
          next.content = c;
          next.contentHash = contentHash(c);
        }
      }
      if (patch.sourceMessageId !== undefined) next.sourceMessageId = patch.sourceMessageId;
      if (patch.sourceRef !== undefined) next.sourceRef = patch.sourceRef;
      if (patch.importance !== undefined) next.importance = clamp01(patch.importance);
      if (patch.confidence !== undefined) next.confidence = clamp01(patch.confidence);
      if (patch.trust !== undefined) next.trust = patch.trust;
      if (patch.status !== undefined) next.status = patch.status;
      if (patch.taskId !== undefined) next.taskId = patch.taskId;
      if (patch.relatedIds !== undefined) next.relatedIds = [...new Set(patch.relatedIds)];
      if (patch.pinned !== undefined) next.pinned = patch.pinned === true;
      if (patch.verification !== undefined) next.verification = patch.verification;
      if (patch.supersededBy !== undefined) next.supersededBy = patch.supersededBy;
      if (patch.invalidatedReason !== undefined) next.invalidatedReason = patch.invalidatedReason;
      if (patch.fileRefs !== undefined) next.fileRefs = [...new Set(patch.fileRefs)];

      const changed = JSON.stringify({ ...before, version: 0, updatedAt: 0, contentHash: "" }) !==
        JSON.stringify({ ...next, version: 0, updatedAt: 0, contentHash: "" }) || before.contentHash !== next.contentHash;
      if (!changed) return before;

      next.version = before.version + 1;
      next.updatedAt = now;
      this.db.run(
        `UPDATE memories SET category = ?, content = ?, content_hash = ?, source_message_id = ?, source_ref = ?, importance = ?,
          confidence = ?, trust = ?, status = ?, task_id = ?, related_json = ?, pinned = ?, verification = ?, version = ?,
          updated_at = ?, superseded_by = ?, invalidated_reason = ?, file_refs_json = ? WHERE id = ?`,
        next.category,
        next.content,
        next.contentHash,
        next.sourceMessageId,
        next.sourceRef,
        next.importance,
        next.confidence,
        next.trust,
        next.status,
        next.taskId,
        JSON.stringify(next.relatedIds),
        next.pinned ? 1 : 0,
        next.verification,
        next.version,
        next.updatedAt,
        next.supersededBy,
        next.invalidatedReason,
        JSON.stringify(next.fileRefs),
        next.id,
      );
      this.ftsInsert(next.id, next.projectId, next.category, next.content);
      this.writeVersion(next, opts?.reason ?? "update", opts?.changedBy ?? "model", next.sourceMessageId);
      this.syncFileRefs(next);
      this.metric("memory_update", next.projectId, next.sessionId, { memoryId: next.id, version: next.version });
      return next;
    });
  }

  invalidate(id: string, reason: string, opts?: { changedBy?: string }): MemoryRecord | undefined {
    const rec = this.get(id);
    if (!rec) return undefined;
    return this.update(
      id,
      { status: "invalidated", invalidatedReason: reason, pinned: false },
      { changedBy: opts?.changedBy ?? "model", reason: `invalidate: ${reason}` },
    );
  }

  archive(id: string, reason: string, opts?: { changedBy?: string }): MemoryRecord | undefined {
    const rec = this.get(id);
    if (!rec) return undefined;
    return this.update(id, { status: "archived", invalidatedReason: reason, pinned: false }, { changedBy: opts?.changedBy ?? "model", reason: `archive: ${reason}` });
  }

  supersede(oldId: string, newId: string, opts?: { changedBy?: string }): MemoryRecord | undefined {
    if (oldId === newId) return this.get(oldId);
    const old = this.get(oldId);
    const replacement = this.get(newId);
    if (!old || !replacement) return undefined;
    const related = [...new Set([...replacement.relatedIds, oldId])];
    this.update(newId, { relatedIds: related }, { changedBy: opts?.changedBy ?? "model", reason: `supersede: links from ${oldId}` });
    return this.update(
      oldId,
      { status: "superseded", supersededBy: newId, pinned: false },
      { changedBy: opts?.changedBy ?? "model", reason: `supersede: by ${newId}` },
    );
  }

  merge(
    ids: string[],
    opts?: {
      content?: string;
      category?: string;
      importance?: number;
      reason?: string;
      changedBy?: string;
      pinned?: boolean;
      trust?: TrustLevel;
    },
  ): MemoryRecord | undefined {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length < 2) return uniqueIds[0] ? this.get(uniqueIds[0]) : undefined;
    return this.db.tx(() => {
      const records = uniqueIds.map((id) => this.get(id)).filter((r): r is MemoryRecord => !!r);
      if (records.length < 2) return records[0];
      const primary = records[0];
      const mergedContent = opts?.content?.trim() || mergeContents(records.map((r) => r.content));
      const mergedRelated = [...new Set([...records.flatMap((r) => [r.id, ...r.relatedIds])])].filter((id) => id !== primary.id);
      const mergedFiles = [...new Set(records.flatMap((r) => r.fileRefs))];
      const mergedImportance = Math.max(...records.map((r) => r.importance), opts?.importance ?? 0);
      const patch: MemoryUpdatePatch = {
        content: mergedContent,
        category: opts?.category ?? primary.category,
        relatedIds: mergedRelated,
        importance: opts?.importance ?? mergedImportance,
        fileRefs: mergedFiles,
        pinned: opts?.pinned ?? primary.pinned,
        status: "active",
      };
      if (opts?.trust !== undefined) patch.trust = opts.trust;
      const updated = this.update(
        primary.id,
        patch,
        { changedBy: opts?.changedBy ?? "model", reason: opts?.reason ?? `merge: ${uniqueIds.join(",")}` },
      );
      for (const r of records.slice(1)) {
        this.update(r.id, { status: "superseded", supersededBy: primary.id, pinned: false }, { changedBy: opts?.changedBy ?? "model", reason: `merge: into ${primary.id}` });
      }
      return updated;
    });
  }

  retrieve(id: string): MemoryRecord | undefined {
    const now = this.now();
    return this.db.tx(() => {
      const row = this.getRow(id);
      if (!row) return undefined;
      this.db.run("UPDATE memories SET use_count = use_count + 1, last_used_at = ? WHERE id = ?", now, id);
      return rowToRecord({ ...row, use_count: row.use_count + 1, last_used_at: now });
    });
  }

  listVersions(id: string): MemoryRecord[] {
    return this.db
      .all<{ snapshot_json: string }>("SELECT snapshot_json FROM memory_versions WHERE memory_id = ? ORDER BY version ASC", id)
      .map((r) => JSON.parse(r.snapshot_json) as MemoryRecord);
  }

  private buildFilter(filter: MemorySearchFilter, opts?: { includeArchived?: boolean }): { sql: string; params: SqlValue[] } {
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    if (filter.projectId !== undefined) {
      clauses.push("m.project_id = ?");
      params.push(filter.projectId);
    }
    if (filter.scope) {
      clauses.push("m.scope = ?");
      params.push(filter.scope);
    }
    if (filter.sessionId !== undefined) {
      if (filter.sessionId === null) {
        // No session context: only project/global memory.
        clauses.push("m.scope IN ('project','global')");
      } else {
        // A session sees project/global memory plus its own session memory, never another session's memory.
        clauses.push("(m.scope IN ('project','global') OR (m.scope = 'session' AND m.session_id = ?))");
        params.push(filter.sessionId);
      }
    }
    if (filter.branchId && filter.sessionId) {
      clauses.push("(m.scope = 'session' AND m.branch_id = ? OR m.scope IN ('project','global'))");
      params.push(filter.branchId);
    }
    if (filter.categories && filter.categories.length > 0) {
      clauses.push(`m.category IN (${filter.categories.map(() => "?").join(",")})`);
      params.push(...filter.categories);
    }
    if (filter.statuses && filter.statuses.length > 0) {
      clauses.push(`m.status IN (${filter.statuses.map(() => "?").join(",")})`);
      params.push(...filter.statuses);
    } else if (!opts?.includeArchived && !filter.includeArchived) {
      clauses.push("m.status = 'active'");
    }
    if (filter.pinnedOnly) clauses.push("m.pinned = 1");
    if (filter.trust && filter.trust.length > 0) {
      clauses.push(`m.trust IN (${filter.trust.map(() => "?").join(",")})`);
      params.push(...filter.trust);
    }
    if (filter.taskId) {
      clauses.push("m.task_id = ?");
      params.push(filter.taskId);
    }
    if (filter.relatedTo) {
      clauses.push("(m.id = ? OR m.related_json LIKE ?)");
      params.push(filter.relatedTo, `%"${filter.relatedTo}"%`);
    }
    if (filter.fileRef) {
      clauses.push("m.id IN (SELECT memory_id FROM memory_file_refs WHERE project_id = ? AND path = ?)");
      params.push(filter.projectId ?? "", filter.fileRef);
    }
    return { sql: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
  }

  search(query: string, filter: MemorySearchFilter, opts?: { limit?: number; now?: number; recordMetric?: boolean }): MemorySearchResult[] {
    const now = opts?.now ?? this.now();
    const limit = Math.max(1, Math.min(100, opts?.limit ?? 12));
    const trimmed = (query ?? "").trim();
    const filterSql = this.buildFilter(filter);
    let results: MemorySearchResult[] = [];

    if (trimmed) {
      const ftsQuery = buildFtsQuery(trimmed);
      if (ftsQuery) {
        try {
          const rows = this.db.all<MemoryRow & { rank: number }>(
            `SELECT m.*, bm25(memories_fts) AS rank FROM memories_fts JOIN memories m ON m.id = memories_fts.memory_id
             WHERE memories_fts MATCH ? ${filterSql.sql ? `AND ${filterSql.sql.replace(/^WHERE /, "")}` : ""} ORDER BY rank LIMIT 80`,
            ftsQuery,
            ...filterSql.params,
          );
          results = rows.map((row) => ({
            record: rowToRecord(row),
            score: scoreRecord(rowToRecord(row), { ftsRank: row.rank, now }),
            matchedBy: "fts" as const,
          }));
        } catch {
          results = [];
        }
      }
      if (results.length === 0) {
        const like = `%${trimmed.replace(/[%_]/g, " ")}%`;
        const rows = this.db.all<MemoryRow>(
          `SELECT m.* FROM memories m ${filterSql.sql} ${filterSql.sql ? "AND" : "WHERE"} (m.content LIKE ? COLLATE NOCASE OR m.category LIKE ? COLLATE NOCASE) ORDER BY m.updated_at DESC LIMIT 80`,
          ...filterSql.params,
          like,
          like,
        );
        results = rows.map((row) => ({
          record: rowToRecord(row),
          score: scoreRecord(rowToRecord(row), { now, likeMatch: true }),
          matchedBy: "like" as const,
        }));
      }
    } else {
      const rows = this.db.all<MemoryRow>(
        `SELECT m.* FROM memories m ${filterSql.sql} ORDER BY m.pinned DESC, m.importance DESC, m.updated_at DESC LIMIT ?`,
        ...filterSql.params,
        limit,
      );
      results = rows.map((row) => ({
        record: rowToRecord(row),
        score: scoreRecord(rowToRecord(row), { now, metadataOnly: true }),
        matchedBy: "metadata" as const,
      }));
    }
    results.sort((a, b) => b.score - a.score);
    const out = results.slice(0, limit);
    if (opts?.recordMetric !== false) {
      this.metric("memory_search", filter.projectId ?? "", filter.sessionId ?? null, { query: trimmed, results: out.length });
    }
    return out;
  }

  list(filter: MemorySearchFilter, opts?: { limit?: number; offset?: number; includeArchived?: boolean }): MemoryRecord[] {
    const f = this.buildFilter(filter, { includeArchived: opts?.includeArchived });
    const limit = Math.max(1, Math.min(500, opts?.limit ?? 100));
    const offset = Math.max(0, opts?.offset ?? 0);
    return this.db
      .all<MemoryRow>(
        `SELECT m.* FROM memories m ${f.sql} ORDER BY m.pinned DESC, m.importance DESC, m.updated_at DESC, m.id ASC LIMIT ? OFFSET ?`,
        ...f.params,
        limit,
        offset,
      )
      .map(rowToRecord);
  }

  countActive(filter: MemorySearchFilter): number {
    const f = this.buildFilter(filter);
    const row = this.db.get<{ c: number }>(`SELECT COUNT(*) c FROM memories m ${f.sql}`, ...f.params);
    return row?.c ?? 0;
  }

  /**
   * Batch mutations executed in a single transaction. Used by the batch memory
   * tool so one inference round can update multiple records.
   */
  applyBatch(ops: MemoryMutation[], defaultProjectId: string, defaultSessionId: string | null, changedBy = "model"): MemoryMutationResult[] {
    return this.db.tx(() => {
      const results: MemoryMutationResult[] = [];
      for (const op of ops) {
        try {
          const r = this.applyOne(op, defaultProjectId, defaultSessionId, changedBy);
          results.push(r);
        } catch (err) {
          results.push({ ok: false, op: op.op, error: err instanceof Error ? err.message : String(err) });
        }
      }
      return results;
    });
  }

  private applyOne(op: MemoryMutation, projectId: string, sessionId: string | null, changedBy: string): MemoryMutationResult {
    switch (op.op) {
      case "insert":
      case "write": {
        const { record, created } = this.insert({ ...op.record, projectId: op.record.projectId ?? projectId, sessionId: op.record.sessionId ?? sessionId }, { changedBy });
        return { ok: true, op: op.op, id: record.id, created, record };
      }
      case "update": {
        const r = this.update(op.id, op.patch, { changedBy, reason: op.reason ?? "update" });
        return r ? { ok: true, op: op.op, id: r.id, record: r } : { ok: false, op: op.op, id: op.id, error: "memory not found" };
      }
      case "merge": {
        const r = this.merge(op.ids, { content: op.content, category: op.category, importance: op.importance, reason: op.reason, changedBy });
        return r ? { ok: true, op: op.op, id: r.id, record: r } : { ok: false, op: op.op, error: "memories not found" };
      }
      case "invalidate": {
        const r = this.invalidate(op.id, op.reason, { changedBy });
        return r ? { ok: true, op: op.op, id: r.id, record: r } : { ok: false, op: op.op, id: op.id, error: "memory not found" };
      }
      case "archive": {
        const r = this.archive(op.id, op.reason ?? "archived by model", { changedBy });
        return r ? { ok: true, op: op.op, id: r.id, record: r } : { ok: false, op: op.op, id: op.id, error: "memory not found" };
      }
      case "supersede": {
        let newId = op.newId;
        let created: boolean | undefined;
        if (!newId && op.record) {
          const ins = this.insert({ ...op.record, projectId: op.record.projectId ?? projectId, sessionId: op.record.sessionId ?? sessionId }, { changedBy });
          newId = ins.record.id;
          created = ins.created;
        }
        if (!newId) return { ok: false, op: op.op, id: op.oldId, error: "supersede needs newId or record" };
        const r = this.supersede(op.oldId, newId, { changedBy });
        return r
          ? { ok: true, op: op.op, id: r.id, created, record: r, relatedId: newId }
          : { ok: false, op: op.op, id: op.oldId, error: "old or new memory not found" };
      }
      case "retrieve": {
        const r = this.retrieve(op.id);
        return r ? { ok: true, op: op.op, id: r.id, record: r } : { ok: false, op: op.op, id: op.id, error: "memory not found" };
      }
      case "verify":
      case "repair":
        // verify/repair are handled by the engine (they need the whole engine context).
        return { ok: false, op: op.op, error: `${op.op} must be dispatched by the engine` };
      default:
        return { ok: false, op: (op as { op: string }).op, error: "unknown operation" };
    }
  }
}

function mergeContents(contents: string[]): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const content of contents) {
    for (const raw of content.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const key = line.toLowerCase().replace(/\s+/g, " ");
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push(line);
    }
  }
  return lines.join("\n");
}

function scoreRecord(
  record: MemoryRecord,
  ctx: { ftsRank?: number; likeMatch?: boolean; metadataOnly?: boolean; now: number },
): number {
  let score = 0;
  if (ctx.ftsRank !== undefined) {
    // SQLite FTS5 bm25 returns negative values where MORE NEGATIVE is a better match.
    // Map magnitude monotonically into (0, 1): e.g. -6.9 -> 0.87, -0.18 -> 0.15.
    const mag = Math.abs(ctx.ftsRank);
    score += ctx.ftsRank <= 0 ? mag / (1 + mag) : 1 / (1 + mag);
  } else if (ctx.likeMatch) {
    score += 0.5;
  } else {
    score += 0.4;
  }
  score += record.importance * 0.25;
  const ageDays = Math.max(0, (ctx.now - record.updatedAt) / 86_400_000);
  score += 0.15 / (1 + ageDays / 14);
  if (record.pinned) score += 0.3;
  if (record.verification === "verified") score += 0.08;
  if (record.verification === "stale" || record.verification === "disputed") score -= 0.25;
  if (record.status === "active") score += 0.1;
  if (record.trust === "user" || record.trust === "project" || record.trust === "system") score += 0.05;
  return score;
}
