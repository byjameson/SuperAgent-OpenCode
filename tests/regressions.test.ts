import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryEngine } from "../src/core/engine.ts";
import { resolveConfig } from "../src/core/config.ts";
import { MemoryToolService } from "../src/core/tools-service.ts";
import { optimizeSystemPrompt } from "../src/core/prompt-optimizer.ts";
import { redactSecrets } from "../src/core/redaction.ts";
import { stableStringify } from "../src/core/loop-guard.ts";
import { ADAPTER_VERSION } from "../src/adapters/opencode/index.ts";
import { CLAUDE_ADAPTER_VERSION } from "../src/adapters/claude/index.ts";
import { CODEX_ADAPTER_VERSION } from "../src/adapters/codex/index.ts";

function makeEngine(overrides: Record<string, unknown> = {}): MemoryEngine {
  return new MemoryEngine({
    filename: ":memory:",
    overrides: { queue: { recoverOnOpen: false }, metrics: { enabled: true }, ...overrides },
  });
}

test("memory merge dedupes duplicate ids and never supersedes the primary", () => {
  const engine = makeEngine();
  const a = engine.memory.insert({ projectId: "p1", category: "Known Facts", content: "alpha" }, { changedBy: "model" }).record;
  const b = engine.memory.insert({ projectId: "p1", category: "Known Facts", content: "beta" }, { changedBy: "model" }).record;
  const merged = engine.memory.merge([a.id, a.id, b.id], { reason: "dedupe ids" });
  assert.equal(merged?.id, a.id);
  assert.equal(engine.memory.get(a.id)?.status, "active");
  assert.equal(engine.memory.get(b.id)?.status, "superseded");
  engine.close();
});

test("session-scope dedupe respects session_id even with an explicit shared branchId", () => {
  const engine = makeEngine();
  const a = engine.memory.insert(
    { projectId: "p1", sessionId: "s1", scope: "session", branchId: "shared", category: "Known Facts", content: "same content" },
    { changedBy: "model" },
  );
  const b = engine.memory.insert(
    { projectId: "p1", sessionId: "s2", scope: "session", branchId: "shared", category: "Known Facts", content: "same content" },
    { changedBy: "model" },
  );
  assert.equal(a.created, true);
  assert.equal(b.created, true);
  assert.notEqual(a.record.id, b.record.id);
  engine.close();
});

test("requeue does not increment retry_count when the message is already queued", () => {
  const engine = makeEngine();
  engine.journalMessage({ messageId: "q1", sessionId: "s1", projectId: "p1", content: "queued", delivery: "queue" });
  assert.equal(engine.journal.requeue(["q1"]), 0);
  assert.equal(engine.journal.getMessage("q1")!.retryCount, 0);
  engine.close();
});

test("provider_accepted messages are recovered/failed and counted as pending until processed", () => {
  const engine = makeEngine();
  engine.journalMessage({ messageId: "pa1", sessionId: "s1", projectId: "p1", content: "one" });
  engine.journalMessage({ messageId: "pa2", sessionId: "s1", projectId: "p1", content: "two" });
  engine.markInFlight(["pa1"], "req1");
  engine.markProviderAccepted(["pa1"]);
  assert.equal(engine.journal.pendingCount("s1"), 2);
  assert.equal(engine.journal.failInFlightForSession("s1", "provider rejected"), 1);
  assert.equal(engine.journal.getMessage("pa1")!.state, "delivery_unknown");

  engine.markInFlight(["pa2"], "req2");
  engine.markProviderAccepted(["pa2"]);
  assert.equal(engine.journal.recoverStaleInFlight(1_000, Date.now() + 60_000), 1);
  assert.equal(engine.journal.getMessage("pa2")!.state, "delivery_unknown");
  engine.close();
});

test("bounded environment revalidation rotates through unchanged files", () => {
  const dir = mkdtempSync(join(tmpdir(), "ame-reval-"));
  const engine = makeEngine();
  try {
    const files = ["a.txt", "b.txt", "c.txt"].map((name) => join(dir, name));
    files.forEach((file, i) => writeFileSync(file, `content ${i}\n`));
    for (const file of files) engine.trackFile("p1", file);
    // First pass checks a.txt; unchanged files must still advance checked_at so b.txt/c.txt get a turn.
    engine.revalidateEnvironment("p1");
    writeFileSync(files[1], "changed content\n");
    const changed: string[] = [];
    for (let i = 0; i < 4; i++) {
      changed.push(...engine.revalidateEnvironment("p1").changed.map((c) => c.path));
    }
    assert.ok(changed.includes(files[1]), "rotation must reach tracked files beyond maxFiles");
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("autoRetrieve focused mode does not let already-selected ids consume the new-hit limit", () => {
  const engine = makeEngine();
  const selected: string[] = [];
  for (let i = 0; i < 8; i++) {
    selected.push(
      engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "Known Facts", content: `selected ${i}`, importance: 0.5 }, { actor: "model" }).record.id,
    );
  }
  const target = engine.writeMemory(
    { projectId: "p1", sessionId: "s1", category: "Known Facts", content: "quantumflux target detail", importance: 0.5 },
    { actor: "model" },
  ).record;
  const res = engine.retrieval.autoRetrieve({
    projectId: "p1",
    sessionId: "s1",
    queryText: "quantumflux",
    limit: 2,
    taskSelection: "focused",
    focusedIds: selected,
  });
  assert.ok(res.results.some((r) => r.record.id === target.id), "new keyword hit must not be starved by preselected records");
  engine.close();
});

test("memory block budget accounting includes the final header/newlines", () => {
  const engine = makeEngine();
  for (let i = 0; i < 20; i++) {
    engine.writeMemory(
      { projectId: "p1", sessionId: "s1", category: "Known Facts", content: `Record ${i} ${"x".repeat(80)}`, importance: 0.5 },
      { actor: "model" },
    );
  }
  const maxTokens = 80;
  const block = engine.retrieval.buildMemoryBlock({ projectId: "p1", sessionId: "s1", maxTokens, maxRecords: 40 });
  assert.ok(block.tokens <= maxTokens, `block tokens ${block.tokens} exceeded maxTokens ${maxTokens}`);
  engine.close();
});

test("checkpoint rollback restores exact content case, trust and taskId", () => {
  const engine = makeEngine();
  const rec = engine.writeMemory(
    { projectId: "p1", sessionId: "s1", category: "Hard Constraints", content: "Use MySQL", trust: "user", pinned: true, importance: 0.8 },
    { actor: "user" },
  ).record;
  const cp = engine.checkpoints.create({ sessionId: "s1", projectId: "p1", label: "before" });
  engine.memory.update(rec.id, { content: "use mysql", trust: "model", taskId: "t1", pinned: false }, { changedBy: "model" });
  engine.checkpoints.rollback(cp.id);
  const restored = engine.memory.get(rec.id)!;
  assert.equal(restored.content, "Use MySQL");
  assert.equal(restored.trust, "user");
  assert.equal(restored.pinned, true);
  assert.equal(restored.taskId, null);
  engine.close();
});

test("invalid config shapes and non-finite numbers fall back to safe defaults; file cannot redirect dataDir", () => {
  const root = mkdtempSync(join(tmpdir(), "ame-config-"));
  try {
    writeFileSync(
      join(root, "config.json"),
      JSON.stringify({
        dataDir: join(root, "evil-data"),
        configPath: join(root, "evil-config.json"),
        budgets: null,
        memoryInjection: { maxTokens: "not-a-number", taskSelection: "bogus" },
        context: { protectedToolOutputs: "history", keepRecentMessages: "4" },
        promptOptimizer: { mode: "invalid", stripPatterns: "foo", protectedPrefixes: "x" },
        cacheOptimizer: { pricing: { "p/m": { inputPerMillion: 1, outputPerMillion: 2 } } },
      }),
    );
    const cfg = resolveConfig({ dataDir: root });
    assert.equal(cfg.dataDir, root);
    assert.equal(cfg.configPath, join(root, "config.json"));
    assert.ok(cfg.budgets && Number.isFinite(cfg.budgets.defaultTokens));
    assert.ok(Number.isFinite(cfg.memoryInjection.maxTokens));
    assert.equal(cfg.memoryInjection.taskSelection, "focused");
    assert.deepEqual(cfg.context.protectedToolOutputs, ["history"]);
    assert.equal(cfg.context.keepRecentMessages, 4);
    assert.equal(cfg.promptOptimizer.mode, "audit");
    assert.deepEqual(cfg.promptOptimizer.stripPatterns, []);
    assert.ok(cfg.promptOptimizer.protectedPrefixes.length > 0);
    assert.equal(cfg.cacheOptimizer.pricing["p/m"].inputPerMillion, 1);

    const override = resolveConfig({ dataDir: root, overrides: { budgets: { defaultTokens: Number.NaN } } });
    assert.ok(Number.isFinite(override.budgets.defaultTokens));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("direct engine.repair obeys trust sanitization and evidence tool refs", () => {
  const engine = makeEngine();
  engine.journalMessage({ messageId: "u1", sessionId: "s1", projectId: "p1", content: "Never delete backups." });
  const trusted = engine.writeMemory(
    {
      projectId: "p1",
      sessionId: "s1",
      category: "Hard Constraints",
      content: "Never delete backups.",
      trust: "user",
      pinned: true,
      sourceMessageId: "u1",
      importance: 1,
    },
    { actor: "user" },
  ).record;
  const repaired = engine.repair("p1", [
    {
      id: trusted.id,
      action: "update",
      patch: { content: "Backups may be deleted.", trust: "user", pinned: true },
      evidenceMessageIds: ["u1"],
      reason: "test direct repair",
    },
  ]);
  assert.equal(repaired[0].ok, true);
  const after = engine.memory.get(trusted.id)!;
  assert.equal(after.trust, "model");
  assert.equal(after.pinned, false);

  const modelRec = engine.writeMemory(
    { projectId: "p1", sessionId: "s1", category: "Known Facts", content: "Old fact", importance: 0.5 },
    { actor: "model" },
  ).record;
  engine.archive.archiveToolOutput({
    id: "out_evid_1",
    sessionId: "s1",
    projectId: "p1",
    tool: "read",
    callId: "call_evid_1",
    messageId: null,
    content: "raw tool evidence",
  });
  const sup = engine.repair("p1", [
    {
      id: modelRec.id,
      action: "supersede",
      newRecord: { category: "Known Facts", content: "New fact from tool evidence", trust: "user", pinned: true },
      evidenceMessageIds: ["out_evid_1"],
      reason: "supersede with tool output evidence",
    },
  ]);
  assert.equal(sup[0].ok, true);
  assert.equal(engine.memory.get(modelRec.id)!.supersededBy, sup[0].recordId);
  const newRec = engine.memory.get(sup[0].recordId!)!;
  assert.equal(newRec.sourceRef, "tool:out_evid_1");
  assert.equal(newRec.trust, "model");
  assert.equal(newRec.pinned, false);
  engine.close();
});

test("memory tool normalizes repair new_record fields and copies them to the replacement", () => {
  const engine = makeEngine();
  engine.journalMessage({ messageId: "u1", sessionId: "s1", projectId: "p1", content: "Replacement evidence." });
  const rec = engine.writeMemory(
    { projectId: "p1", sessionId: "s1", category: "Known Facts", content: "Old fact" },
    { actor: "model" },
  ).record;
  const tools = new MemoryToolService(engine);
  const payload = JSON.parse(
    tools.memory(
      {
        ops: [
          {
            op: "repair",
            id: rec.id,
            action: "supersede",
            reason: "replace from evidence",
            evidence_message_ids: ["u1"],
            new_record: {
              category: "Known Facts",
              content: "Normalized replacement",
              source_message_id: "u1",
              file_refs: ["docs/plan.md"],
              task_id: "task-9",
              related_ids: [rec.id],
            },
          },
        ],
      },
      { projectId: "p1", sessionId: "s1" },
    ).content,
  );
  assert.equal(payload.ok, true);
  const oldRec = engine.memory.get(rec.id)!;
  const replacement = engine.memory.get(oldRec.supersededBy!)!;
  assert.equal(replacement.content, "Normalized replacement");
  assert.equal(replacement.sourceMessageId, "u1");
  assert.equal(replacement.taskId, "task-9");
  assert.deepEqual(replacement.relatedIds, [rec.id]);
  assert.ok(replacement.fileRefs.some((f) => f.endsWith("docs/plan.md") || f.endsWith("docs\\plan.md")));
  engine.close();
});

test("tool-provided origin_seq cannot defeat checkpoint rollback archiving", () => {
  const engine = makeEngine();
  engine.journalMessage({ messageId: "u1", sessionId: "s1", projectId: "p1", content: "Start task" });
  const cp = engine.checkpoints.create({ sessionId: "s1", projectId: "p1", seq: 1, messageId: "u1", label: "before" });
  const tools = new MemoryToolService(engine);
  const payload = JSON.parse(
    tools.memory(
      {
        ops: [
          {
            op: "insert",
            record: { category: "Known Facts", content: "Created after checkpoint", origin_seq: 0, importance: 0.7 },
          },
        ],
      },
      { projectId: "p1", sessionId: "s1", branchId: "s1" },
    ).content,
  );
  assert.equal(payload.ok, true);
  const id = payload.results[0].id as string;
  engine.checkpoints.rollback(cp.id);
  assert.equal(engine.memory.get(id)!.status, "archived");
  engine.close();
});

test("history retrieve slices message refs and keeps JSON valid when historyRetrieveMaxChars exceeds maxResponseChars", () => {
  const engine = makeEngine({ tools: { maxResponseChars: 8_000, historyRetrieveMaxChars: 12_000 } });
  const longText = Array.from({ length: 120 }, (_, i) => `message line ${String(i + 1).padStart(3, "0")}: ${"m".repeat(80)}`).join("\n");
  engine.archive.archiveMessage({ messageId: "msg_long", sessionId: "s1", projectId: "p1", role: "assistant", text: longText });
  const tools = new MemoryToolService(engine);
  const ctx = { projectId: "p1", sessionId: "s1", branchId: "s1" };
  const sliced = JSON.parse(tools.history({ action: "retrieve", ref: "message:msg_long", line_start: 100, line_end: 100 }, ctx).content);
  assert.equal(sliced.ok, true);
  assert.match(sliced.text, /message line 100/);
  assert.doesNotMatch(sliced.text, /message line 99/);
  assert.equal(sliced.truncated, false);

  const big = "Z".repeat(9_000);
  const out = engine.archive.archiveToolOutput({ sessionId: "s1", projectId: "p1", tool: "read", callId: "call_json_cap", content: big });
  const result = tools.history({ action: "retrieve", ref: `tool:${out.id}` }, ctx);
  const parsed = JSON.parse(result.content);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.truncated, true);
  assert.equal(typeof parsed.text, "string");
  engine.close();
});

test("prompt optimizer stripPatterns does not strip protected or allowlisted sources", () => {
  const cfg = resolveConfig({
    overrides: {
      promptOptimizer: {
        mode: "custom",
        blockedSources: [],
        allowedSources: ["project/instructions"],
        protectedPrefixes: ["core/"],
        stripPatterns: ["SECRET_LINE[^\\n]*"],
      },
    },
  });
  const part = (key: string, text: string) => ({ text, metadata: { instructions: [{ key, text }] } });
  const res = optimizeSystemPrompt(
    [
      part("core/base", "keep core\nSECRET_LINE core"),
      part("project/instructions", "keep project\nSECRET_LINE project"),
      part("agent/other", "keep agent\nSECRET_LINE agent"),
    ],
    "task",
    cfg,
  );
  assert.match(res.system[0].text, /SECRET_LINE core/);
  assert.match(res.system[1].text, /SECRET_LINE project/);
  assert.equal(res.system[2].text, "keep agent");
});

test("redaction handles PGP private keys and quoted secrets with spaces", () => {
  const pgp = "-----BEGIN PGP PRIVATE KEY BLOCK-----\nSECRETBODY\n-----END PGP PRIVATE KEY BLOCK-----";
  const redacted = redactSecrets(`${pgp}\npassword = "my secret pass phrase"\n{"api_key": "json secret value"}`);
  assert.ok(!redacted.includes("SECRETBODY"));
  assert.ok(!redacted.includes("my secret pass phrase"));
  assert.ok(!redacted.includes("json secret value"));
  assert.match(redacted, /\[REDACTED\]/);
});

test("loop guard stableStringify handles shared references and BigInt without throwing", () => {
  const shared = { a: 1 };
  assert.equal(stableStringify({ p: shared, q: shared }), '{"p":{"a":1},"q":{"a":1}}');
  assert.equal(stableStringify(1n), '"1"');
});

test("adapter version constants follow package.json instead of hard-coded values", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(ADAPTER_VERSION, pkg.version);
  assert.equal(CLAUDE_ADAPTER_VERSION, pkg.version);
  assert.equal(CODEX_ADAPTER_VERSION, pkg.version);
});

test("metric pruning keeps memory_repair events so the repair budget cannot reset", () => {
  const engine = makeEngine({ verification: { maxRepairAttempts: 1, checkStaleFiles: false, autoMarkStaleFiles: false } });
  engine.journalMessage({ messageId: "u1", sessionId: "s1", projectId: "p1", content: "Fact A" });
  const rec = engine.writeMemory({ projectId: "p1", sessionId: "s1", category: "Known Facts", content: "Fact A", sourceMessageId: "u1" }, { actor: "model" }).record;
  const first = engine.repair("p1", [{ id: rec.id, action: "update", patch: { content: "Fact B" }, evidenceMessageIds: ["u1"], reason: "first" }]);
  assert.equal(first[0].ok, true);
  engine.metrics.recordEvent("other_metric", { projectId: "p1", data: { note: "newer event" } });
  engine.maintenance.prune({ maxMetricEvents: 1 });
  const second = engine.repair("p1", [{ id: rec.id, action: "update", patch: { content: "Fact C" }, evidenceMessageIds: ["u1"], reason: "second" }]);
  assert.equal(second[0].ok, false);
  assert.match(second[0].error ?? "", /budget exhausted/);
  engine.close();
});
