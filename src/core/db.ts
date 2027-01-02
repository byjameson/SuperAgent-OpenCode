import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS, SCHEMA_VERSION } from "./schema.ts";

function hardenPermissions(path: string, mode: number): void {
  if (process.platform === "win32") return;
  try {
    chmodSync(path, mode);
  } catch {
    // best-effort: filesystems without POSIX modes may reject chmod
  }
}

export type SqlValue = null | number | bigint | string | Uint8Array;

/**
 * Thin synchronous SQLite wrapper around node:sqlite (works in Node >= 24 and
 * in OpenCode's Bun runtime, verified by the runtime probe).
 */
export class Db {
  readonly raw: DatabaseSync;
  readonly filename: string;
  private txDepth = 0;
  private closed = false;

  constructor(filename: string) {
    this.filename = filename;
    if (filename !== ":memory:") {
      const dir = dirname(filename);
      const dirExisted = dir === "." || existsSync(dir);
      mkdirSync(dir, { recursive: true });
      // Never chmod a pre-existing parent/shared directory (e.g. ".", /tmp, or a user folder).
      if (!dirExisted) hardenPermissions(dir, 0o700);
    }
    this.raw = new DatabaseSync(filename);
    if (filename !== ":memory:") hardenPermissions(filename, 0o600);
    this.raw.exec("PRAGMA busy_timeout = 5000");
    if (filename !== ":memory:") {
      try {
        this.raw.exec("PRAGMA journal_mode = WAL");
      } catch {
        // WAL is unavailable on some network filesystems; DELETE journaling still works.
      }
    }
    this.raw.exec("PRAGMA synchronous = NORMAL");
    this.raw.exec("PRAGMA foreign_keys = ON");
    this.migrate();
  }

  private migrate(): void {
    const current = Number((this.get<{ user_version: number }>("PRAGMA user_version")?.user_version) ?? 0);
    if (current > SCHEMA_VERSION) {
      throw new Error(`Database schema version ${current} is newer than supported ${SCHEMA_VERSION}`);
    }
    for (const migration of MIGRATIONS) {
      if (migration.version <= current) continue;
      this.tx(() => {
        this.raw.exec(migration.sql);
        this.raw.exec(`PRAGMA user_version = ${migration.version}`);
      });
    }
    if (current < 1) {
      this.run("INSERT OR REPLACE INTO meta(key, value) VALUES('created_at', ?)", String(Date.now()));
    }
    this.run("INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', ?)", String(SCHEMA_VERSION));
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  run(sql: string, ...params: SqlValue[]): { changes: number; lastInsertRowid: number } {
    const r = this.raw.prepare(sql).run(...params);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  get<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T | undefined {
    return this.raw.prepare(sql).get(...params) as T | undefined;
  }

  all<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T[] {
    return this.raw.prepare(sql).all(...params) as T[];
  }

  /** Runs fn in a transaction. Nested calls join the outer transaction. */
  tx<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      this.txDepth++;
      try {
        return fn();
      } finally {
        this.txDepth--;
      }
    }
    this.raw.exec("BEGIN IMMEDIATE");
    this.txDepth = 1;
    try {
      const result = fn();
      this.raw.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.raw.exec("ROLLBACK");
      } catch {
        // Ignore rollback error so the original failure surfaces.
      }
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.raw.close();
    } catch {
      // ignore
    }
  }
}

export function openDb(filename: string): Db {
  return new Db(filename);
}
