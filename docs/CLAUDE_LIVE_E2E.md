# Live Claude Code E2E with a real model (2027-01-01)

A real end-to-end test of the standalone **SuperAgent-Claude** plugin through Claude Code `2.1.358` with an Anthropic API key (temporary test key, deleted after the run; total API cost under $0.01).

## Environment

- Windows; Claude Code `2.1.358`; isolated `CLAUDE_CONFIG_DIR` and temporary project/data directory (user's real `~/.claude` untouched).
- Plugin installed with the one-command installer: `node SuperAgent-Claude/bin/install.mjs` → marketplace `superagent-marketplace`, plugin `superagent@superagent-marketplace` v0.1.10.
- Model: `--model haiku` (`claude-haiku-5-5`); `--dangerously-skip-permissions` in the isolated test only.
- `ADAPTIVE_MEMORY_DIR` pinned to the temporary data directory; Claude Code passed it to both hooks and the MCP server.

## Turn 1 — store a project fact through MCP

Prompt:

> Call the MCP tool named mcp__plugin_superagent_superagent__memory with ops [{op:'insert', record:{category:'Fact', content:'The staging deploy window is 03:45 UTC and the rollback code is KESTREL-77.', scope:'project'}}]. Do not write files. Reply with only: SAVED

Observed:

- Claude Code loaded the plugin MCP server and exposed `mcp__plugin_superagent_superagent__memory`, `_memory_search`, `_history`, plus the `superagent:superagent-memory` skill.
- Tool call completed; final answer `SAVED`; cost `$0.00153`.
- `memory.db`: 1 active project memory (`The staging deploy window is 03:45 UTC and the rollback code is KESTREL-77.`), hooks journaled prompts, **0 adapter errors**.

Note: the first attempt with the generic prompt "Use the memory tool…" made Claude Haiku write Claude Code's own native auto-memory file instead of calling the plugin MCP tool; explicitly naming the MCP tool exercised the SuperAgent path.

## Turn 2 — fresh session recall without tools

Prompt:

> Without calling any tools, what is the staging deploy window and rollback code from project memory? Reply with only the two values.

Observed:

- Fresh Claude Code session; hooks ran.
- Transcript contains `hook_additional_context` with `<adaptive-memory>` and the stored fact (UserPromptSubmit hook `additionalContext`).
- Final answer: `03:45 UTC` / `KESTREL-77`; cost `$0.00083`.
- `memory.db`: 3 journaled prompts total, all `processed`; 1 active memory; **0 adapter errors**.

This confirms the real Claude Code plugin path: marketplace install, plugin MCP server, lifecycle hooks, `additionalContext` memory injection, journaling, and fresh-session recall all work on Claude Code `2.1.358` with a live Anthropic model.
