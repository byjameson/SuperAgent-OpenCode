import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryEngine } from "../src/core/index.ts";

test("maintenance prune caps oldest archive/metric rows, cleans FTS, supports dry-run and auto-prune on open", () => {
  const dir = mkdtempSync(join(tmpdir(), "am-maintenance-"));
  const dataDir = join(dir, "data");
  try {
    let engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    const count = (table: string) => engine.db.get<{ c: number }>(`SELECT COUNT(*) c FROM ${table}`)?.c ?? 0;
    try {
      const markers = ["one", "two", "three", "four", "five"];
      for (let i = 1; i <= 5; i++) {
        engine.archive.archiveMessage({
          messageId: `m${i}`,
          sessionId: "s1",
          projectId: "p1",
          role: "user",
          text: `archiveword${markers[i - 1]} marker`,
        });
      }
      for (let i = 1; i <= 3; i++) {
        engine.archive.archiveToolOutput({
          id: `out_${i}`,
          sessionId: "s1",
          projectId: "p1",
          tool: "read",
          content: ["obsoletetoolone", "obsoletetooltwo", "kepttoolthree"][i - 1] + " marker",
        });
      }
      for (let i = 1; i <= 5; i++) engine.metrics.recordEvent("test_event", { projectId: "p1", data: { i } });
      const metricBefore = count("metric_events");

      const dry = engine.maintenance.plan({ maxArchivedMessages: 2, maxToolOutputs: 1, maxMetricEvents: 2 });
      assert.deepEqual(dry, { archivedMessages: 3, toolOutputs: 2, metricEvents: metricBefore - 2 });
      assert.equal(count("archived_messages"), 5);
      assert.equal(count("tool_outputs"), 3);
      assert.equal(count("metric_events"), metricBefore);
      assert.equal(engine.maintenance.prune({ maxArchivedMessages: 2, dryRun: true }).applied, false);

      const res = engine.maintenance.prune({ maxArchivedMessages: 2, maxToolOutputs: 1, maxMetricEvents: 2 });
      assert.deepEqual(res, { archivedMessages: 3, toolOutputs: 2, metricEvents: metricBefore - 2, dryRun: false, applied: true });
      assert.equal(count("archived_messages"), 2);
      assert.equal(count("tool_outputs"), 1);
      assert.equal(count("metric_events"), 2);
      assert.deepEqual(
        engine.db.all<{ message_id: string }>("SELECT message_id FROM archived_messages ORDER BY message_id").map((r) => r.message_id),
        ["m4", "m5"],
      );
      assert.equal(engine.archive.getToolOutput("out_1"), undefined);
      assert.ok(engine.archive.getToolOutput("out_3"));
      // Old archive rows are gone from both the base tables and the FTS indexes.
      assert.equal(engine.archive.searchHistory("archivewordone", { projectId: "p1" }).length, 0);
      assert.equal(engine.archive.searchHistory("archivewordtwo", { projectId: "p1" }).length, 0);
      assert.equal(engine.archive.searchHistory("archivewordthree", { projectId: "p1" }).length, 0);
      assert.ok(engine.archive.searchHistory("archivewordfour", { projectId: "p1" }).some((h) => h.id === "m4"));
      assert.ok(engine.archive.searchHistory("archivewordfive", { projectId: "p1" }).some((h) => h.id === "m5"));
      assert.equal(engine.archive.searchHistory("obsoletetoolone", { projectId: "p1" }).length, 0);
      assert.equal(engine.archive.searchHistory("obsoletetooltwo", { projectId: "p1" }).length, 0);
      assert.ok(engine.archive.searchHistory("kepttoolthree", { projectId: "p1" }).some((h) => h.id === "out_3"));
    } finally {
      engine.close();
    }

    // Reopening with configured retention caps prunes on open (keeps newest).
    engine = new MemoryEngine({
      dataDir,
      overrides: { queue: { recoverOnOpen: false }, retention: { maxArchivedMessages: 1, maxToolOutputs: 1, maxMetricEvents: 1 } },
    });
    try {
      assert.equal(engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM archived_messages")?.c, 1);
      assert.equal(engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM tool_outputs")?.c, 1);
      assert.equal(engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM metric_events")?.c, 1);
      assert.equal(engine.db.get<{ message_id: string }>("SELECT message_id FROM archived_messages")?.message_id, "m5");
    } finally {
      engine.close();
    }
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows may keep the SQLite handle briefly.
    }
  }
});

test("opt-in retention redacts common secrets from archive and memory while default stays lossless", () => {
  const root = mkdtempSync(join(tmpdir(), "am-redaction-"));
  const rawSecret = "sk-1234567890abcdef1234567890";
  const ghSecret = "ghp_1234567890abcdefghijklmnop";
  const password = "password=supersecretvalue123";
  const apiKey = "api_key=abc123xyz789secret";
  try {
    const redacted = new MemoryEngine({ dataDir: join(root, "redacted"), overrides: { queue: { recoverOnOpen: false }, retention: { redactSecrets: true, redactionPatterns: ["ACME-[0-9]{4}", "[invalid("] } } });
    try {
      const customOut = redacted.archive.archiveToolOutput({ id: "out_custom", sessionId: "s1", projectId: "p1", tool: "shell", content: "ticket ACME-1234 and ACME-9999" });
      assert.equal(customOut.content, "ticket [REDACTED] and [REDACTED]");
      const out = redacted.archive.archiveToolOutput({
        id: "out_secret",
        sessionId: "s1",
        projectId: "p1",
        tool: "shell",
        content: `Authorization: Bearer ${rawSecret}\n${password}\ntoken ${ghSecret}`,
      });
      assert.ok(!out.content.includes(rawSecret));
      assert.ok(!rawSecret.includes("ghp_"));
      assert.ok(!out.content.includes(ghSecret));
      assert.ok(!out.content.includes("supersecretvalue123"));
      assert.match(out.content, /Bearer \[REDACTED\]/);
      assert.match(out.content, /password=\[REDACTED\]/);
      redacted.archive.archiveMessage({ messageId: "m_secret", sessionId: "s1", projectId: "p1", role: "user", text: `use ${ghSecret} and ${password}` });
      const msgs = redacted.archive.recentArchivedMessages("s1", 5);
      assert.ok(msgs.every((m) => !m.text.includes(ghSecret) && !m.text.includes("supersecretvalue123")));
      const rec = redacted.memory.insert({ projectId: "p1", category: "Known Facts", content: `The deployment uses ${apiKey} and ${rawSecret}` });
      assert.ok(!rec.record.content.includes(rawSecret) && !rec.record.content.includes("abc123xyz789secret"));
      assert.match(rec.record.content, /api_key=\[REDACTED\]/);
      assert.equal(redacted.archive.searchHistory("ghp_1234567890abcdefghijklmnop", { projectId: "p1" }).length, 0);
      assert.equal(redacted.memory.search("ghp_1234567890abcdefghijklmnop", { projectId: "p1" }, { recordMetric: false }).length, 0);
    } finally {
      redacted.close();
    }
    const lossless = new MemoryEngine({ dataDir: join(root, "lossless"), overrides: { queue: { recoverOnOpen: false } } });
    try {
      assert.equal(lossless.cfg.retention.redactSecrets, false);
      const out = lossless.archive.archiveToolOutput({ id: "out_raw", sessionId: "s1", projectId: "p1", tool: "shell", content: `Authorization: Bearer ${rawSecret}` });
      assert.ok(out.content.includes(rawSecret));
    } finally {
      lossless.close();
    }
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows may keep the SQLite handle briefly.
    }
  }
});

test("maintenance vacuum reclaims space after pruning while keeping remaining rows intact", () => {
  const dir = mkdtempSync(join(tmpdir(), "am-vacuum-"));
  const dataDir = join(dir, "data");
  try {
    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      for (let i = 0; i < 300; i++) {
        engine.archive.archiveMessage({
          messageId: `big-${i}`,
          sessionId: "s1",
          projectId: "p1",
          role: "user",
          text: `bulk record ${i} ${"lorem ipsum dolor sit amet consectetur ".repeat(50)}`,
        });
      }
      engine.maintenance.prune({ maxArchivedMessages: 5 });
      assert.equal(engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM archived_messages")?.c, 5);
      const vac = engine.maintenance.vacuum();
      assert.equal(vac.optimized, true);
      assert.ok(vac.beforeBytes > 0 && vac.afterBytes > 0);
      assert.ok(vac.afterBytes <= vac.beforeBytes, `expected vacuum not to grow file: ${vac.beforeBytes} -> ${vac.afterBytes}`);
      assert.equal(vac.reclaimedBytes, Math.max(0, vac.beforeBytes - vac.afterBytes));
      assert.equal(engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM archived_messages")?.c, 5);
      assert.equal(engine.db.get<{ integrity_check: string }>("PRAGMA integrity_check")?.integrity_check, "ok");
    } finally {
      engine.close();
    }
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows may keep the SQLite handle briefly.
    }
  }
});
