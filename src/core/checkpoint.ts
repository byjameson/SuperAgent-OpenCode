import type { Db } from "./db.ts";
import { newId } from "./ids.ts";
import type { MemoryStore } from "./memory.ts";
import type { CheckpointRecord, MemoryRecord } from "./types.ts";

interface CheckpointRow {
  id: string;
  session_id: string;
  project_id: string;
  branch_id: string;
  message_id: string | null;
  seq: number | null;
  label: string;
  created_at: number;
  memory_snapshot_json: string;
}

interface Snapshot {
  records: MemoryRecord[];
}

function rowToCheckpoint(row: CheckpointRow): CheckpointRecord {
  let snap: unknown = [];
  try {
    snap = JSON.parse(row.memory_snapshot_json);
  } catch {
    snap = [];
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    projectId: row.project_id,
    branchId: row.branch_id,
    messageId: row.message_id,
    seq: row.seq,
    label: row.label,
    createdAt: row.created_at,
    memorySnapshot: snap,
  };
}

/**
 * Versioned memory checkpoints for session undo/revert/fork. Rollback restores
 * memory state to the checkpoint without deleting version history, and archives
 * branch-local records created after the checkpoint. It never touches files.
 */
export class CheckpointManager {
  private readonly db: Db;
  private readonly store: MemoryStore;
  private readonly now: () => number;

  constructor(db: Db, store: MemoryStore, options?: { now?: () => number }) {
    this.db = db;
    this.store = store;
    this.now = options?.now ?? (() => Date.now());
  }

  private scopeRecords(projectId: string, sessionId: string, branchId: string): MemoryRecord[] {
    const projectAndGlobal = this.store.list(
      { projectId, sessionId: null, statuses: ["active", "unresolved"] },
      { limit: 5000 },
    );
    const branchLocal = this.store.list(
      { projectId, sessionId, branchId, scope: "session", statuses: ["active", "unresolved"] },
      { limit: 5000 },
    );
    const map = new Map<string, MemoryRecord>();
    for (const r of [...projectAndGlobal, ...branchLocal]) {
      if (r.scope === "project" || r.scope === "global" || (r.scope === "session" && r.branchId === branchId)) map.set(r.id, r);
    }
    return [...map.values()];
  }

  create(input: { sessionId: string; projectId: string; branchId?: string; messageId?: string | null; seq?: number | null; label?: string }): CheckpointRecord {
    const branchId = input.branchId ?? input.sessionId;
    const records = this.scopeRecords(input.projectId, input.sessionId, branchId);
    const snapshot: Snapshot = { records };
    const id = newId("cp");
    const createdAt = this.now();
    const label = input.label ?? "";
    this.db.run(
      "INSERT INTO checkpoints(id, session_id, project_id, branch_id, message_id, seq, label, created_at, memory_snapshot_json) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      input.sessionId,
      input.projectId,
      branchId,
      input.messageId ?? null,
      input.seq ?? null,
      label,
      createdAt,
      JSON.stringify(snapshot),
    );
    return this.get(id)!;
  }

  get(id: string): CheckpointRecord | undefined {
    const row = this.db.get<CheckpointRow>("SELECT * FROM checkpoints WHERE id = ?", id);
    return row ? rowToCheckpoint(row) : undefined;
  }

  list(sessionId: string): CheckpointRecord[] {
    return this.db
      .all<CheckpointRow>("SELECT * FROM checkpoints WHERE session_id = ? ORDER BY created_at ASC", sessionId)
      .map(rowToCheckpoint);
  }

  rollback(checkpointId: string): { restored: number; archived: number; checkpoint: CheckpointRecord } {
    return this.db.tx(() => {
      const cp = this.get(checkpointId);
      if (!cp) throw new Error(`checkpoint not found: ${checkpointId}`);
      const snapshot = cp.memorySnapshot as Snapshot;
      const snapRecords = Array.isArray(snapshot?.records) ? snapshot.records : [];
      const snapById = new Map(snapRecords.map((r) => [r.id, r]));
      let restored = 0;
      let archived = 0;

      // 1) Restore snapshot records that were changed after the checkpoint.
      for (const snap of snapRecords) {
        const cur = this.store.get(snap.id);
        if (!cur) continue;
        const needsRestore =
          cur.status !== snap.status ||
          cur.content !== snap.content ||
          cur.contentHash !== snap.contentHash ||
          cur.category !== snap.category ||
          cur.importance !== snap.importance ||
          cur.confidence !== snap.confidence ||
          cur.trust !== snap.trust ||
          cur.taskId !== snap.taskId ||
          cur.pinned !== snap.pinned ||
          cur.supersededBy !== snap.supersededBy ||
          cur.invalidatedReason !== snap.invalidatedReason ||
          cur.verification !== snap.verification ||
          cur.sourceMessageId !== snap.sourceMessageId ||
          cur.sourceRef !== snap.sourceRef ||
          cur.relatedIds.join(",") !== snap.relatedIds.join(",") ||
          cur.fileRefs.join(",") !== snap.fileRefs.join(",");
        if (needsRestore) {
          this.store.update(
            snap.id,
            {
              category: snap.category,
              content: snap.content,
              importance: snap.importance,
              confidence: snap.confidence,
              trust: snap.trust,
              taskId: snap.taskId,
              pinned: snap.pinned,
              status: snap.status,
              verification: snap.verification,
              supersededBy: snap.supersededBy,
              invalidatedReason: snap.invalidatedReason,
              relatedIds: snap.relatedIds,
              fileRefs: snap.fileRefs,
              sourceMessageId: snap.sourceMessageId,
              sourceRef: snap.sourceRef,
            },
            { changedBy: "system", reason: `rollback: restored checkpoint ${cp.id}` },
          );
          restored++;
        }
      }

      // 2) Archive branch-local records created after the checkpoint by this session.
      const current = this.scopeRecords(cp.projectId, cp.sessionId, cp.branchId);
      for (const rec of current) {
        if (snapById.has(rec.id)) continue;
        if (rec.originSessionId !== cp.sessionId) continue;
        // Records that existed at checkpoint time are in the snapshot and were skipped above, so
        // same-millisecond creations are safe to treat as "after" when no origin sequence is stored.
        // originSeq equal to cp.seq means the record was written while serving that prompt, i.e. after
        // its checkpoint was taken (the checkpoint captures the state before the prompt is processed).
        const createdAfter = cp.seq !== null && rec.originSeq !== null
          ? rec.originSeq >= cp.seq
          : rec.createdAt >= cp.createdAt;
        if (!createdAfter) continue;
        this.store.archive(rec.id, `rollback: created after checkpoint ${cp.id}`, { changedBy: "system" });
        archived++;
      }

      this.db.run(
        "INSERT INTO metric_events(ts, kind, session_id, project_id, data_json) VALUES(?, 'checkpoint_rollback', ?, ?, ?)",
        this.now(),
        cp.sessionId,
        cp.projectId,
        JSON.stringify({ checkpointId: cp.id, restored, archived }),
      );
      return { restored, archived, checkpoint: cp };
    });
  }

  /**
   * Creates the memory branch for a forked session and copies the old session's
   * branch-local memories into it. Project/global memory stays shared; the new
   * branch never writes back into the old branch's session-scoped records.
   */
  forkSession(input: { fromSessionId: string; toSessionId: string; projectId: string; now?: number }): { copied: number } {
    const now = input.now ?? this.now();
    return this.db.tx(() => {
      const oldBranch = this.db.get<{ branch_id: string }>("SELECT branch_id FROM sessions WHERE session_id = ?", input.fromSessionId)?.branch_id ?? input.fromSessionId;
      this.db.run(
        `INSERT INTO sessions(session_id, project_id, branch_id, parent_session_id, next_seq, created_at, updated_at)
         SELECT ?, project_id, ?, ?, next_seq, ?, ? FROM sessions WHERE session_id = ? ON CONFLICT(session_id) DO NOTHING`,
        input.toSessionId,
        input.toSessionId,
        input.fromSessionId,
        now,
        now,
        input.fromSessionId,
      );
      // If the parent session was never journaled, create the child row anyway.
      this.db.run(
        "INSERT OR IGNORE INTO sessions(session_id, project_id, branch_id, parent_session_id, next_seq, created_at, updated_at) VALUES(?, ?, ?, ?, 0, ?, ?)",
        input.toSessionId,
        input.projectId,
        input.toSessionId,
        input.fromSessionId,
        now,
        now,
      );
      const oldRecords = this.store.list(
        { projectId: input.projectId, sessionId: input.fromSessionId, branchId: oldBranch, scope: "session", statuses: ["active", "unresolved"] },
        { limit: 5000 },
      );
      let copied = 0;
      for (const r of oldRecords) {
        this.store.insert(
          {
            projectId: input.projectId,
            sessionId: input.toSessionId,
            branchId: input.toSessionId,
            scope: "session",
            category: r.category,
            content: r.content,
            sourceMessageId: r.sourceMessageId,
            sourceRef: r.sourceRef,
            importance: r.importance,
            confidence: r.confidence,
            trust: r.trust,
            status: r.status,
            taskId: r.taskId,
            relatedIds: [],
            pinned: r.pinned,
            verification: r.verification,
            fileRefs: r.fileRefs,
            dedupe: false,
            originSeq: null,
          },
          { changedBy: "system", reason: `fork: copied from session ${input.fromSessionId} (${r.id})` },
        );
        copied++;
      }
      this.db.run(
        "INSERT INTO metric_events(ts, kind, session_id, project_id, data_json) VALUES(?, 'session_fork', ?, ?, ?)",
        now,
        input.toSessionId,
        input.projectId,
        JSON.stringify({ from: input.fromSessionId, copied }),
      );
      return { copied };
    });
  }
}
