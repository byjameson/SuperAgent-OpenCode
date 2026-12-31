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
