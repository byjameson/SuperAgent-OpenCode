import type { EngineConfig } from "./config.ts";
import type { Db } from "./db.ts";
import type { EnvironmentTracker } from "./environment.ts";
import { newId } from "./ids.ts";
import type { ArchiveStore } from "./archive.ts";
import type { MemoryStore } from "./memory.ts";
import type { MemoryIssue, MemoryRecord } from "./types.ts";

export interface VerifyResult {
  newIssues: number;
  openIssues: MemoryIssue[];
  staleFiles: string[];
}

export interface RepairOp {
  id: string;
  action: "update" | "invalidate" | "archive" | "supersede";
  patch?: Record<string, unknown>;
  newRecord?: Record<string, unknown>;
  evidenceMessageIds?: string[];
  reason: string;
}

export interface RepairResult {
  ok: boolean;
  id: string;
  action: string;
  recordId?: string;
  error?: string;
  resolvedIssues?: number;
}

function rowToIssue(row: {
  id: string;
  project_id: string;
  memory_id: string | null;
  kind: string;
  detail: string;
  status: string;
  created_at: number;
  resolved_at: number | null;
  resolution: string | null;
}): MemoryIssue {
  return {
    id: row.id,
    projectId: row.project_id,
    memoryId: row.memory_id,
    kind: row.kind,
    detail: row.detail,
    status: row.status as MemoryIssue["status"],
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolution: row.resolution,
  };
}

/**
 * Deterministic verification + evidence-based repair audit. Semantic judgment
 * (what the correct value is) always belongs to the main model, which supplies
 * evidence message ids from the original conversation/tool archive.
 */
export class VerificationEngine {
  private readonly db: Db;
  private readonly store: MemoryStore;
  private readonly archive: ArchiveStore;
  private readonly env: EnvironmentTracker;
  private readonly config: EngineConfig;
  private readonly now: () => number;

  constructor(db: Db, store: MemoryStore, archive: ArchiveStore, env: EnvironmentTracker, config: EngineConfig, now?: () => number) {
    this.db = db;
    this.store = store;
    this.archive = archive;
    this.env = env;
    this.config = config;
    this.now = now ?? (() => Date.now());
  }

  createIssue(projectId: string, memoryId: string | null, kind: string, detail: string): { id: string; created: boolean } {
    const existing = this.db.get<{ id: string }>(
      "SELECT id FROM memory_issues WHERE project_id = ? AND memory_id IS ? AND kind = ? AND status = 'open'",
      projectId,
      memoryId,
      kind,
    );
    if (existing) return { id: existing.id, created: false };
    const id = newId("iss");
    this.db.run(
      "INSERT INTO memory_issues(id, project_id, memory_id, kind, detail, status, created_at) VALUES(?, ?, ?, ?, ?, 'open', ?)",
      id,
      projectId,
      memoryId,
      kind,
      detail,
      this.now(),
    );
    return { id, created: true };
  }

  listIssues(projectId: string, status?: MemoryIssue["status"]): MemoryIssue[] {
    const rows = status
      ? this.db.all<Parameters<typeof rowToIssue>[0]>("SELECT * FROM memory_issues WHERE project_id = ? AND status = ? ORDER BY created_at ASC", projectId, status)
      : this.db.all<Parameters<typeof rowToIssue>[0]>("SELECT * FROM memory_issues WHERE project_id = ? ORDER BY created_at ASC", projectId);
    return rows.map(rowToIssue);
  }

  private openIssue(projectId: string, memoryId: string | null, kind: string, detail: string): boolean {
    return this.createIssue(projectId, memoryId, kind, detail).created;
  }

  /**
   * Deterministic checks:
   *  - externally modified files invalidate related memories (stale)
   *  - missing provenance sources
   *  - conflicting pinned user instructions
   *  - duplicate active records
   *  - very low confidence active records
   */
  verify(projectId: string): VerifyResult {
    let newIssues = 0;
    const staleFiles: string[] = [];

    if (this.config.verification.checkStaleFiles) {
      const reval = this.env.revalidate(projectId, { maxFiles: this.config.environment.maxFilesPerRevalidate });
      for (const c of reval.changed) staleFiles.push(c.path);
      if (reval.staleMemoryIds.length > 0) {
        const changedDesc = reval.changed.map((c) => `${c.path} (${c.previousHash.slice(0, 8)} -> ${c.currentHash ? c.currentHash.slice(0, 8) : "missing"})`).join(", ");
        for (const memoryId of reval.staleMemoryIds) {
          if (this.config.verification.autoMarkStaleFiles) {
            const rec = this.store.get(memoryId);
            if (rec && rec.verification !== "stale") {
              this.store.update(memoryId, { verification: "stale" }, { changedBy: "system", reason: "verification: referenced file changed externally" });
            }
          }
          if (this.openIssue(projectId, memoryId, "stale_file", `Referenced file changed externally: ${changedDesc}. Re-read the current file before relying on this memory.`)) newIssues++;
        }
      }
    }

    const active = this.store.list({ projectId, statuses: ["active"] }, { limit: 2000 });

    // 1) missing source references
    for (const rec of active) {
      if (!rec.sourceMessageId) continue;
      const inJournal = !!this.db.get<{ c: number }>(
        "SELECT 1 c FROM messages WHERE message_id = ? AND (project_id = '' OR project_id = ?)",
        rec.sourceMessageId,
        projectId,
      );
      const archived = this.archive.getArchivedMessage(rec.sourceMessageId);
      const inArchive = archived !== undefined && (!archived.projectId || archived.projectId === projectId);
      if (!inJournal && !inArchive) {
        if (this.openIssue(projectId, rec.id, "missing_source", `Source message ${rec.sourceMessageId} was not found in the journal or archive.`)) newIssues++;
      }
    }

    // 2) conflicting pinned user instructions in the same category
    const instructionCategories = new Set(["User Instructions", "Hard Constraints", "Forbidden Actions"]);
    const pinnedByCat = new Map<string, MemoryRecord[]>();
    for (const rec of active) {
      if (!rec.pinned) continue;
      if (!instructionCategories.has(rec.category)) continue;
      if (!(rec.trust === "user" || rec.trust === "project" || rec.trust === "system" || rec.trust === "developer")) continue;
      const arr = pinnedByCat.get(rec.category) ?? [];
      arr.push(rec);
      pinnedByCat.set(rec.category, arr);
    }
    for (const [category, recs] of pinnedByCat) {
      const distinct = new Map<string, MemoryRecord>();
      for (const r of recs) distinct.set(r.contentHash, r);
      if (distinct.size > 1) {
        for (const r of distinct.values()) {
          if (this.openIssue(projectId, r.id, "conflicting_pinned_instructions", `Multiple pinned ${category} records conflict (${recs.map((x) => x.id).join(", ")}). Verify against the original user messages and supersede/invalidate the outdated one.`)) newIssues++;
        }
      }
    }

    // 3) duplicates
    const byHash = new Map<string, MemoryRecord[]>();
    for (const rec of active) {
      const key = `${rec.scope}|${rec.branchId}|${rec.contentHash}`;
      const arr = byHash.get(key) ?? [];
      arr.push(rec);
      byHash.set(key, arr);
    }
    for (const recs of byHash.values()) {
      if (recs.length > 1) {
        for (const r of recs) {
          if (this.openIssue(projectId, r.id, "duplicate", `Duplicate active content: ${recs.map((x) => x.id).join(", ")}`)) newIssues++;
        }
      }
    }

    // 4) very low confidence
    for (const rec of active) {
      if (!rec.pinned && rec.confidence < 0.2) {
        if (this.openIssue(projectId, rec.id, "low_confidence", `Active record has very low confidence (${rec.confidence}); verify or invalidate it.`)) newIssues++;
      }
    }

    return { newIssues, openIssues: this.listIssues(projectId, "open"), staleFiles };
  }

  countRepairs(memoryId: string): number {
    const rows = this.db.all<{ data_json: string }>("SELECT data_json FROM metric_events WHERE kind = 'memory_repair'");
    let count = 0;
    for (const row of rows) {
      try {
        if ((JSON.parse(row.data_json) as { memoryId?: string }).memoryId === memoryId) count++;
      } catch {
        // ignore malformed metric
      }
    }
    return count;
  }

  repair(
    projectId: string,
    ops: RepairOp[],
    changedBy: "model" | "user" | "system" | "adapter" | "tool" = "model",
    sessionId: string | null = null,
  ): RepairResult[] {
    const results: RepairResult[] = [];
    for (const inputOp of ops) {
      let op = inputOp;
      try {
        const rec = this.store.get(op.id);
        if (!rec || rec.projectId !== projectId) {
          results.push({ ok: false, id: op.id, action: op.action, error: "memory not found" });
          continue;
        }
        if (changedBy === "model" || changedBy === "tool") {
          // Repair obeys the same trust rules as update/insert: no trust escalation,
          // no pinning of untrusted records, and no rewriting a trusted record's
          // meaning while keeping its trust.
          const trusted =
            rec.trust === "user" || rec.trust === "project" || rec.trust === "system" || rec.trust === "developer";
          const next: RepairOp = { ...op };
          if (op.patch && typeof op.patch === "object") {
            const patch = { ...op.patch };
            delete patch.trust;
            const semantic =
              patch.content !== undefined ||
              patch.category !== undefined ||
              patch.sourceMessageId !== undefined ||
              patch.sourceRef !== undefined;
            if (trusted && semantic) {
              patch.trust = "model";
              patch.pinned = false;
              this.store.recordEvent("trust_downgrade", projectId, sessionId, {
                memoryId: rec.id,
                reason: "trusted_record_repaired_without_user_provenance",
              });
            } else if (patch.pinned === true && !trusted) {
              patch.pinned = false;
              this.store.recordEvent("trust_downgrade", projectId, sessionId, {
                memoryId: rec.id,
                reason: "repair_pin_without_provenance",
              });
            }
            next.patch = patch;
          }
          if (op.newRecord && typeof op.newRecord === "object") {
            const nr = { ...(op.newRecord as Record<string, unknown>) };
            const claimedTrusted =
              nr.trust === "user" || nr.trust === "project" || nr.trust === "system" || nr.trust === "developer";
            if (trusted || claimedTrusted || nr.pinned === true) {
              this.store.recordEvent("trust_downgrade", projectId, sessionId, {
                memoryId: rec.id,
                reason: "repair_supersede_without_user_provenance",
              });
            }
            nr.trust = "model";
            nr.pinned = false;
            next.newRecord = nr;
          }
          op = next;
        }
        if (op.id !== undefined && this.countRepairs(op.id) >= this.config.verification.maxRepairAttempts) {
          results.push({ ok: false, id: op.id, action: op.action, error: `repair budget exhausted (${this.config.verification.maxRepairAttempts} attempts)` });
          continue;
        }
        // Evidence is mandatory for changing content or superseding a record.
        let evidence: string[] = [];
        if (op.action === "update" || op.action === "supersede") {
          evidence = (op.evidenceMessageIds ?? []).filter((id) => {
            const inJournal = !!this.db.get<{ c: number }>(
              "SELECT 1 c FROM messages WHERE message_id = ? AND (project_id = '' OR project_id = ?)",
              id,
              projectId,
            );
            return inJournal || this.archive.getSource(id, projectId) !== undefined;
          });
          if (evidence.length === 0) {
            this.db.run("INSERT INTO metric_events(ts, kind, project_id, data_json) VALUES(?, 'repair_without_evidence', ?, ?)", this.now(), projectId, JSON.stringify({ memoryId: op.id, action: op.action }));
            results.push({ ok: false, id: op.id, action: op.action, error: "repair rejected: evidenceMessageIds must reference existing original messages/tool outputs" });
            continue;
          }
        }
        let updated: MemoryRecord | undefined;
        let repairedId = op.id;
        if (op.action === "update") {
          updated = this.store.update(op.id, op.patch ?? {}, { changedBy, reason: `repair: ${op.reason} [evidence: ${evidence.join(",")}]` });
          // A successful evidence-backed update clears the stale/disputed verification mark.
          if (updated && op.patch?.verification === undefined) {
            updated = this.store.update(op.id, { verification: "verified" }, { changedBy, reason: `repair: verified against evidence [${evidence.join(",")}]` });
          }
          for (const path of rec.fileRefs) this.env.refreshMemoryRef(rec.id, projectId, path);
        } else if (op.action === "invalidate") {
          updated = this.store.invalidate(op.id, `repair: ${op.reason}`, { changedBy });
        } else if (op.action === "archive") {
          updated = this.store.archive(op.id, `repair: ${op.reason}`, { changedBy });
        } else if (op.action === "supersede") {
          let newId = typeof op.patch?.supersededBy === "string" ? op.patch.supersededBy : undefined;
          if (newId) {
            const target = this.store.get(newId);
            if (!target || target.projectId !== projectId) throw new Error("supersede target not found in this project");
          }
          if (!newId && op.newRecord) {
            const r = op.newRecord as Record<string, unknown>;
            const evidenceSource = evidence[0] ? this.archive.getSource(evidence[0], projectId) : undefined;
            const defaultSourceRef = evidenceSource
              ? `${evidenceSource.kind === "tool_output" ? "tool" : "message"}:${evidenceSource.id}`
              : `message:${evidence[0] ?? ""}`;
            const ins = this.store.insert(
              {
                projectId,
                sessionId: (r.sessionId as string | null | undefined) ?? rec.sessionId,
                scope: (r.scope as MemoryRecord["scope"] | undefined) ?? rec.scope,
                branchId: (r.branchId as string | undefined) ?? rec.branchId,
                category: String(r.category ?? rec.category),
                content: String(r.content ?? ""),
                importance: typeof r.importance === "number" ? r.importance : rec.importance,
                confidence: typeof r.confidence === "number" ? r.confidence : rec.confidence,
                trust: (r.trust as MemoryRecord["trust"] | undefined) ?? rec.trust,
                sourceMessageId: (r.sourceMessageId as string | null | undefined) ?? rec.sourceMessageId,
                sourceRef: (r.sourceRef as string | null | undefined) ?? defaultSourceRef,
                pinned: typeof r.pinned === "boolean" ? r.pinned : rec.pinned,
                verification: "verified",
                taskId: (r.taskId as string | null | undefined) ?? rec.taskId,
                relatedIds: Array.isArray(r.relatedIds) ? (r.relatedIds as string[]) : undefined,
                fileRefs: Array.isArray(r.fileRefs) ? (r.fileRefs as string[]) : rec.fileRefs,
              },
              { changedBy, reason: `repair: supersede ${rec.id} [evidence: ${evidence.join(",")}]` },
            );
            newId = ins.record.id;
          }
          if (!newId) throw new Error("supersede requires newRecord or patch.supersededBy");
          updated = this.store.supersede(op.id, newId, { changedBy });
          repairedId = newId;
        }
        if (!updated) {
          results.push({ ok: false, id: op.id, action: op.action, error: "repair failed" });
          continue;
        }
        // Resolve open issues for this memory.
        const now = this.now();
        const resolution = `resolved by ${op.action}: ${op.reason}${evidence.length ? ` [evidence: ${evidence.join(",")}]` : ""}`;
        const resolved = this.db.run("UPDATE memory_issues SET status = 'resolved', resolved_at = ?, resolution = ? WHERE project_id = ? AND memory_id = ? AND status = 'open'", now, resolution, projectId, op.id);
        this.db.run(
          "INSERT INTO metric_events(ts, kind, project_id, data_json) VALUES(?, 'memory_repair', ?, ?)",
          now,
          projectId,
          JSON.stringify({ memoryId: op.id, action: op.action, evidence, reason: op.reason }),
        );
        results.push({ ok: true, id: op.id, action: op.action, recordId: repairedId, resolvedIssues: resolved.changes });
      } catch (err) {
        results.push({ ok: false, id: op.id, action: op.action, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return results;
  }
}
