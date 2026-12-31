# Large-scale performance benchmark

Generated: 2026-12-23T22:51:44.419Z on `win32/x64`, Node v24.11.0.

Offline deterministic seed + real synchronous `MemoryEngine` hot paths (no network/LLM). `chars/4` token estimator; timings are wall-clock ms on the generating machine and vary by hardware.

## Dataset

| Item | Value |
|---|---:|
| Active memories in main project | 3,002 |
| Active memories in other project | 2,000 |
| Archived messages in main project | 2,571 (7.36 MB text) |
| Tool outputs in main project | 136 (2.59 MB) |
| SQLite file size | 49.08 MB |
| Seeding | memory 393 ms; archive 3319 ms |

## Hot-path timings

| Operation | p50 ms | p95 ms | mean ms | min ms | iterations |
|---|---:|---:|---:|---:|---:|
| compileContext (focused block + 8 tool results) | 34.963 | 38.771 | 35.458 | 33.117 | 25 |
| memory.list (project active, limit 40) | 0.974 | 1.507 | 1.051 | 0.9 | 50 |
| memory.list (project active, limit 500; candidate scan) | 8.886 | 10.071 | 8.993 | 7.333 | 12 |
| retrieval.autoRetrieve (focused query + file) | 22.28 | 25.737 | 22.841 | 20.49 | 25 |
| memory.search (FTS5 billing ledger invoice export) | 15.774 | 16.295 | 15.806 | 14.682 | 25 |
| archive.searchHistory marker (FTS5, limit 10) | 1.545 | 1.994 | 1.565 | 1.344 | 12 |
| archive.searchHistory broad (FTS5, limit 10) | 170.674 | 264.676 | 181.853 | 135.394 | 12 |
| archive.getToolOutput (20 KB) | 0.118 | 0.14 | 0.122 | 0.111 | 50 |
| cold-start state check (3 project lookups) | 0.105 | 0.131 | 0.11 | 0.101 | 100 |

## Query plans (project-scoped lookups)

```text
archived_messages project: SEARCH archived_messages USING COVERING INDEX idx_archived_messages_project (project_id=?)
tool_outputs project: SEARCH tool_outputs USING COVERING INDEX idx_tool_outputs_project (project_id=?)
memories project+status: SEARCH memories USING INDEX idx_memories_project_status_order (project_id=? AND status=?)
```

## Focused compile context details

The compile operation builds the focused memory block from 3,002 active records, selects the current task chain (billing/invoice/exports), and compresses 8 old tool results into archive notes. It includes the real retrieval/ranking and FTS5 work, not a mocked selector.

Limits: single-machine timings; SQLite stays synchronous, no concurrency, no cold OS cache control; `chars/4` token estimates; results depend on CPU/disk and dataset shape. The benchmark is intended to catch order-of-magnitude regressions and verify index usage, not to promise production latency SLOs.
