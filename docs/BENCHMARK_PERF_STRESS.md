# Large-scale performance benchmark

Generated: 2026-12-23T22:52:22.033Z on `win32/x64`, Node v24.11.0.

Offline deterministic seed + real synchronous `MemoryEngine` hot paths (no network/LLM). `chars/4` token estimator; timings are wall-clock ms on the generating machine and vary by hardware.

## Dataset

| Item | Value |
|---|---:|
| Active memories in main project | 9,002 |
| Active memories in other project | 6,000 |
| Archived messages in main project | 6,428 (18.39 MB text) |
| Tool outputs in main project | 272 (5.19 MB) |
| SQLite file size | 120.20 MB |
| Seeding | memory 1302 ms; archive 9008 ms |

## Hot-path timings

| Operation | p50 ms | p95 ms | mean ms | min ms | iterations |
|---|---:|---:|---:|---:|---:|
| compileContext (focused block + 8 tool results) | 147.377 | 156.162 | 147.144 | 141.031 | 15 |
| memory.list (project active, limit 40) | 0.858 | 0.994 | 0.869 | 0.629 | 30 |
| memory.list (project active, limit 500; candidate scan) | 8.656 | 12.758 | 9.059 | 8.176 | 8 |
| retrieval.autoRetrieve (focused query + file) | 119.273 | 122.342 | 117.933 | 113.06 | 15 |
| memory.search (FTS5 billing ledger invoice export) | 40.267 | 44.901 | 40.804 | 39.143 | 15 |
| archive.searchHistory marker (FTS5, limit 10) | 1.412 | 1.662 | 1.471 | 1.346 | 8 |
| archive.searchHistory broad (FTS5, limit 10) | 301.409 | 306.682 | 299.21 | 287.677 | 8 |
| archive.getToolOutput (20 KB) | 0.135 | 0.229 | 0.146 | 0.109 | 30 |
| cold-start state check (3 project lookups) | 0.104 | 0.132 | 0.108 | 0.101 | 60 |

## Query plans (project-scoped lookups)

```text
archived_messages project: SEARCH archived_messages USING COVERING INDEX idx_archived_messages_project (project_id=?)
tool_outputs project: SEARCH tool_outputs USING COVERING INDEX idx_tool_outputs_project (project_id=?)
memories project+status: SEARCH memories USING INDEX idx_memories_project_status_order (project_id=? AND status=?)
```

## Focused compile context details

The compile operation builds the focused memory block from 9,002 active records, selects the current task chain (billing/invoice/exports), and compresses 8 old tool results into archive notes. It includes the real retrieval/ranking and FTS5 work, not a mocked selector.

Limits: single-machine timings; SQLite stays synchronous, no concurrency, no cold OS cache control; `chars/4` token estimates; results depend on CPU/disk and dataset shape. The benchmark is intended to catch order-of-magnitude regressions and verify index usage, not to promise production latency SLOs.
