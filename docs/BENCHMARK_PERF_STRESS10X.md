# Large-scale performance benchmark

Generated: 2026-12-23T22:50:23.442Z on `win32/x64`, Node v24.11.0.

Offline deterministic seed + real synchronous `MemoryEngine` hot paths (no network/LLM). `chars/4` token estimator; timings are wall-clock ms on the generating machine and vary by hardware.

## Dataset

| Item | Value |
|---|---:|
| Active memories in main project | 30,002 |
| Active memories in other project | 20,000 |
| Archived messages in main project | 25,714 (73.57 MB text) |
| Tool outputs in main project | 1,363 (26.00 MB) |
| SQLite file size | 485.54 MB |
| Seeding | memory 4456 ms; archive 32679 ms |

## Hot-path timings

| Operation | p50 ms | p95 ms | mean ms | min ms | iterations |
|---|---:|---:|---:|---:|---:|
| compileContext (focused block + 8 tool results) | 745.807 | 829.995 | 681.568 | 519.166 | 8 |
| memory.list (project active, limit 40) | 0.909 | 1.507 | 0.994 | 0.86 | 16 |
| memory.list (project active, limit 500; candidate scan) | 8.952 | 14.692 | 9.858 | 8.503 | 8 |
| retrieval.autoRetrieve (focused query + file) | 558.304 | 927.208 | 554.739 | 401.895 | 8 |
| memory.search (FTS5 billing ledger invoice export) | 134.183 | 141.828 | 134.327 | 128.268 | 8 |
| archive.searchHistory marker (FTS5, limit 10) | 1.637 | 1.848 | 1.646 | 1.483 | 8 |
| archive.searchHistory broad (FTS5, limit 10) | 1711.834 | 1842.4 | 1492.627 | 1181.169 | 8 |
| archive.getToolOutput (20 KB) | 0.13 | 0.157 | 0.131 | 0.116 | 16 |
| cold-start state check (3 project lookups) | 0.106 | 0.14 | 0.113 | 0.102 | 32 |

## Query plans (project-scoped lookups)

```text
archived_messages project: SEARCH archived_messages USING COVERING INDEX idx_archived_messages_project (project_id=?)
tool_outputs project: SEARCH tool_outputs USING COVERING INDEX idx_tool_outputs_project (project_id=?)
memories project+status: SEARCH memories USING INDEX idx_memories_project_status_order (project_id=? AND status=?)
```

## Focused compile context details

The compile operation builds the focused memory block from 30,002 active records, selects the current task chain (billing/invoice/exports), and compresses 8 old tool results into archive notes. It includes the real retrieval/ranking and FTS5 work, not a mocked selector.

Limits: single-machine timings; SQLite stays synchronous, no concurrency, no cold OS cache control; `chars/4` token estimates; results depend on CPU/disk and dataset shape. The benchmark is intended to catch order-of-magnitude regressions and verify index usage, not to promise production latency SLOs.
