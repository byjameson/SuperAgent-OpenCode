import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/core/db.ts";
import { SCHEMA_V1, SCHEMA_VERSION } from "../src/core/schema.ts";

test("schema v2 migration adds project-scoped archive/memory indexes and preserves v1 data", () => {
  const dir = mkdtempSync(join(tmpdir(), "am-schema-migrate-"));
  const dbPath = join(dir, "memory.db");
  try {
    // Build a genuine v1 database with existing rows.
    const raw = new DatabaseSync(dbPath);
    raw.exec(SCHEMA_V1);
    raw.exec("PRAGMA user_version = 1");
    raw.prepare("INSERT INTO archived_messages(message_id, session_id, project_id, role, content_json, text, content_hash, created_at) VALUES(?,?,?,?,?,?,?,?)").run(
      "m1",
      "s1",
      "proj-a",
      "user",
      '{"text":"hello"}',
      "hello",
      "hash-m1",
      1,
    );
    raw.prepare("INSERT INTO tool_outputs(id, session_id, project_id, tool, call_id, content, content_hash, summary, bytes, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run(
      "out_1",
      "s1",
      "proj-a",
      "read",
      "call_1",
      "tool content",
      "hash-out-1",
      "summary",
      12,
      1,
    );
    raw.close();

    const db = openDb(dbPath);
    try {
      assert.equal(SCHEMA_VERSION, 2);
      assert.equal(db.get<{ user_version: number }>("PRAGMA user_version")?.user_version, 2);
      assert.equal(db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")?.value, "2");
      const indexes = (table: string) =>
        db.all<{ name: string }>(`PRAGMA index_list(${table})`).map((r) => r.name);
      assert.ok(indexes("archived_messages").includes("idx_archived_messages_project"));
      assert.ok(indexes("tool_outputs").includes("idx_tool_outputs_project"));
      assert.ok(indexes("tool_outputs").includes("idx_tool_outputs_session_call"));
      assert.ok(indexes("memories").includes("idx_memories_project_status_order"));
      assert.ok(indexes("memories").includes("idx_memories_task"));
      // Existing v1 rows survived the migration.
      assert.equal(db.get<{ text: string }>("SELECT text FROM archived_messages WHERE message_id = 'm1'")?.text, "hello");
      assert.equal(db.get<{ content: string }>("SELECT content FROM tool_outputs WHERE id = 'out_1'")?.content, "tool content");
      // The lazy cold-start project lookups use the new covering indexes instead of scanning.
      const archivePlan = db.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT 1 FROM archived_messages WHERE project_id = ? LIMIT 1", "proj-a").map((r) => r.detail).join(" | ");
      const toolPlan = db.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT 1 FROM tool_outputs WHERE project_id = ? LIMIT 1", "proj-a").map((r) => r.detail).join(" | ");
      assert.match(archivePlan, /idx_archived_messages_project/);
      assert.match(toolPlan, /idx_tool_outputs_project/);
    } finally {
      db.close();
    }
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows may keep the SQLite handle briefly; temp dirs are cleaned by the OS.
    }
  }
});
