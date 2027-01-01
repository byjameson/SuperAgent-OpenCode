# Live DeepSeek Harness E2E with a real model (2027-01-01)

A real end-to-end test of the standalone **SuperAgent-DSH** plugin on **DeepSeek Harness 0.4.0-rc.2** (headless profile) using the OpenCode account's OpenDesign Go model key.

## Environment

- DSH `0.4.0-rc.2` CLI (npx cache `423e742b3c684b76`), isolated `DSH_HOME`, `headless` profile.
- SuperAgent-DSH `0.1.9` placed in the isolated profile `node_modules/superagent-dsh` and added to `dsh.profile.bundles`.
- Model provider: `llm-pi-ai` custom route `opendesign`:
  - `api: openai-completions`
  - `baseURL: https://amr-link.open-design.ai/v1`
  - `apiKeyEnv: OPENDESIGN_API_KEY` (key exported from `opencode auth export` into the child process env only; never written to config or logs)
  - model `deepseek-v4.1-flash-1214`
- `agent-default-model`: `provider: opendesign`, `model: deepseek-v4.1-flash-1214`.
- The user's real `~/.dsh` profile was not modified.

## Plugin install path check

Installed `pnpm` 12.31.0 globally (the previous blocker for `dsh plugin add`). In a fresh isolated `DSH_HOME`:

```sh
node <dsh-0.4>/lib/bin.js plugin --profile web add superagent-dsh@0.1.9
```

Result: exit 0; `package.json` gained `"superagent-dsh": "0.1.9"` and `dsh.profile.bundles` gained `superagent-dsh`; package files (`bin/`, `dist/`, `cordis.patch.yml`, `icon.png`, `index.mjs`) installed correctly.

## Turn 1 — store a project fact

Prompt:

> Use the memory tool to store this project-scoped fact: the staging deploy window is 03:45 UTC and the rollback code is KESTREL-77. Reply with only: SAVED

Observed:

- Model called tool `memory` with `{ op: "insert", record: { category: "Fact", content: "The staging deploy window is 03:45 UTC and the rollback code is KESTREL-77.", scope: "project" } }`.
- Tool result: `{"ok":true,"results":[{"ok":true,"op":"insert",...,"created":true,...}]}`.
- Final answer: `SAVED`; turn ended `completed`.
- `$DSH_HOME/superagent/memory.db`: 1 active project memory, **0 adapter errors**.

## Turn 2 — fresh session recall without tools

Prompt:

> Without calling any tools, what is the staging deploy window and rollback code from project memory? Reply with only the two values.

Observed:

- New headless session; the model's reasoning notes: "The adaptive memory says: The staging deploy window is 03:45 UTC and the rollback code is KESTREL-77." (injected via `systemPrompt.context`).
- Final answer: `03:45 UTC, KESTREL-77`; turn ended `completed`.
- `memory.db`: 2 journaled prompts total, both `processed`; **0 adapter errors**.

This confirms the real DSH plugin path on DSH 0.4.0-rc.2 with a live model: tool registration, prompt journaling, `systemPrompt.context` memory injection, and fresh-session recall all work.

## Additional DSH parity feature tested live (2027-01-01)

- **`tools/post-execute` large tool-output compression:** asked DSH headless to run a script printing 22,000 characters. The tool_result delivered to the model became:
  `[SuperAgent archive note] Tool output (22001 chars) was archived losslessly. Retrieve the full text with the history tool: action:"retrieve", ref:"tool:out_f8197acdad3eecb9ce24"...`
  and the model replied `DONE`. `memory.db` stores the full 22,001-byte original in `tool_outputs`; **0 adapter errors**. Native DSH compaction remains unchanged (no compaction replacement); the plugin adds in-flight tool-output compression plus the existing memory context/tools.

## Rejected-request recovery A/B (2027-01-01)

A separate DSH rejection test (`docs/BENCHMARK_DSH_REJECTION_RECOVERY.md`, `benchmark/dsh-rejection-recovery.mjs`) used a simulated 42,000-char provider cap with three ~26 KB log reads and a post-delete recovery turn. Baseline stock DSH hit **2 provider rejections** (peak 62,269 chars), completed 3/4 checks via native overflow recovery, and could not retrieve the deleted detail. SuperAgent-DSH had **0 rejections** (peak 32,948 chars), passed **4/4**, and recovered `RED-9042` through `history`.
