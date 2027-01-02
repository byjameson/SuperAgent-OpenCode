# Install, configure, uninstall

## Requirements

- **Node.js >= 24** for the core, CLI, tests and benchmarks (uses `node:sqlite`, native TypeScript execution, `node --test`).
- **OpenCode v2.5.1, v2.6.7, or v2.7.0** for the OpenCode adapter (hook shapes and mock E2E suites are verified against these versions; see `docs/KNOWN_LIMITATIONS.md`).
- **OpenAI Codex CLI** (verified with `codex-cli 0.166.0-alpha.5.1` on Windows) for the separate Codex plugin adapter (`./codex` export / `src/adapters/codex/`): Codex's local plugin marketplace + MCP stdio server + lifecycle hooks. Codex latest requires a current Node; the generated hooks/MCP scripts run with this project's Node >= 24.
- **DeepSeek Harness (`@deepseek-ai/dsh`)** for the separate Cordis plugin adapter (`./deepseek-harness` export / `src/adapters/deepseek-harness/`). The latest DSH `0.3.0-rc.4` requires Node `^24.22.3 || >=26.13.1` (the earlier `0.2.2-rc.5` works on Node >= 24.9); update Node/DSH before using the new version.
- No runtime dependencies. Using the plugin from a git checkout needs **no build step** (OpenCode loads the TypeScript source via the project-local bridge); `npm install` only fetches `typescript` and `@types/node` for typechecking. For an npm package/tarball, `npm run build` (also run by `prepack`) compiles `src/` → `dist/`, and `package.json` exports/bin point to the compiled `dist/` files because Node 24 refuses TypeScript type-stripping inside `node_modules`.
- Nothing here modifies your global OpenCode config, your API keys, or the OpenCode installation. The E2E tests run in a fully isolated XDG/HOME sandbox with a local mock provider.

## 1. Get the repository

Place `SuperAgent/` anywhere you like (for example next to your projects). Running the tests is optional but recommended:

```powershell
cd SuperAgent
npm install            # dev dependencies only (typescript, @types/node) — optional for using the plugin
npm test
npm run typecheck
```

## 2. Install for OpenCode

### Option A: clone + local plugin directory (OpenCode 2.x, verified package-exports path)

```sh
git clone https://github.com/byjameson/SuperAgent-OpenCode
```

Point `opencode.jsonc` at the cloned package directory (absolute path):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/SuperAgent"]
}
```

The repository includes the built `dist/` output, and `package.json` exports the OpenCode server part at `./server` (`dist/adapters/opencode/index.js`). `npm run e2e:opencode-package` verifies this package-directory exports path against a real OpenCode CLI (2.7.0) and a mock provider (32/32 checks).

Alternatively, install the npm package (`superagent-opencode` is published and `opencode plugin add superagent-opencode` was verified on OpenCode 2.7.0 in an isolated sandbox), or use a CLI build that supports Git package installs:

```sh
opencode plugin add superagent-opencode
# or: opencode plugin add github:byjameson/SuperAgent-OpenCode
```

Note: on the tested Windows OpenCode CLI builds (2.5.1/2.7.0), `opencode plugin add <git spec>` failed internally in `git dep preparation` (`npm-cli.js` invocation), while the npm registry package and the clone + local directory / manual bridge paths work. The npm tarball is built by `prepack` (`npm run build`) and includes `dist`, `docs`, `examples`, and the top-level docs. Restart OpenCode after installing.

### Option B: manual project-local bridge (verified path)

OpenCode loads project plugins from `.opencode/plugins/`. Create a tiny bridge in the project where you want memory (no copy of the engine, no drift):

`<your-project>/.opencode/plugins/superagent/index.ts`

```ts
export { default } from "<ABSOLUTE-OR-RELATIVE-PATH-TO>/SuperAgent/src/adapters/opencode/index.ts";
```

Use an absolute path or a path relative to the plugin folder (both are fine; see `examples/opencode-plugin.ts`). The repository's own E2E test does exactly this and lets the real `opencode run --standalone` load it.

Start OpenCode in that project as usual. On first use the plugin:

- creates the data directory and `memory.db` (default: `~/.superagent/engine`, or `ADAPTIVE_MEMORY_DIR` / `dataDir` option),
- registers the `memory` tool as a normal directly-callable tool, and adds `memory_search` and `history` dynamically once the project/session has stored memory or archive state, after a `memory` write, or when a compiled request is over budget / compresses / drops archived data (fresh projects/sessions start with only `memory`),
- journals prompts, archives tool outputs, compiles context, injects the memory block, answers compaction deterministically, verifies memory on idle.

### Configuration

All configuration is local to the engine data directory or environment variables:

| Setting | How |
|---|---|
| Data directory | `ADAPTIVE_MEMORY_DIR` env var or plugin option `dataDir` (default `~/.superagent/engine`) |
| Config file | `<dataDir>/config.json`, or `ADAPTIVE_MEMORY_CONFIG` env var / plugin option `configPath` |
| Inline overrides | plugin option `config` (deep-merged over the config file; same shape as `config.json`) |
| Debug logging | `ADAPTIVE_MEMORY_DEBUG=1` env var or `"debug": true` in config |
| Quick off switch | `"enabled": false` in config — the plugin returns immediately and hooks do nothing |

Copy `examples/config.json` to `<dataDir>/config.json` and adjust. Key knobs:

- `budgets.stickyTier` (default `true`) — pick one budget tier per session and keep it: complexity is not re-scored request-by-request, so the compress/drop set of old messages stays identical and the provider prompt-cache prefix survives. The tier only grows when a compile still ends over budget. Set `false` for the legacy adaptive re-scoring (observed tier flapping 24.8k↔53.6k and prompt-cache hit dropping 98%→60%).
- `context.skipChildSessions` (default `true`) — OpenCode runs each `task` subagent in its own session linked via `parentID`; those sessions skip journaling, context rewriting and memory injection entirely (observed 5,470 requests / 158.8M uncached input tokens from 23 children in 5h). Forks that carry a parentID are recognized via the fork hook and stay on the normal path; set `false` to process child sessions too.
- `examples/config.1m-window.json` — preset for large (1M-token) model windows: `budgets.defaultTokens` 64k, `maxTokens` 262k, 6 recent messages, 8-message compression batches, both sticky tier and child-session skip on. Larger budgets rewrite old context far less often, so the prefix stays cached; use it when your window is much bigger than the default budgets.
- `context.cacheStableBatchMessages` (default 4) / `cacheOptimizer.preserveStablePrefix` — cache-stable (default) vs eager token-saving compression; see `docs/BENCHMARK.md` for the cost trade-off.
- `context.dropHeadroomRatio` (default `0.2`) — in cache-stable mode the drop watermark is monotonic (previously dropped archived groups stay dropped) and only advances when the request exceeds the budget again; when it advances it drops enough to leave this fraction of the budget free, so the kept prompt prefix stays stable across several requests and the provider prompt cache keeps hitting. Set `0` to drop only as far as the budget requires (observed live: shifting the drop boundary on every request kept only the system prompt cached at ~37% hit and ~42k uncached input per request).
- `tools.maxResponseChars` (default 8000) and `tools.historyRetrieveMaxChars` (default 6000) - cap the JSON size of memory tool responses and the text returned by a single `history` tool-output retrieve. The truncation hint reports total lines and suggests a `line_start`/`line_end` slice. Raising them (e.g. 16000/12000) lets a ~12 KB archived output return in one call instead of a second `history retrieve`, but four `archive-recall` runs with raised caps averaged more prompt/peak tokens (94,946 avg prompt / peak 30,871–36,286 vs 80,093 / 23,590) due extra read retries and larger later context, so defaults stay 8000/6000; raise only if single-call retrieval matters more than tokens.
- `context.compressOldBackgroundResults` (default `true`) — compress old user-role `<background-result>` (subagent/background task) outputs outside the recent window into `message:<id>` archive notes (originals stay in `history`); real user messages remain verbatim. Set `false` to keep background results inline.
- `context.protectedToolOutputs` (default `["history"]`) — tool names whose outputs are never compressed into archive notes (kept verbatim until evicted by a budget drop). `history` retrieve outputs are explicit archive reads; re-compressing them made the model retrieve the same content repeatedly (retrieve→recompress→retrieve loop). The OpenCode adapter also skips archiving derived `history` outputs as new tool outputs. Set to `[]` to compress every tool output uniformly.
- `context.keepRecentMessages` (default 4), `context.toolOutputRecentWindow` (default 1), `context.compressedToolPreviewChars` (default 200) — how much recent history and recent tool output stays verbatim and how long archive notes are. Lower values reduce tokens but may increase `history`/re-read tool calls. If your model re-reads large files in chunks after their outputs were compressed instead of calling `history` (observed in real-API Runs 3–4), raise `budgets.defaultTokens` (e.g. 16000) and/or `context.keepRecentMessages` so the large read stays verbatim; see `docs/KNOWN_LIMITATIONS.md`.
- `budgets.*` — adaptive context budget tiers and output reserve. `defaultTokens` (default 8000) is the starting budget; when a single turn pulls in several large files, this low default compresses the earlier reads quickly (good for token burn, but see the re-read caveat above).
- `context.compressedToolPreviewChars` (default 200) - how much of an archived tool output stays visible in its short archive note. `examples/config.large-preview.json` is an optional 400-char preset for workloads that want more preview text (measured neutral in `archive-recall`: 80,040 vs 80,093 prompt, peak chars 26,070 vs 23,590; adds ~200 chars per compressed note). `examples/config.delayed-compression.json` raises `budgets.defaultTokens` to 16000 and keeps 6 recent messages / 2 recent tool outputs before compressing; in `archive-recall` it was worse (10 main / 112,745 prompt / peak 41,723 chars vs 9 / 80,093 / 23,590), so it is opt-in only for users who prefer more verbatim recent context over tokens.
- `memoryInjection.lateAttachBootstrap` (default `true`) - when the plugin first attaches to an existing session with earlier user history and no active task-like memory, inject a one-time hint asking the main model to persist `Goals`, `In Progress` and durable notes from that history (the adapter archives/backfills the history and exposes retrieval tools; it does not extract goals itself). Set `false` to disable the hint.
- `memoryInjection.emptyMemoryOnboarding` (default `true`) - for a session that starts with the plugin but has no structured memory yet, after the first previous assistant/tool turn inject a one-time task-continuity reminder (persist `Goals`/`In Progress` with `task_id`; paused/interrupted tasks stay `In Progress` so they can be resumed; use `history` if details were archived). Persisted marker prevents repeats (metric `memory_onboarding_hint`); it does not register extra tools eagerly. Set `false` to disable.
- `memoryInjection.maxTokens` / `maxRecords` / `minImportance` / `autoRetrieveLimit` (default 8, `0` disables) / `taskSelection` (default `"focused"`) / `focusedFallbackRecords` (default 5, `0` disables) - size of the injected memory block and how records are selected. In `focused` mode the block carries pinned records, the current task (`In Progress`, explicit `task_id`, or best query-matching pending task) with its one-hop links (`related_ids`, same `task_id`, shared `file_refs`), active `Goals`, trusted guardrails (`User Instructions`/`Hard Constraints`/`Forbidden Actions`/`Verification Requirements`) and deterministic keyword/file hits; unrelated tasks stay out and remain searchable via `memory_search`. If no task is found, up to `focusedFallbackRecords` high-importance unlinked non-task records are included. Set `"taskSelection": "all"` for the earlier full-list behaviour (pinned → auto-retrieval → all `Goals`/`Subgoals` → importance/trust fill).
- `promptOptimizer.mode` – `audit` (default), `off`, `safe`, `custom`, `plugin`, `minimal`. The default `audit` keeps the host system prompt unchanged (OpenCode instructions, AGENTS.md, skills, agent personas) and only reports findings. Set `plugin` to opt into replacing the host system prompt with the compact, deterministic plugin-owned coding-agent prompt (byte-identical across requests so the prompt-cache prefix stays stable; this is the mode used by the local coding benchmark's `plugin` arm and the prompt A/B). `minimal` removes all system prompt text from outgoing requests (conversation messages, tool schemas and the plugin's memory block are still sent); this also drops OpenCode's own environment/tool instructions. Use `custom` + `promptOptimizer.stripPatterns` regex strings (e.g. `["You are a PyTorch expert[^.]*"]`) to remove only matching lines while keeping the rest of the system prompt (`stripPatterns` applies in `safe`/`custom`; invalid/overlong patterns ignored).
- `cacheOptimizer.pricing` — map of `"provider/model"` (or `"provider/*"`) to `{ inputPerMillion, cachedInputPerMillion?, cacheWritePerMillion?, outputPerMillion, currency? }`. The numbers in `examples/config.json` are placeholders, not a quote for any provider — replace them with your provider's current prices. Without a matching entry, cost is reported as `n/a`, never guessed.
- `compaction.replaceNative` / `fallbackEnabled` - deterministic compaction replacement and whether native compaction may run if reconstruction fails.
- `compaction.proactive` (default `true`), `proactiveMinArchivedMessages` (default `120`), `proactiveMaxChars` (default `400000`), `proactiveCooldownMs` (default `30000`) - while the plugin is active, track newly archived messages/characters since the last compaction and call OpenCode's `ctx.session.compact()` when a threshold is crossed. This keeps raw stored history bounded so disabling/uninstalling the plugin later does not leave huge sessions that fail native requests/compaction. Set `proactive: false` to disable.
- TUI part: the package exports `./tui` (auto-loaded beside `./server`) and registers `/memory` (alias `/superagent`). It shows a read-only status screen from `<dataDir>/tui-status.json` (written by the server part after compiles, compactions and idle): memory counts, archive size, requests, cache hit, tokens, cost, compaction events and last compile plan. No DB access or network calls happen in the TUI process.
- `loopGuard.enabled` (default `true`), `loopGuard.repeatedToolCalls` (3), `loopGuard.repeatedAssistantMessages` (3), `loopGuard.windowSize` (20) - detects repeated identical tool calls across OpenCode/DSH/Codex/Claude and repeated consecutive assistant messages in OpenCode, then appends a non-destructive `[SuperAgent loop guard]` warning to the model/tool output (`loop_guard_warning` metric). This is a hint, not a hard kill; set `enabled: false` to disable.
- `retention.maxArchivedMessages` / `maxToolOutputs` / `maxMetricEvents` / `maxMetricAgeDays` - opt-in retention caps (all default `0` = unlimited, archive stays lossless). Positive values prune oldest rows on engine open, or use the CLI explicitly: `prune` previews without changing data, `prune --apply [--vacuum]` deletes, `vacuum` checkpoints WAL + `VACUUM` + `PRAGMA optimize` and reports reclaimed bytes. Pruning the archive removes its FTS entries too; old `history`/`memory` source pointers to pruned archive rows no longer resolve, so take a `backup` first if you may need them.
- `retention.redactSecrets` (core default `false`; `examples/config.json` sets `true`) and optional `retention.redactionPatterns` (regex strings) – pattern-based redaction of common API keys/tokens/Bearer headers/private-key blocks/password assignments (plus your regexes, global, replaced with `[REDACTED]`) at archive-message, archived-tool-output and memory-content ingest (FTS indexed text is redacted too). Keeping it `false` preserves a byte-lossless archive; live tool output before archiving is unchanged, and the SQLite DB/backups remain plaintext (use OS disk encryption for at rest).
- `queue.*`, `verification.*`, `environment.*`, `retention.*` – see `docs/ARCHITECTURE.md`.

### Compaction and system prompt behavior

SuperAgent does not disable your harness's compaction.

| Harness | Compaction | System prompt |
|---|---|---|
| OpenCode | Host compaction stays active. By default (`compaction.replaceNative: true`) the summary is produced deterministically from structured memory, with no summary LLM call; `compaction.proactive: true` asks OpenCode to compact when archived history grows past thresholds. Set `compaction.replaceNative: false` to let OpenCode's native LLM summary run; set `compaction.proactive: false` to stop proactive compaction requests. | Preserved by default (`promptOptimizer.mode: "audit"`). Opt in to `mode: "plugin"` to replace it with SuperAgent's compact stable prompt, or `"minimal"` to remove system prompt text. |
| DeepSeek Harness | Native DSH compaction is unchanged; the adapter has no compaction hook. | Host prompt unchanged; the project memory block is added via `systemPrompt.context`. |
| OpenAI Codex | Native Codex compaction is unchanged. | Host prompt unchanged; the memory block is added as hook `additionalContext`. |
| Claude Code | Native Claude compaction is unchanged. | Host prompt unchanged; the memory block is added as hook `additionalContext`. |

To keep OpenCode's native compaction summary and turn off proactive requests:

```json
{
  "compaction": { "replaceNative": false, "proactive": false },
  "promptOptimizer": { "mode": "audit" }
}
```

Environment variables used by the E2E harness only (`OPENCODE_BIN`, `MOCK_API_KEY=test-key`) are not needed for normal use.

### Check that it works

```powershell
# while/after using OpenCode in the project
npm run cli -- projects --data-dir "$HOME\.superagent\engine"
npm run cli -- stats    --data-dir "$HOME\.superagent\engine"
npm run cli -- memories --data-dir "$HOME\.superagent\engine"
```

The `stats` report shows requests recorded, total input tokens split into cached/uncached, output tokens, cache hit ratio, cost when pricing is configured, and event counts (`context_compile`, `compaction_replaced`, `tool_output_archived`, `adapter_error`, …). `adapter_error=0` means no hook threw.

If nothing appears, check that the bridge file is at `.opencode/plugins/superagent/index.ts` of the project directory OpenCode is running in, that the path inside it resolves, and run once with `ADAPTIVE_MEMORY_DEBUG=1`.

### Global OpenCode plugin (verified path)

Instead of per-project `.opencode/plugins`, the same bridge can be installed for all projects in the user config plugins directory (`$XDG_CONFIG_HOME/opencode/plugins/superagent/index.ts`; on Windows usually `C:\Users\<you>\.config\opencode\plugins\superagent\index.ts`). This path was verified on **OpenCode v2.5.1, v2.6.7 and v2.7.0** in isolated XDG sandboxes: `npm run e2e:opencode-global` (32/32) and `npm run e2e:opencode-global-isolation` (13/13: two projects / five fresh sessions - project facts shared within the same project, session-only notes isolated, no cross-project leakage, 0 adapter errors). The tests never touch your real global config.

```powershell
$dir = "$env:USERPROFILE\.config\opencode\plugins\superagent"
New-Item -ItemType Directory -Force $dir | Out-Null
@'
export { default } from "file:///<ABSOLUTE-PATH-TO>/SuperAgent/src/adapters/opencode/index.ts";
'@ | Set-Content -Encoding utf8 "$dir\index.ts"
# data dir default: ~/.superagent/engine ; override per process with ADAPTIVE_MEMORY_DIR or SUPERAGENT_DIR
```

On Windows, use a `file:///C:/...` URL with forward slashes and URL-encoded spaces (for example `file:///C:/dev/SuperAgent/src/adapters/opencode/index.ts`), or a relative path from the bridge folder.

Notes: global plugin loads in every project; project memory is separated by project directory/id, session-scoped records are separated by session/branch, while the SQLite file is shared (`~/.superagent/engine` by default). Back up/remove the plugin file to undo. `examples/opencode-plugin.ts` shows the generic relative-path bridge. The `opencode.json` `plugin` array declaration is not tested. Use `--standalone` for process-isolated tests if you keep a desktop service running.

## 2b. Separate Codex plugin (MCP server + lifecycle hooks)

Codex does not load OpenCode plugins; the separate adapter generates a local Codex marketplace/plugin that points at the compiled adapter. Run `npm run build` first.

```powershell
npm run codex:plugin -- --out C:\codex-plugins\superagent --data-dir C:\codex-memory
codex plugin marketplace add C:\codex-plugins\superagent
codex plugin add superagent@adaptive-local
# restart Codex; review/trust the plugin hooks in Codex.
# For automation in an already-vetted sandbox only: add --dangerously-bypass-hook-trust.
```

Generated files:

- `.agents/plugins/marketplace.json` — local marketplace entry (`adaptive-local`).
- `plugins/superagent/.codex-plugin/plugin.json` - plugin manifest, `mcpServers: "./.mcp.json"`, `hooks: "./hooks/hooks.json"`.
- `plugins/superagent/.mcp.json` - stdio MCP server (`dist/adapters/codex/mcp-server.js`) exposing `memory`, `memory_search`, `history`; `ADAPTIVE_MEMORY_DIR` is passed to it.
- `plugins/superagent/hooks/hooks.json` + generated `hooks/codex-hook.mjs` wrapper — `SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop`, `SessionEnd`. The wrapper pins the same `ADAPTIVE_MEMORY_DIR`/config for hooks because Codex hook commands do not read `.mcp.json` env. Hook commands invoke `node <wrapper>` (Node must be on `PATH`; on Windows Codex failed to launch a quoted absolute `node.exe` hook command). Verified with two real `codex exec` turns through the installed Codex subscription in an isolated `CODEX_HOME`: the first called the MCP `memory` tool and saved a project fact; a second fresh session without tools answered from the injected `<adaptive-memory>` block; both prompts were journaled (checkpoints=2, adapter_error=0).

Behavior: `UserPromptSubmit` journals the prompt once (idempotent per `session_id`/`turn_id`), creates a checkpoint, and returns the `<adaptive-memory>` block as `hookSpecificOutput.additionalContext`; `PostToolUse` archives tool output (`tool:<id>` via `history`) and tracks touched files inside the project; `Stop` marks journal prompts processed; `SessionEnd` runs verification. Configuration is `<dataDir>/config.json` / `ADAPTIVE_MEMORY_CONFIG` (same core config as OpenCode). Limitations: no Codex usage accounting or context-rewriting hook (Codex hooks only add context); MCP tool calls use the most recent hook session stored in `meta`; the adapter was exercised with isolated local install + hook/MCP tests; generated files point at the absolute built repo path (rerun `npm run build` / regenerate after moving the repo).

## 2c. Separate DeepSeek Harness plugin (Cordis plugin)

DSH is an everything-is-a-plugin harness (`@deepseek-ai/dsh`). Its installed profile lives under `$DSH_HOME` (default `~/.dsh`). The latest release (`0.3.0-rc.4`) requires Node `^24.22.3 || >=26.13.1`; if your system Node is older (for example v24.11.0), install a newer Node first (or use the latest compatible `0.2.2-rc.5` with Node >= 24.9). The repository itself still builds/tests on Node >= 24.

**Published DSH plugin:** the standalone `superagent-dsh` package is published at [byjameson/SuperAgent-DSH](https://github.com/byjameson/SuperAgent-DSH) (self-contained `index.mjs` + compiled `dist/`). Clone it into `$DSH_HOME/profiles/node_modules/superagent-dsh` and add the patch row from that repository's README.

For local development from this repository, generate a wrapper package and Cordis patch row after `npm run build`:

```powershell
npm run dsh:plugin -- --out C:\dsh-plugins\superagent-dsh --data-dir C:\dsh-memory --project-dir C:\your\project --patch-out C:\dsh-patch.yml
# Put the generated package where the DSH profile resolves it (shared profile node_modules):
#   Copy-Item -Recurse C:\dsh-plugins\superagent-dsh "$env:USERPROFILE\.dsh\profiles\node_modules\superagent-dsh"
# Append/insert the printed row into $DSH_HOME/profiles/<profile>/cordis.patch.yml, for example:
#   - insert:
#       - id: superagent
#         name: superagent-dsh
#         config:
#           dataDir: "C:\\dsh-memory"
#           projectDir: "C:\\your\\project"
```

The generated package (`package.json` + `index.mjs`) re-exports the compiled Cordis adapter by absolute file URL. The plugin registers `memory`, `memory_search`, `history` on `ctx.tools` (tool calls derive project/session from the calling agent/session), injects a project-scoped `<adaptive-memory>` context block via `systemPrompt.context`, and listens to `session/event` to journal user messages (`user/message`), archive tool results (`tool/result`) and mark prompts processed (`turn/end`). The injected prompt context is project-scoped (session-scoped records remain accessible through the tools); DSH compaction stays native and is not replaced by this adapter yet.

## 2d. Separate Claude Code plugin (MCP + lifecycle hooks)

The standalone Claude Code plugin/marketplace is published at [byjameson/SuperAgent-Claude](https://github.com/byjameson/SuperAgent-Claude). Install from Claude Code:

```text
/plugin marketplace add byjameson/SuperAgent-Claude
/plugin install superagent@superagent-marketplace
```

Or from a shell: `claude plugin install superagent --marketplace byjameson/SuperAgent-Claude`. For local development from this repository, generate the plugin/marketplace files with `npm run claude:plugin -- --out <dir>` and run `claude --plugin-dir <dir>`. The plugin exposes `memory`/`memory_search`/`history` through a stdio MCP server (`.mcp.json` using `${CLAUDE_PLUGIN_ROOT}`) and registers `SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop`, `SessionEnd` hooks (`hooks/hooks.json`). Hook/MCP input and output follow the Claude Code hook schema; errors are fail-open. Like the Codex adapter it cannot rewrite the outgoing request or replace native compaction; it provides the shared memory/archive core, tools and context injection.

**Using the OpenCode API in DSH:** pi-ai ships an `opencode` provider (`https://opencode.ai/zen`, key env `OPENCODE_API_KEY`). Merge `examples/dsh-settings.opencode-api.yaml` into `$DSH_HOME/settings.yaml` (or the profile config) and set `OPENCODE_API_KEY` from your OpenCode auth/environment. Keep keys out of the settings file. You can point `agent-default-model` at any model advertised by the `opencode` catalog; OpenCode credentials/environment are a separate source from DSH's own `.credentials.yaml`.

## 3. CLI

```powershell
npm run cli -- help
npm run cli -- stats [--project id] [--session id] [--json]
npm run cli -- projects
npm run cli -- memories --project <id> [--status active|all|...] [--query text] [--json]
npm run cli -- search "query" --project <id>
npm run cli -- history "query" [--project id] [--session id]
npm run cli -- retrieve tool:<id> | message:<id> [--out file]
npm run cli -- verify --project <id>
npm run cli -- repair --project <id> --ops ops.json [--actor user]
npm run cli -- checkpoints --session <sessionId>
npm run cli -- rollback <checkpointId>
npm run cli -- backup <destination.db> [--encrypt]
npm run cli -- restore-backup <src> <dest.db>
npm run cli -- prune [--max-archived-messages n] [--max-tool-outputs n] [--max-metric-events n] [--max-metric-age-days n] [--apply] [--vacuum] [--json]
npm run cli -- vacuum [--json]
npm run cli -- export-memory --project <id> --out export.json
npm run cli -- import-memory --file export.json [--project <id>]
```

Global options: `--data-dir <dir>`, `--config <path>`, `--json`. The CLI makes no network calls.

## 4. Disable / uninstall / rollback

- **Temporarily disable:** set `"enabled": false` in `<dataDir>/config.json` (or remove the package entry / bridge and `ADAPTIVE_MEMORY_DIR`). The next OpenCode process starts without the engine.
- **Long-session warning:** while the plugin is active it keeps outgoing requests small by compiling them at request time, so OpenCode's stored raw history can grow much larger than the provider's context window. If you disable or uninstall the plugin on an old, long session, native requests or native compaction may exceed the provider limit and fail (for example HTTP 400 `request rejected by model provider`). Before disabling, run `/compact` on long sessions **while the plugin is still active**, or start fresh sessions. This is a known limitation of the request-time compression design; see `docs/KNOWN_LIMITATIONS.md`.
- **Uninstall from a project:** delete `.opencode/plugins/superagent/` in that project (or remove `superagent-opencode` / the GitHub package entry from the global `plugins` config). No other OpenCode config was changed.
- **Delete engine data:** remove the data directory (default `~/.superagent/engine`). This deletes the archive and memory permanently – take a `backup` first (see `docs/ROLLBACK.md`).
- **Rollback memory state:** `rollback <checkpointId>` via CLI, or rely on OpenCode's session revert event handled by the adapter; details in `docs/ROLLBACK.md`.

## 5. First-session checklist

1. Start a short session in a test project with `ADAPTIVE_MEMORY_DIR` pointing to a scratch folder.
2. Ask the agent to remember a fact, then continue in a second session and ask it back; check `memories` and `stats` with the CLI.
3. `promptOptimizer.mode` defaults to `"audit"` (host system prompt preserved, findings only). If you want the compact stable plugin-owned prompt for maximum token/cache savings, set `promptOptimizer.mode: "plugin"` (or `"minimal"` to strip all system text); keep `compaction.fallbackEnabled: true` as the conservative default.
4. Run `/memory` in the TUI to see the status screen (memory, archive, requests, cache hit, tokens, cost, compaction events, last compile).
5. Set real pricing in `cacheOptimizer.pricing` if you want cost numbers in reports.
