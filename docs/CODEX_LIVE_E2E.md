# Live Codex E2E on OpenAI (2027-01-01)

A real end-to-end test of the standalone **SuperAgent-Codex** plugin through the OpenAI Codex CLI bundled with the Codex desktop app, using the account's OpenAI credits.

## Environment

- Windows; bundled Codex CLI `codex-cli 0.179.0` (`OpenAI.Codex` desktop package, `app/resources/codex.exe`).
- Isolated `CODEX_HOME` (copied `auth.json` + `config.toml`) and a temporary project/data directory; the user's real `~/.codex` was not modified.
- Plugin installed with the one-command installer:
  `node SuperAgent-Codex/bin/install.mjs --codex <codex.exe>` → marketplace `superagent-marketplace`, plugin `superagent@superagent-marketplace` v0.1.6.
- Codex exec flags: `--dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust --skip-git-repo-check` (isolated test only).
- For isolation, the cached plugin's `.mcp.json` and hook wrapper pinned `ADAPTIVE_MEMORY_DIR` to the temporary data directory. In normal use the hook and MCP server share the default data directory (`~/.superagent/engine`, or the legacy `~/.adaptive-memory/engine` when present); regenerate with `--data-dir` if you want both pinned to a custom path.

## Turn 1 — store a project fact

Prompt:

> Use the memory tool to store this project-scoped fact: the staging deploy window is 03:45 UTC and the rollback code is KESTREL-77. Reply with only: SAVED

Observed:

- Hooks ran: `SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop` (all Completed).
- MCP call: `mcp: superagent/memory (completed)`.
- Model replied `SAVED`.
- `memory.db`: 1 active project memory (`the staging deploy window is 03:45 UTC and the rollback code is KESTREL-77`), 1 journaled prompt processed, **0 adapter errors**.

## Turn 2 — fresh session recall without tools

Prompt:

> Without calling any tools, what is the staging deploy window and rollback code from project memory? Reply with only the two values.

Observed:

- Fresh Codex session; hooks `SessionStart` / `UserPromptSubmit` / `Stop` ran.
- The model answered:
  `03:45 UTC`
  `KESTREL-77`
- `memory.db`: 2 journaled prompts total, both `processed`; **0 adapter errors**.

This confirms the real Codex plugin path works end-to-end on OpenAI: MCP tool writes to project memory, hooks journal prompts/archive tool output, and a fresh session recalls the fact from the injected project memory block without tool calls.

## Additional Codex parity features tested live (2027-01-01)

- **PostToolUse large-output compression:** with an isolated test config setting `codex.compressToolOutputChars: 500`, a Bash run producing 22k characters triggered the hook: Codex transcript shows `[SuperAgent archive note] The tool already ran successfully; this is an archive note, not a failure... history tool: action:"retrieve", ref:"tool:<id>"` in the tool feedback; the full output is archived in `memory.db` and the run completed with 0 adapter errors. Note: in Codex's code-mode `exec` wrapper the `decision: "block"` feedback surfaces as script feedback; the note explicitly clarifies it is not a failure. Default threshold remains `20000`.
- **PreCompact/PostCompact/SessionStart compact:** hooks added and covered by unit tests (compaction lifecycle metrics, `SessionStart` with `source: "compact"` re-injects the project memory block via `additionalContext`). Codex hook API does not support steering or replacing the native compaction summary; `PreCompact`/`PostCompact` only expose universal fields (`continue:false` stops compaction, which is unsafe on overflow recovery), so native compaction stays active and is not replaced.
- Tests: **100/100** pass.
