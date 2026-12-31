#!/usr/bin/env node
/**
 * Deterministic OFFLINE A/B benchmark for task-focused memory injection.
 *
 * Simulates one project with 8 sequential tasks (each with linked decisions,
 * blockers and file references) plus unrelated tasks/facts. Every turn marks
 * one task "In Progress" and sends the real MemoryEngine memory-block builder
 * twice: taskSelection="all" (previous full-list behaviour) vs
 * taskSelection="focused" (current task + one-hop linked records + Goals +
 * trusted guardrails + deterministic keyword/file hits).
 *
 * Checks:
 *  - focused includes the current task, linked records, pinned constraint and Goal
 *  - focused excludes unrelated tasks / unrelated facts
 *  - focused sends fewer records and tokens per request
 *
 * Token counts use the engine estimator (chars/4); no network, no keys, no LLM.
 *
 * Usage:
 *   node --disable-warning=ExperimentalWarning benchmark/task-focus-ab.ts
 *   node --disable-warning=ExperimentalWarning benchmark/task-focus-ab.ts --no-write
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryEngine, estimateTokens } from "../src/core/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const writeFiles = !process.argv.includes("--no-write");

const PROJECT_ID = "bench-task-focus";
const SESSION_ID = "bench-session";
const WRAPPER_HINT =
  "\nUse memory_search for anything not shown above; the memory block changes only when memory changes.\n</adaptive-memory>";
const WRAPPER_OVERHEAD = "<adaptive-memory>\n".length + WRAPPER_HINT.length;

interface TurnTask {
  taskId: string;
  title: string;
  file: string;
  decision: string;
  blocker: string;
}

const TURN_TASKS: TurnTask[] = [
  {
    taskId: "task-retry",
    title: "Add retry helper to src/http/retry.ts and wire it into the API client",
    file: "src/http/retry.ts",
    decision: "Retries use exponential backoff capped at three attempts",
    blocker: "API client tests need a deterministic clock",
  },
  {
    taskId: "task-auth",
    title: "Investigate early login session expiry in src/auth/token.ts",
    file: "src/auth/token.ts",
    decision: "Session TTL is fifteen minutes and refresh rotates tokens",
    blocker: "Auth tests depend on frozen time fixtures",
  },
  {
    taskId: "task-billing",
    title: "Fix flaky billing webhook integration test",
    file: "src/billing/webhook.ts",
    decision: "Webhook handlers must be idempotent by event id",
    blocker: "Local billing fixture server drops duplicate events",
  },
  {
    taskId: "task-payments",
    title: "Refactor payment provider adapter to share retry logic",
    file: "src/payments/adapter.ts",
    decision: "Payment adapter consumes the shared retry helper",
    blocker: "Sandbox provider credentials are required for live tests",
  },
  {
    taskId: "task-prefs",
    title: "Update user preferences endpoint to accept locale",
    file: "src/users/preferences.ts",
    decision: "Locale is stored as a BCP-47 tag and defaults to en-US",
    blocker: "Endpoint schema validation needs a migration note",
  },
  {
    taskId: "task-audit",
    title: "Add migration for the audit log table",
    file: "src/db/migrations/audit.sql",
    decision: "Audit rows are append-only and indexed by actor and timestamp",
    blocker: "Migration tests need the test database template reset",
  },
  {
    taskId: "task-cycle",
    title: "Fix import cycle between src/users and src/notifications",
    file: "src/users/index.ts",
    decision: "Notifications receive user events instead of importing the users module",
    blocker: "Typecheck must stay green while the cycle is removed",
  },
  {
    taskId: "task-leak",
    title: "Investigate worker pool memory leak in src/worker/pool.ts",
    file: "src/worker/pool.ts",
    decision: "Worker timers are unref'd and cleared when jobs finish",
    blocker: "Stress test needs a bounded worker count",
  },
];

const UNRELATED_FACTS = [
  "Deployment pipelines run on Kubernetes clusters in three regions",
  "The design system uses CSS custom properties for theming",
  "Analytics events are batched every sixty seconds",
  "Feature flags are stored in a separate Redis namespace",
  "The marketing site is generated with a static site generator",
  "Container images are signed with cosign before release",
  "Localization files are synced through the translation service",
  "The mobile client uses a separate release train",
  "Status page incidents are published from the on-call runbook",
  "Backup retention for analytics snapshots is ninety days",
  "CDN purge requests are throttled to ten per minute",
  "Support tooling lives in a separate internal repository",
];

function makeEngine(): MemoryEngine {
  return new MemoryEngine({
    filename: ":memory:",
    dataDir: join(tmpdir(), "ame-task-focus-no-config"),
    overrides: {
      queue: { recoverOnOpen: false },
      environment: { verifyOnIdle: false },
      metrics: { enabled: false },
      memoryInjection: {
        enabled: true,
        maxTokens: 1_500,
        maxRecords: 40,
        minImportance: 0.2,
        includeCategories: [],
        autoRetrieveLimit: 8,
        taskSelection: "focused",
      },
    },
  });
}

function run(): void {
  const engine = makeEngine();
  try {
    const goal = engine.writeMemory(
      { projectId: PROJECT_ID, sessionId: SESSION_ID, category: "Goals", content: "Ship adaptive memory engine v1", importance: 0.9 },
      { actor: "model" },
    ).record;
    engine.writeMemory(
      {
        projectId: PROJECT_ID,
        sessionId: SESSION_ID,
        category: "Hard Constraints",
        content: "Never edit generated client files by hand; run codegen instead.",
        trust: "user",
        pinned: true,
        importance: 1,
      },
      { actor: "user" },
    );
    engine.writeMemory(
      {
        projectId: PROJECT_ID,
        sessionId: SESSION_ID,
        category: "User Instructions",
        content: "Keep answers concise and report blockers explicitly.",
        trust: "user",
        importance: 0.3,
      },
      { actor: "user" },
    );

    const taskRecords: Array<{ task: TurnTask; taskRecordId: string; decisionId: string; blockerId: string }> = [];
    TURN_TASKS.forEach((task, i) => {
      const taskRec = engine.writeMemory(
        {
          projectId: PROJECT_ID,
          sessionId: SESSION_ID,
          category: "TODO",
          content: task.title,
          taskId: task.taskId,
          fileRefs: [task.file],
          importance: 0.55 + i * 0.004,
        },
        { actor: "model" },
      ).record;
      const decision = engine.writeMemory(
        {
          projectId: PROJECT_ID,
          sessionId: SESSION_ID,
          category: "Technical Decisions",
          content: task.decision,
          relatedIds: [taskRec.id],
          taskId: task.taskId,
          importance: 0.35 + i * 0.002,
        },
        { actor: "model" },
      ).record;
      const blocker = engine.writeMemory(
        {
          projectId: PROJECT_ID,
          sessionId: SESSION_ID,
          category: "Blockers",
          content: task.blocker,
          taskId: task.taskId,
          importance: 0.3 + i * 0.002,
        },
        { actor: "model" },
      ).record;
      taskRecords.push({ task, taskRecordId: taskRec.id, decisionId: decision.id, blockerId: blocker.id });
    });

    // Additional unrelated open tasks to simulate a long backlog.
    for (let i = 0; i < 16; i++) {
      engine.writeMemory(
        {
          projectId: PROJECT_ID,
          sessionId: SESSION_ID,
          category: "TODO",
          content: `Backlog item ${i}: polish module ${i} and update its docs`,
          taskId: `backlog-${i}`,
          importance: 0.4 + (i % 7) * 0.01,
        },
        { actor: "model" },
      );
      engine.writeMemory(
        {
          projectId: PROJECT_ID,
          sessionId: SESSION_ID,
          category: "Subgoals",
          content: `Subgoal ${i} for backlog initiative ${i}`,
          taskId: `backlog-${i}`,
          importance: 0.3 + (i % 5) * 0.01,
        },
        { actor: "model" },
      );
    }
    UNRELATED_FACTS.forEach((fact, i) => {
      engine.writeMemory(
        { projectId: PROJECT_ID, sessionId: SESSION_ID, category: "Known Facts", content: fact, importance: 0.9 - i * 0.05 },
        { actor: "model" },
      );
    });

    interface TurnRow {
      turn: number;
      taskId: string;
      allRecords: number;
      allTokens: number;
      focusedRecords: number;
      focusedTokens: number;
      savedTokens: number;
      savedPct: number;
      checks: { currentTask: boolean; linkedDecision: boolean; linkedBlocker: boolean; goal: boolean; pinned: boolean; noUnrelatedTask: boolean; noUnrelatedFact: boolean };
    }
    const rows: TurnRow[] = [];

    TURN_TASKS.forEach((task, index) => {
      // Previous task is done; current task is marked In Progress.
      if (index > 0) engine.memory.update(taskRecords[index - 1].taskRecordId, { category: "Completed Tasks" }, { reason: "turn advanced" });
      engine.memory.update(taskRecords[index].taskRecordId, { category: "In Progress" }, { reason: "current task" });
      const current = taskRecords[index];
      const queryText = `Continue: ${task.title}`;
      const files = [task.file];
      const opts = {
        projectId: PROJECT_ID,
        sessionId: SESSION_ID,
        maxTokens: 1_500,
        maxRecords: 40,
        minImportance: 0.2,
        includeCategories: [] as string[],
        autoRetrieveLimit: 8,
        queryText,
        files,
      };

      const all = engine.retrieval.buildMemoryBlock({ ...opts, taskSelection: "all" });
      const focused = engine.retrieval.buildMemoryBlock({ ...opts, taskSelection: "focused" });
      // Wrapped token cost is what the adapter actually appends to the request.
      const wrap = (blockText: string) => (blockText ? estimateTokens(`<adaptive-memory>\n${blockText}${WRAPPER_HINT}`) : 0);
      const allTokens = wrap(all.text);
      const focusedTokens = wrap(focused.text);
      const checks = {
        currentTask: focused.text.includes(task.title),
        linkedDecision: focused.text.includes(task.decision),
        linkedBlocker: focused.text.includes(task.blocker),
        goal: focused.text.includes(goal.content),
        pinned: focused.text.includes("Never edit generated client files by hand"),
        noUnrelatedTask: !/Backlog item \d+/.test(focused.text) && !focused.text.includes(TURN_TASKS[(index + 1) % TURN_TASKS.length].title),
        noUnrelatedFact: !focused.text.includes("Kubernetes clusters"),
      };
      rows.push({
        turn: index + 1,
        taskId: task.taskId,
        allRecords: all.recordIds.length,
        allTokens,
        focusedRecords: focused.recordIds.length,
        focusedTokens,
        savedTokens: allTokens - focusedTokens,
        savedPct: allTokens > 0 ? Number((((allTokens - focusedTokens) / allTokens) * 100).toFixed(1)) : 0,
        checks,
      });
    });

    const sum = (pick: (r: TurnRow) => number) => rows.reduce((a, r) => a + pick(r), 0);
    const totalAllTokens = sum((r) => r.allTokens);
    const totalFocusedTokens = sum((r) => r.focusedTokens);
    const totalAllRecords = sum((r) => r.allRecords);
    const totalFocusedRecords = sum((r) => r.focusedRecords);
    const allChecksPassed = rows.every((r) => Object.values(r.checks).every(Boolean));
    const result = {
      generatedAt: new Date().toISOString(),
      estimator: "chars/4 (src/core/token.ts)",
      turns: rows.length,
      activeMemoryRecords: engine.memory.countActive({ projectId: PROJECT_ID, statuses: ["active"] }),
      totals: {
        allTokens: totalAllTokens,
        focusedTokens: totalFocusedTokens,
        savedTokens: totalAllTokens - totalFocusedTokens,
        savedPct: totalAllTokens > 0 ? Number((((totalAllTokens - totalFocusedTokens) / totalAllTokens) * 100).toFixed(1)) : 0,
        allRecords: totalAllRecords,
        focusedRecords: totalFocusedRecords,
        avgAllTokens: Number((totalAllTokens / rows.length).toFixed(1)),
        avgFocusedTokens: Number((totalFocusedTokens / rows.length).toFixed(1)),
        maxAllTokens: Math.max(...rows.map((r) => r.allTokens)),
        maxFocusedTokens: Math.max(...rows.map((r) => r.focusedTokens)),
      },
      checksPassed: allChecksPassed,
      rows,
    };

    if (writeFiles) {
      mkdirSync(join(repoRoot, "benchmark"), { recursive: true });
      writeFileSync(join(repoRoot, "benchmark", "results-task-focus.json"), JSON.stringify(result, null, 2), "utf8");
      const md: string[] = [];
      md.push("# Offline benchmark: task-focused memory injection");
      md.push("");
      md.push(`> Generated by \`benchmark/task-focus-ab.ts\` on ${result.generatedAt} — deterministic, offline, no API calls.`);
      md.push("");
      md.push("## Method");
      md.push("");
      md.push(
        "One simulated project holds 8 sequential tasks (each with a linked decision and blocker), 16 unrelated backlog tasks (each with a subgoal), 12 unrelated high-importance facts, one Goal, one pinned user constraint and one trusted user instruction. " +
          "On each of 8 turns the previous task is marked `Completed Tasks` and the current task `In Progress`; the real `RetrievalEngine.buildMemoryBlock` is called with the turn's task text and file path for both `memoryInjection.taskSelection` values. " +
          "Token counts use the engine estimator (`chars/4`) and include the adapter's `<adaptive-memory>` wrapper text.",
      );
      md.push("");
      md.push("## Result");
      md.push("");
      md.push("| Metric | all | focused | change |");
      md.push("|---|---:|---:|---:|");
      md.push(`| Total memory-block tokens (8 turns) | ${totalAllTokens.toLocaleString("en-US")} | ${totalFocusedTokens.toLocaleString("en-US")} | **−${result.totals.savedPct}%** |`);
      md.push(`| Average tokens per request | ${result.totals.avgAllTokens} | ${result.totals.avgFocusedTokens} | **−${result.totals.savedPct}%** |`);
      md.push(`| Peak tokens | ${result.totals.maxAllTokens} | ${result.totals.maxFocusedTokens} | |`);
      md.push(`| Total records injected (sum over 8 turns) | ${totalAllRecords} | ${totalFocusedRecords} | |`);
      md.push(`| Active memory records in database | ${result.activeMemoryRecords} | ${result.activeMemoryRecords} | |`);
      md.push(`| Relevance checks (current task, linked decision/blocker, Goal, pinned constraint, no unrelated tasks/facts) | | | **${allChecksPassed ? "all pass" : "FAILED"}** |`);
      md.push("");
      md.push("## Per turn");
      md.push("");
      md.push("| Turn | Task | all records | all tokens | focused records | focused tokens | saved | checks |");
      md.push("|---:|---|---:|---:|---:|---:|---:|---|");
      for (const r of rows) {
        const ok = Object.values(r.checks).every(Boolean) ? "pass" : "FAIL";
        md.push(`| ${r.turn} | ${r.taskId} | ${r.allRecords} | ${r.allTokens} | ${r.focusedRecords} | ${r.focusedTokens} | ${r.savedPct}% | ${ok} |`);
      }
      md.push("");
      md.push("## Interpretation and limits");
      md.push("");
      md.push(
        "- Focused selection keeps the block size roughly constant as the backlog grows, while `all` mode grows with the number of open tasks/records until it hits `maxTokens`/`maxRecords`.",
      );
      md.push(
        "- The comparison uses the engine's deterministic token estimator and a scripted task list; it does not measure model answer quality or extra `memory_search`/`history` calls. " +
          "Focused mode relies on the model keeping one task `In Progress`, grouping related notes under the same `task_id`, and linking dependencies/decisions via `related_ids`/`file_refs`; unlinked records are found only by deterministic keyword/file retrieval or explicit `memory_search`.",
      );
      md.push(
        "- Real-harness/real-API token numbers in the other benchmark docs: Runs 1–2 used `taskSelection: \"all\"`, Run 3 the `focused` default (no task list, bounded fallback), and the seeded `backlog-grooming` run (Run 6 in `docs/BENCHMARK_REAL_API.md`) compared `focused` vs `all` directly on the real API: focused 40,829 prompt / 544 completion / 6 main requests vs all 45,519 / 1,202 / 6 main (all +11.5% prompt, +12.9% total; 3/3 checks both).",
      );
      md.push("");
      writeFileSync(join(repoRoot, "docs", "BENCHMARK_TASK_FOCUS.md"), md.join("\n"), "utf8");
      process.stdout.write("Wrote benchmark/results-task-focus.json and docs/BENCHMARK_TASK_FOCUS.md\n");
    }

    console.log(
      `turns=${rows.length} allTokens=${totalAllTokens} focusedTokens=${totalFocusedTokens} saved=${result.totals.savedPct}% checksPassed=${allChecksPassed}`,
    );
    if (!allChecksPassed) {
      console.error(JSON.stringify(rows.filter((r) => !Object.values(r.checks).every(Boolean)), null, 2));
      process.exitCode = 1;
    }
  } finally {
    engine.close();
  }
}

run();
