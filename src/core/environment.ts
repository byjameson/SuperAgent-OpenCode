import { existsSync, readFileSync, statSync } from "node:fs";
import { sha256 } from "./ids.ts";
import type { Db } from "./db.ts";

export interface FileState {
  projectId: string;
  path: string;
  hash: string;
  size: number;
  mtimeMs: number;
  checkedAt: number;
}

export interface RevalidationResult {
  checked: number;
  changed: Array<{ path: string; previousHash: string; currentHash: string | null }>;
  /** Active-memory ids whose referenced file changed or disappeared. */
  staleMemoryIds: string[];
}

/**
 * Lightweight environment state tracking. It hashes only files explicitly
 * registered (by tool hooks or memory fileRefs), never the whole repository.
 */
export class EnvironmentTracker {
  private readonly db: Db;
  private readonly now: () => number;

  constructor(db: Db, options?: { now?: () => number }) {
    this.db = db;
    this.now = options?.now ?? (() => Date.now());
  }

  static hashFile(path: string): { hash: string; size: number; mtimeMs: number } | null {
    try {
      if (!existsSync(path)) return null;
      const stat = statSync(path);
      if (!stat.isFile()) return null;
      const content = readFileSync(path);
      return { hash: sha256(content.toString("utf8")), size: stat.size, mtimeMs: Math.floor(stat.mtimeMs) };
    } catch {
      return null;
    }
  }

  trackFile(projectId: string, path: string, provided?: { hash: string; size?: number; mtimeMs?: number }): FileState | undefined {
    const computed = provided ?? EnvironmentTracker.hashFile(path);
    if (!computed) {
      // File does not exist (yet): remove stale state if any is left as-is; do not invent a hash.
      return undefined;
    }
    const now = this.now();
    const size = computed.size ?? 0;
    const mtimeMs = computed.mtimeMs ?? 0;
    this.db.run(
      `INSERT INTO file_states(project_id, path, hash, size, mtime_ms, checked_at) VALUES(?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, path) DO UPDATE SET hash = excluded.hash, size = excluded.size, mtime_ms = excluded.mtime_ms, checked_at = excluded.checked_at`,
      projectId,
      path,
      computed.hash,
      size,
      mtimeMs,
      now,
    );
    return { projectId, path, hash: computed.hash, size, mtimeMs, checkedAt: now };
  }

  getFileState(projectId: string, path: string): FileState | undefined {
    const row = this.db.get<{ project_id: string; path: string; hash: string; size: number; mtime_ms: number; checked_at: number }>(
      "SELECT * FROM file_states WHERE project_id = ? AND path = ?",
      projectId,
      path,
    );
    return row
      ? { projectId: row.project_id, path: row.path, hash: row.hash, size: row.size, mtimeMs: row.mtime_ms, checkedAt: row.checked_at }
      : undefined;
  }

  /** Re-hashes registered files only (optionally capped) and reports changed files + affected memories. */
  revalidate(projectId: string, opts?: { maxFiles?: number }): RevalidationResult {
    const maxFiles = Math.max(1, opts?.maxFiles ?? 50);
    const rows = this.db.all<{ path: string; hash: string }>(
      "SELECT path, hash FROM file_states WHERE project_id = ? ORDER BY checked_at ASC LIMIT ?",
      projectId,
      maxFiles,
    );
    const changed: RevalidationResult["changed"] = [];
    const stale = new Set<string>();
    const now = this.now();
    for (const row of rows) {
      const current = EnvironmentTracker.hashFile(row.path);
      const currentHash = current?.hash ?? null;
      if (currentHash !== row.hash) {
        changed.push({ path: row.path, previousHash: row.hash, currentHash });
        if (current) {
          this.db.run(
            "UPDATE file_states SET hash = ?, size = ?, mtime_ms = ?, checked_at = ? WHERE project_id = ? AND path = ?",
            current.hash,
            current.size,
            current.mtimeMs,
            now,
            projectId,
            row.path,
          );
        } else {
          this.db.run("UPDATE file_states SET checked_at = ? WHERE project_id = ? AND path = ?", now, projectId, row.path);
        }
        const refs = this.db.all<{ memory_id: string }>(
          `SELECT r.memory_id FROM memory_file_refs r JOIN memories m ON m.id = r.memory_id
           WHERE r.project_id = ? AND r.path = ? AND m.status = 'active' AND (r.hash_at_write != ? OR ? IS NULL)`,
          projectId,
          row.path,
          currentHash ?? "",
          currentHash,
        );
        for (const ref of refs) stale.add(ref.memory_id);
        // If the file did not exist before and still doesn't, no change.
      } else {
        // Refresh checked_at for unchanged files too so bounded revalidation rotates
        // through all tracked files instead of starving newer rows forever.
        this.db.run("UPDATE file_states SET checked_at = ? WHERE project_id = ? AND path = ?", now, projectId, row.path);
      }
    }
    return { checked: rows.length, changed, staleMemoryIds: [...stale] };
  }

  /** Marks a file hash in memory_file_refs as current after a memory is verified against the fresh file. */
  refreshMemoryRef(memoryId: string, projectId: string, path: string): void {
    const state = this.getFileState(projectId, path);
    if (!state) return;
    this.db.run(
      "UPDATE memory_file_refs SET hash_at_write = ? WHERE memory_id = ? AND project_id = ? AND path = ?",
      state.hash,
      memoryId,
      projectId,
      path,
    );
  }
}
