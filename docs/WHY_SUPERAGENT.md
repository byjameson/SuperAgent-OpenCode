# Why SuperAgent: no second LLM, deterministic compaction, lossless recall

SuperAgent is different from "memory" plugins that call another model to summarize, embed, or retrieve. Its core promise is simple:

> **No second LLM. No embeddings. No network calls. No telemetry. Zero runtime dependencies.**

Everything SuperAgent does is deterministic, local, and inspectable.

## 1. No second LLM

- **Retrieval is SQLite FTS5 keyword/file matching**, not an embedding API or an LLM reranker. There are no hidden model calls, no API keys to configure, and no extra provider bill.
- **The main agent curates memory** through the `memory` tool. SuperAgent stores facts, decisions, constraints, tasks, and failed attempts with scope, trust/provenance, versions, pinning, and supersede/invalidate/archive operations.
- **No background summarizer**: memory writes and reads happen only when the main agent calls a tool or the adapter hooks run. There is no daemon, queue worker, or second model in the loop.

Why it matters: zero extra token cost, zero provider dependency, reproducible results, and the data never leaves the machine.

## 2. Deterministic compaction (zero summary LLM calls)

When OpenCode triggers compaction, SuperAgent's `session.compaction` hook returns a deterministic reconstruction built from:

- structured memory records (goals, tasks, decisions, constraints, open issues),
- recent journaled user prompts,
- recent archived tool-output summaries with `history retrieve` refs,
- recent archived message snippets and archive pointers.

**No summary LLM request is sent.** The real-API `compaction-recall` measurement shows the plugin completing the task with zero summary calls while the baseline made native summary requests. Across 4 fixed runs, the plugin recovered the code **4/4** times while OpenCode's native compaction recovered it **2/4** times; in the clean completed pair the plugin also used -12.2% prompt, -85.0% fresh prompt and -47.1% peak request chars (see [`BENCHMARK_NATIVE_COMPACTION.md`](BENCHMARK_NATIVE_COMPACTION.md)).

To restore OpenCode's native LLM summary instead, set `compaction.replaceNative: false`. Proactive compaction is controlled separately with `compaction.proactive` (default `true`).

## 3. Lossless recall (archive instead of lose)

- Raw messages and tool outputs are stored losslessly in local SQLite with FTS5.
- Old tool outputs in the outgoing request are replaced by short archive notes; the originals stay in the archive and are recoverable with the `history` tool (`history search` / `history retrieve`).
- **Measured rejected-request recovery** (real provider, simulated 42,000-char request limit, 2026-12-31):
  - baseline: aborted at turn 2 with `400 context_length_exceeded (43,310 > 42,000)`, **1/4** checks;
  - SuperAgent: **4/4** checks, **0 rejections**, recovered `RED-9042` from the lossless archive after the files were deleted.
- Full details: [`BENCHMARK_REJECTION_RECOVERY.md`](BENCHMARK_REJECTION_RECOVERY.md).

This is what "unlock your models" means in practice: requests that would normally be rejected as too large can still complete, and the details that were compressed out are never lost.

## How it compares

| Approach | Extra model/API calls | Lossless recall | Compaction behavior | Data locality |
|---|---|---|---|---|
| Native agent compaction | Summary LLM call | No (summary only) | Model summarizes history | Provider |
| Embedding/vector memory plugins | Embeddings + often rerank/summarize calls | Depends; usually no raw archive | Usually none | Often cloud API |
| LLM-summarizer memory plugins | Background/summary LLM calls | Usually no | Extra LLM cost | Provider |
| **SuperAgent** | **None** | **Yes (SQLite/FTS5 archive + `history`)** | **Deterministic reconstruction; zero summary LLM calls (OpenCode); native compaction untouched elsewhere** | **Local only** |

## Harness coverage

- **OpenCode**: full context compiler, deterministic compaction replacement, proactive compaction guard, `/memory` TUI status.
- **DeepSeek Harness**: Cordis plugin with `memory`/`memory_search`/`history` tools, `systemPrompt.context` memory block, and `tools/post-execute` large tool-output compression into lossless archive notes; native compaction unchanged.
- **OpenAI Codex**: MCP server + lifecycle hooks; `PreCompact`/`PostCompact` lifecycle metrics, `SessionStart` (`compact`) re-injects memory, and `PostToolUse` compresses very large tool outputs into lossless archive notes (hook `decision: "block"` feedback); native compaction summary and system prompt stay active/untouched (no deterministic summary replacement, no old-history rewrite).
- **Claude Code**: MCP server + lifecycle hooks + skill; `PreCompact` steers the native compaction summary with deterministic structured-memory instructions, `SessionStart` (`compact`) re-injects memory, and `PostToolUse` compresses very large Bash/MCP/string outputs into lossless archive notes; native summary LLM and system prompt stay active/untouched (no deterministic summary replacement, no old-history rewrite).

See the main repo README and [`docs/ARCHITECTURE.md`](ARCHITECTURE.md) for the full design.
