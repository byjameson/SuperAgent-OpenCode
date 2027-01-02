import type { Db } from "./db.ts";
import { newId } from "./ids.ts";
import type {
  DeliveryMode,
  JournalInput,
  JournalMessage,
  MessageState,
} from "./types.ts";

interface MessageRow {
  message_id: string;
  session_id: string;
  project_id: string;
  seq: number;
  role: string;
  content: string;
  attachments_json: string;
  metadata_json: string;
  delivery: string;
  state: string;
  retry_count: number;
  request_ref: string | null;
  error: string | null;
  received_at: number;
  updated_at: number;
  delivered_at: number | null;
}

function rowToMessage(row: MessageRow): JournalMessage {
  let attachments: unknown[] = [];
  let metadata: Record<string, unknown> = {};
  try {
    attachments = JSON.parse(row.attachments_json) as unknown[];
  } catch {
    attachments = [];
  }
  try {
    metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
  } catch {
    metadata = {};
  }
  return {
    messageId: row.message_id,
    sessionId: row.session_id,
    projectId: row.project_id,
    seq: row.seq,
    role: row.role,
    content: row.content,
    attachments,
    metadata,
    delivery: row.delivery as DeliveryMode,
    state: row.state as MessageState,
    retryCount: row.retry_count,
    requestRef: row.request_ref,
    error: row.error,
    receivedAt: row.received_at,
    updatedAt: row.updated_at,
    deliveredAt: row.delivered_at,
  };
}

const ALLOWED_TRANSITIONS: Record<MessageState, MessageState[]> = {
  received: ["queued", "in_flight", "cancelled", "failed", "delivery_unknown"],
  queued: ["in_flight", "received", "cancelled", "failed", "delivery_unknown"],
  in_flight: ["provider_accepted", "failed", "delivery_unknown", "cancelled", "processed"],
  provider_accepted: ["processed", "failed", "delivery_unknown"],
  failed: ["queued", "received", "cancelled", "in_flight", "delivery_unknown"],
  delivery_unknown: ["queued", "in_flight", "failed", "cancelled"],
  processed: [],
  cancelled: [],
};

/**
 * Durable message journal. Every accepted user prompt is written here before
 * model delivery and is never deleted by memory optimization.
 *
 * The journal is idempotent by harness message id: hooks are allowed to run
 * more than once for the same admission, and the original content/order wins.
 */
export class MessageJournal {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  ensureSession(sessionId: string, projectId: string, now: number): { branchId: string } {
    const existing = this.db.get<{ branch_id: string }>("SELECT branch_id FROM sessions WHERE session_id = ?", sessionId);
    if (existing) return { branchId: existing.branch_id };
    this.db.run(
      "INSERT INTO sessions(session_id, project_id, branch_id, next_seq, created_at, updated_at) VALUES(?, ?, ?, 0, ?, ?) ON CONFLICT(session_id) DO NOTHING",
      sessionId,
      projectId,
      sessionId,
      now,
      now,
    );
    const row = this.db.get<{ branch_id: string }>("SELECT branch_id FROM sessions WHERE session_id = ?", sessionId);
    return { branchId: row?.branch_id ?? sessionId };
  }

  /**
   * Idempotently records an accepted user message. Returns the stored record and
   * whether it was a duplicate of an earlier admission.
   */
  journal(input: JournalInput): { message: JournalMessage; duplicate: boolean } {
    const now = input.receivedAt ?? Date.now();
    const projectId = input.projectId ?? "";
    const delivery: DeliveryMode = input.delivery === "queue" ? "queue" : "steer";
    return this.db.tx(() => {
      this.ensureSession(input.sessionId, projectId, now);
      const existing = this.db.get<MessageRow>("SELECT * FROM messages WHERE message_id = ?", input.messageId);
      if (existing) {
        const duplicate = existing.content !== input.content || existing.session_id !== input.sessionId;
        this.db.run(
          "INSERT INTO metric_events(ts, kind, session_id, project_id, data_json) VALUES(?, 'duplicate_message', ?, ?, ?)",
          now,
          input.sessionId,
          projectId,
          JSON.stringify({ messageId: input.messageId, contentDiffers: duplicate }),
        );
        return { message: rowToMessage(existing), duplicate: true };
      }
      this.db.run(
        "UPDATE sessions SET next_seq = next_seq + 1, updated_at = ?, project_id = CASE WHEN project_id = '' THEN ? ELSE project_id END WHERE session_id = ?",
        now,
        projectId,
        input.sessionId,
      );
      const seq = this.db.get<{ next_seq: number }>("SELECT next_seq FROM sessions WHERE session_id = ?", input.sessionId)!.next_seq;
      const initialState: MessageState = delivery === "queue" ? "queued" : "received";
      this.db.run(
        `INSERT INTO messages(message_id, session_id, project_id, seq, role, content, attachments_json, metadata_json, delivery, state, retry_count, received_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        input.messageId,
        input.sessionId,
        projectId,
        seq,
        input.role ?? "user",
        input.content,
        JSON.stringify(input.attachments ?? []),
        JSON.stringify(input.metadata ?? {}),
        delivery,
        initialState,
        now,
        now,
      );
      const row = this.db.get<MessageRow>("SELECT * FROM messages WHERE message_id = ?", input.messageId)!;
      return { message: rowToMessage(row), duplicate: false };
    });
  }

  getMessage(messageId: string): JournalMessage | undefined {
    const row = this.db.get<MessageRow>("SELECT * FROM messages WHERE message_id = ?", messageId);
    return row ? rowToMessage(row) : undefined;
  }

  listMessages(sessionId: string): JournalMessage[] {
    return this.db
      .all<MessageRow>("SELECT * FROM messages WHERE session_id = ? ORDER BY seq ASC", sessionId)
      .map(rowToMessage);
  }

  listProjectMessages(projectId: string, limit = 200): JournalMessage[] {
    return this.db
      .all<MessageRow>("SELECT * FROM messages WHERE project_id = ? ORDER BY received_at DESC LIMIT ?", projectId, limit)
      .map(rowToMessage)
      .reverse();
  }

  /**
   * Messages accepted but not yet confirmed as processed by the provider.
   * "notSentOnly" returns only records that have never entered a request.
   */
  pending(sessionId: string, opts?: { includeUncertain?: boolean }): JournalMessage[] {
    const states: MessageState[] = opts?.includeUncertain
      ? ["received", "queued", "failed", "delivery_unknown"]
      : ["received", "queued"];
    const placeholders = states.map(() => "?").join(",");
    return this.db
      .all<MessageRow>(
        `SELECT * FROM messages WHERE session_id = ? AND state IN (${placeholders}) ORDER BY seq ASC`,
        sessionId,
        ...states,
      )
      .map(rowToMessage);
  }

  pendingCount(sessionId?: string): number {
    const states = "('received','queued','in_flight','provider_accepted','failed','delivery_unknown')";
    if (sessionId) {
      return this.db.get<{ c: number }>(`SELECT COUNT(*) c FROM messages WHERE session_id = ? AND state IN ${states}`, sessionId)!.c;
    }
    return this.db.get<{ c: number }>(`SELECT COUNT(*) c FROM messages WHERE state IN ${states}`)!.c;
  }

  private transition(messageIds: string[], next: MessageState, extra?: { requestRef?: string | null; error?: string | null }): number {
    if (messageIds.length === 0) return 0;
    const now = Date.now();
    let changed = 0;
    this.db.tx(() => {
      for (const id of messageIds) {
        const row = this.db.get<MessageRow>("SELECT * FROM messages WHERE message_id = ?", id);
        if (!row) continue;
        const current = row.state as MessageState;
        if (current === next) continue;
        if (!(ALLOWED_TRANSITIONS[current] ?? []).includes(next)) continue;
        const requestRef = extra?.requestRef !== undefined ? extra.requestRef : row.request_ref;
        const error = extra?.error !== undefined ? extra.error : row.error;
        const deliveredAt = next === "provider_accepted" || next === "processed" ? (row.delivered_at ?? now) : row.delivered_at;
        this.db.run(
          "UPDATE messages SET state = ?, updated_at = ?, request_ref = ?, error = ?, delivered_at = ? WHERE message_id = ?",
          next,
          now,
          requestRef,
          error,
          deliveredAt,
          id,
        );
        changed++;
      }
    });
    return changed;
  }

  markInFlight(messageIds: string[], requestRef: string): number {
    return this.transition(messageIds, "in_flight", { requestRef, error: null });
  }

  markProviderAccepted(messageIds: string[]): number {
    return this.transition(messageIds, "provider_accepted", { error: null });
  }

  markProcessed(messageIds: string[]): number {
    return this.transition(messageIds, "processed", { error: null });
  }

  markFailed(messageIds: string[], error: string): number {
    return this.transition(messageIds, "failed", { error });
  }

  markDeliveryUnknown(messageIds: string[], error: string): number {
    return this.transition(messageIds, "delivery_unknown", { error });
  }

  cancel(messageId: string): boolean {
    const row = this.db.get<MessageRow>("SELECT * FROM messages WHERE message_id = ?", messageId);
    if (!row) return false;
    // Once dispatched (in_flight/provider_accepted) the message is no longer in
    // the delivery queue; do not fake a cancellation of an in-flight request.
    if (!["received", "queued", "failed", "delivery_unknown"].includes(row.state)) return false;
    return this.transition([messageId], "cancelled") > 0;
  }

  /** Explicit retry of a failed/uncertain message. Only ever called by user/agent decision, never automatically. */
  requeue(messageIds: string[]): number {
    let changed = 0;
    for (const id of messageIds) {
      const row = this.db.get<MessageRow>("SELECT * FROM messages WHERE message_id = ?", id);
      if (!row) continue;
      if (row.state === "processed" || row.state === "cancelled" || row.state === "in_flight" || row.state === "provider_accepted") continue;
      const did = this.transition([id], "queued");
      if (did > 0) {
        changed += did;
        this.db.run("UPDATE messages SET retry_count = retry_count + 1 WHERE message_id = ?", id);
      }
    }
    return changed;
  }

  /**
   * Crash/restart recovery: anything that was in flight before the process
   * stopped is uncertain, not successful and not deleted. It is marked
   * delivery_unknown so the user/agent can decide whether to retry.
   */
  recoverStaleInFlight(timeoutMs: number, now = Date.now()): number {
    const cutoff = now - timeoutMs;
    const rows = this.db.all<{ message_id: string }>(
      "SELECT message_id FROM messages WHERE state IN ('in_flight','provider_accepted') AND updated_at <= ?",
      cutoff,
    );
    if (rows.length === 0) return 0;
    return this.transition(
      rows.map((r) => r.message_id),
      "delivery_unknown",
      { error: "in-flight request did not complete before timeout/restart; delivery unknown" },
    );
  }

  /** Records a delivery failure reported by the harness for the session's in-flight request. */
  failInFlightForSession(sessionId: string, error: string): number {
    const rows = this.db.all<{ message_id: string }>(
      "SELECT message_id FROM messages WHERE session_id = ? AND state IN ('in_flight','provider_accepted')",
      sessionId,
    );
    return this.markDeliveryUnknown(rows.map((r) => r.message_id), error);
  }
}

export function newRequestRef(): string {
  return newId("req");
}
