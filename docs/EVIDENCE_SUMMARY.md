# Evidence summary: rejected-request recovery

This page collects the raw evidence behind the "0 provider rejections" claim so nothing rests on a single unqualified number. It is a summary, not an independent replication.

## OpenCode (`superagent-opencode`)

**Test:** `archive-recall` — three ~12 KB log reads, files deleted, recover the `SHIPMENT LOT` code from the oldest output via `history`. Local benchmark proxy rejects requests over **42,000 message chars** with `400 context_length_exceeded`.

| Run | Config | Baseline | SuperAgent | Raw evidence |
|---|---|---|---|---|
| 2026-12-31 | current defaults | **1/4** — aborted turn 2, request 43,310 > 42,000 chars | **4/4**, **0 rejections**, peak 27,057 chars | [`results-real-api-archive-recall-2026-12-31.json`](../benchmark/results-real-api-archive-recall-2026-12-31.json) |
| 2026-12-23 rep2 | raised history caps* | **2/4** — aborted turn 3, request 46,648 > 42,000 chars | **4/4**, 0 rejections, peak 36,286 chars | [`results-real-api-archive-recall-rep2.json`](../benchmark/results-real-api-archive-recall-rep2.json) |
| 2026-12-23 rep3 | raised history caps* | **1/4** — aborted turn 2, request 43,538 > 42,000 chars | **4/4**, 0 rejections, peak 35,988 chars | [`results-real-api-archive-recall-rep3.json`](../benchmark/results-real-api-archive-recall-rep3.json) |
| 2026-12-23 rep4 | raised history caps* | **1/4** — aborted turn 2, request 43,637 > 42,000 chars | **4/4**, 0 rejections, peak 35,973 chars | [`results-real-api-archive-recall-rep4.json`](../benchmark/results-real-api-archive-recall-rep4.json) |

\* The three Dec 23 repeats came from a paid experiment that raised `history` response caps to 16k/12k; that change did not lower total tokens, so the shipped defaults were reverted to 8k/6k. They are useful as additional runs showing the baseline provider rejection and the plugin's lossless recovery, but they are not a same-config replication of the 2026-12-31 run.

**Totals:** across these 4 paid runs, baseline completed all 4 checks in **0/4** runs (provider rejected with `400 context_length_exceeded` in every run); SuperAgent completed **4/4 checks in all 4 runs** and recovered the deleted detail.

See [`BENCHMARK_REJECTION_RECOVERY.md`](BENCHMARK_REJECTION_RECOVERY.md) and [`BENCHMARK_REAL_API.md`](BENCHMARK_REAL_API.md) for methodology and full caveats.

## DeepSeek Harness (`superagent-dsh`)

**Test:** DSH 0.4.0-rc.2 headless + real `deepseek-v4.1-flash-1214`; three ~26 KB log reads, files deleted, recover the `SHIPMENT LOT` code via `history`. Simulated 42,000-char cap.

| Run | Baseline (stock DSH, native overflow recovery) | SuperAgent-DSH | Raw evidence |
|---|---|---|---|
| 2027-01-01 | **3/4**, **2 provider rejections**, peak 62,269 chars; could not recover the deleted detail | **4/4**, **0 rejections**, peak 32,948 chars; recovered `RED-9042` via `history` | [`results-dsh-rejection-recovery.json`](../benchmark/results-dsh-rejection-recovery.json) |

**Additional DSH run status (2027-01-02):** attempted a second run; the provider returned `402 insufficient_balance` (`first_recharge_required`) before any turn completed, so the failed result was removed and no token/accuracy claim is made from it. The reproducible script is [`benchmark/dsh-rejection-recovery.mjs`](../benchmark/dsh-rejection-recovery.mjs); a fresh provider key is required to add repeats.

See [`BENCHMARK_DSH_REJECTION_RECOVERY.md`](BENCHMARK_DSH_REJECTION_RECOVERY.md).

## OpenCode native-compaction A/B (related)

A separate fair A/B against OpenCode's built-in native compaction (summary LLM enabled): SuperAgent passed **4/4 fixed runs** vs native **2/4**, with **0 summary LLM calls**; on the clean pair prompt **−12.2%**, fresh prompt **−85.0%**, peak **−47.1%**, completion **+14.8%**. Raw evidence: [`results-real-api-compaction-vs-native-1.json`](../benchmark/results-real-api-compaction-vs-native-1.json), [`-2.json`](../benchmark/results-real-api-compaction-vs-native-2.json), [`BENCHMARK_NATIVE_COMPACTION.md`](BENCHMARK_NATIVE_COMPACTION.md).

## What is proven / what is not

**Proven in these tests:** under the simulated 42k-char request cap, SuperAgent finished and recovered the deleted detail where the stock harness aborted or failed to recover; the plugin produced zero provider rejections in the runs above; the archive is lossless and recall is deterministic.

**Not yet proven:** independent third-party replication; multi-provider coverage; long multi-hour real-repository sessions; a DSH repeat set (blocked by provider balance on 2027-01-02); absolute superiority over native compaction in every workload. Treat the numbers as reproducible evidence for this workload, not as a guarantee for every model or provider.
