import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tuiPlugin, { formatStatusMessage } from "../src/adapters/opencode/tui.ts";
import type { TuiStatusSnapshot } from "../src/adapters/opencode/status.ts";

function makeFakeTui(dataDir: string) {
  const alerts: Array<{ title: string; message: string }> = [];
  const toasts: Array<Record<string, unknown>> = [];
  let layerFactory: (() => any) | undefined;
  const context = {
    options: { dataDir },
    keymap: {
      layer(factory: () => any) {
        layerFactory = factory;
      },
    },
    ui: {
      dialog: {
        async alert(options: { title: string; message: string }) {
          alerts.push(options);
        },
      },
      toast: {
        show(options: Record<string, unknown>) {
          toasts.push(options);
        },
      },
    },
  };
  return { context, alerts, toasts, getLayer: () => layerFactory };
}

const sampleStatus: TuiStatusSnapshot = {
  version: 1,
  updatedAt: "2026-12-31T00:00:00.000Z",
  dataDir: "C:/data",
  projectId: "proj_1",
  projectDir: "C:/proj",
  sessionId: "ses_1",
  provider: "test",
  model: "m1",
  memory: { active: 7, pinned: 2 },
  archive: { messages: 42, messageChars: 12345, toolOutputs: 5, toolChars: 6789, sessionMessages: 11 },
  requests: {
    count: 9,
    inputTokens: 100000,
    outputTokens: 2000,
    cacheReadTokens: 80000,
    uncachedInputTokens: 20000,
    cacheHitRatio: 0.8,
    costUsd: 0.0123,
  },
  events: { compaction_replaced: 2, proactive_compaction_requested: 1 },
  lastCompile: {
    budgetTokens: 8000,
    budgetReason: "default",
    estimatedTokensBefore: 12000,
    estimatedTokensAfter: 5000,
    compressedMessages: 2,
    droppedMessages: 1,
    memoryBlockTokens: 300,
    memoryBlockChars: 1200,
    overBudget: false,
  },
  compaction: { replaced: 2, proactiveRequested: 1 },
};

test("TUI /memory command is registered and shows the status snapshot", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-tui-"));
  try {
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "tui-status.json"), JSON.stringify(sampleStatus, null, 2), "utf8");
    const fake = makeFakeTui(dataDir);
    const cleanup = tuiPlugin.setup(fake.context);
    const layer = fake.getLayer()?.();
    assert.equal(layer?.mode, "global");
    const cmd = layer.commands.find((c: any) => c.id === "superagent.memory");
    assert.ok(cmd);
    assert.equal(cmd.palette, true);
    assert.equal(cmd.slash.name, "memory");
    await cmd.run();
    assert.equal(fake.alerts.length, 1);
    assert.equal(fake.alerts[0].title, "SuperAgent memory");
    assert.match(fake.alerts[0].message, /Memory: 7 active \(2 pinned\)/);
    assert.match(fake.alerts[0].message, /Archive: 42 messages/);
    assert.match(fake.alerts[0].message, /cache hit: 80\.0%/);
    assert.match(fake.alerts[0].message, /Compaction: 2 replaced, 1 proactive requests/);
    assert.match(fake.alerts[0].message, /Last compile: budget 8,000 tok/);
    if (typeof cleanup === "function") cleanup();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("TUI /memory explains when no status snapshot exists yet", async () => {
  const root = mkdtempSync(join(tmpdir(), "am-tui-empty-"));
  try {
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    const fake = makeFakeTui(dataDir);
    tuiPlugin.setup(fake.context);
    const cmd = fake.getLayer()?.().commands[0];
    await cmd.run();
    assert.equal(fake.alerts.length, 1);
    assert.match(fake.alerts[0].message, /No status snapshot yet/);
    assert.match(fake.alerts[0].message, /Start a session with the SuperAgent plugin enabled/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("formatStatusMessage handles missing pricing and over-budget compile", () => {
  const msg = formatStatusMessage({
    ...sampleStatus,
    requests: { ...sampleStatus.requests, cacheHitRatio: null, costUsd: null },
    lastCompile: { ...sampleStatus.lastCompile!, overBudget: true },
  });
  assert.match(msg, /cache hit: n\/a/);
  assert.match(msg, /Estimated cost: n\/a/);
  assert.match(msg, /OVER BUDGET/);
});
