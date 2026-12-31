# Adapter contract

The core (`src/core`) is harness-agnostic and has zero harness imports. A harness adapter is a thin bridge that maps host events onto the `MemoryEngine` facade. This document is the checklist and test template for adding another adapter (Claude Code, Cursor, etc.) without putting harness code in the core.

## Required invariants

Every adapter must preserve these properties; the reference implementation is `src/adapters/opencode/index.ts` and its tests in `tests/adapter-opencode.test.ts`.

1. **No core network/LLM calls.** The adapter never asks the host or a provider to summarize, embed or score memory. Semantic judgement stays in the main agent through the tools.
2. **Idempotent prompt journal.** On the host's user-prompt event, call `engine.journalMessage({ messageId, sessionId, projectId, role: "user", content, attachments, delivery })`; duplicate deliveries for the same message id must be no-ops. Create a checkpoint per accepted prompt (`engine.checkpoints.create(...)`). Never journal synthetic compaction/checkpoint messages.
3. **Lossless archive.** Archive raw messages and tool outputs under deterministic ids where possible (`toolOutputArchiveId(sessionId, callId)`); keep originals retrievable through `engine.archive` and `history`. Archive before compiling so compression notes can reference stable ids. Respect `retention.archiveMessages` / `maxToolOutputBytes`.
4. **Context compilation, not ad-hoc truncation.** Build `ContextMessageLike[]` with roles, token estimates, protocol groups, tool-result flags and archive ids; call `engine.compileContext({ sessionId, projectId, branchId?, system, messages, pending, modelLimitTokens, taskText, files, errorText })`. Apply only what the returned plan asks: drop whole protocol groups, replace tool-result payloads with archive notes while keeping `type/id/name/providerExecuted`, inject pending messages, and deliver the memory block as a **trailing user-role message** (never mutate the system prompt or real user messages, so prefix caches stay warm). The core guarantees user messages and unarchived content are never dropped.
5. **Trust boundary.** Tool/model writes go through `ToolCallContext { projectId, sessionId?, agent?, projectDir }` / `engine.writeMemory(..., { actor: "model", projectDir })` so trust sanitization and id visibility checks apply. Never expose `memory` operations across projects/sessions by trusting model-supplied ids.
6. **Usage accounting.** Normalize host token reports to the engine convention: `usage.input` is total prompt tokens; `cacheRead`/`cacheWrite` are subsets; compute deltas from cumulative host counters and seed baselines from persisted events after restart so usage is never double counted. Completion includes reasoning where the host reports it.
7. **Compaction.** On the host's compaction hook, archive the input messages and (unless `compaction.replaceNative=false`) set the host result to the engine's deterministic reconstruction (`buildCompactionSummary`); make **no summary LLM call**. If reconstruction fails, obey `compaction.fallbackEnabled` (native fallback) or supply the minimal safe summary. See `benchmark/e2e-compaction-mock.mjs`.
8. **Revert/fork/idle.** Map host revert to `engine.checkpoints.rollback` for the exact checkpoint (never guess an unrelated checkpoint); map fork to `engine.checkpoints.forkSession`; run throttled `engine.verify(projectId)` on idle and mark journal states from execution events (`processed`, `delivery_unknown`, `cancelled`).
9. **Fail-open isolation.** Wrap every hook in `try/catch`; an engine error must never break the host session. Record `adapter_error` metrics for diagnostics. Cleanup must stop subscriptions, wait a short adaptive drain for late async usage events (configurable/ bounded), then close the engine.
10. **Lazy tool exposure (recommended).** Expose only `memory` on a fresh project/session and register `memory_search`/`history` dynamically after a stored-context prompt hook, a successful `memory` write, or an over-budget/compressed/dropped compiled request. Verify with a first-turn E2E like `benchmark/e2e-long-first-turn-mock.mjs`.
11. **Security/privacy.** Never log API keys or message bodies by default; never touch user-global host config. Store data only under the configured `dataDir`; report plaintext storage/retention limitations in docs.

## Minimum test matrix for a new adapter

| Layer | What to assert | Reference |
|---|---|---|
| Fake-host contract | journal idempotence/checkpoint, tool write scope + trust downgrade, context plan application + trailing memory block, usage deltas across restart, compaction replacement + fallback, revert/fork, idle verify, lazy tool registration, cleanup late-usage drain | `tests/adapter-opencode.test.ts` `makeFakeHost` |
| Real-host mock E2E | two-turn tool session (memory write/read + archive compression + accounting), single first-turn archive note + `history`, auto-compaction with zero summary request | `benchmark/e2e-opencode-mock.mjs`, `benchmark/e2e-long-first-turn-mock.mjs`, `benchmark/e2e-compaction-mock.mjs` |
| Core regression | FTS ranking, focused selection/link expansion, caps/config, retention/maintenance/redaction, schema migration | `npm test` (80 tests) |

Current adapters (all separate packages, shared core):
- `src/adapters/opencode/` — full OpenCode v2.5.1 plugin (hooks, tools, context compiler, compaction, revert/fork, late-attach).
- `src/adapters/codex/` — Codex manifest generator + stdio MCP tool server + lifecycle hook CLI (`UserPromptSubmit`, `PostToolUse`, `Stop`, `SessionStart`, `SessionEnd`); tests in `tests/adapter-codex.test.ts`.
- `src/adapters/deepseek-harness/` — DSH Cordis plugin (tools, `systemPrompt.context`, `session/event` listeners) + package generator; tests in `tests/adapter-deepseek-harness.test.ts`.

## Mock-host template

Copy the shape of `tests/adapter-opencode.test.ts`'s `makeFakeHost` for your harness: expose hook registration maps, an in-memory tool registry (`list/get/add/update/remove`), a prompt/context/tool-hook caller, and event push helpers. Drive the adapter through a realistic sequence (prompt → model memory tool write + read → context compile → follow-up prompt → usage events → compaction → revert/fork → idle) and assert on the **host-visible payloads** (what would be sent to the model) as well as the engine DB.

Keep the same split as the reference adapter:
- `src/adapters/<harness>/index.ts` — hook registration and event mapping only; no SQL, no token/budget math.
- `src/adapters/<harness>/messages.ts` — pure payload parsing/normalization helpers (message analysis, plan application, usage normalization, summary builder) so they can be unit-tested without the host.
- Optional `benchmark/e2e-<harness>-*.mjs` scripts that run the real host CLI against `benchmark/mock-provider.mjs` in an isolated temp/HOME sandbox and assert on recorded provider requests and engine metrics.

If the harness lacks a plugin API for a hook (for example no compaction hook), document that gap in `docs/KNOWN_LIMITATIONS.md` instead of faking it in the core.
