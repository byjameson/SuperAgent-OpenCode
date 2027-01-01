# Evidence summary: rejected-request recovery

This page collects the raw evidence behind the "0 provider rejections" claim so nothing rests on a single unqualified number. It is a summary, not an independent replication.

**Provider note (2027-01-02):** new benchmark runs now default to **Vercel AI Gateway** (`https://ai-gateway.vercel.sh/v1`, model `deepseek/deepseek-v4.1-flash-1214`) and read the key from `opencode auth export` integration `vercel`. Earlier OpenDesign runs are kept below as historical evidence.

## OpenCode (`superagent-opencode`) — Vercel AI Gateway

**Test:** `archive-recall` — three ~12 KB log reads, files deleted, recover the `SHIPMENT LOT` code from the oldest output via `history`. Local benchmark proxy rejects requests over **42,000 message chars** with `400 context_length_exceeded`.

| Run | Baseline | SuperAgent | Raw evidence |
|---|---|---|---|
| 2027-01-01 Vercel #1 | **1/4** — aborted turn 2, request 43,684 > 42,000 chars | **4/4**, **0 rejections**, peak 25,665 chars | [`results-real-api-archive-recall-vercel-1.json`](../benchmark/results-real-api-archive-recall-vercel-1.json) |
| 2027-01-01 Vercel #2 | **2/4** — aborted turn 3, request 45,941 > 42,000 chars | **4/4**, **0 rejections**, peak 26,600 chars | [`results-real-api-archive-recall-vercel-2.json`](../benchmark/results-real-api-archive-recall-vercel-2.json) |

**Vercel totals:** baseline completed all 4 checks in **0/2** runs (provider 400 `context_length_exceeded` in both); SuperAgent completed **4/4 checks in 2/2** runs with zero provider rejections.

### Earlier OpenCode runs (OpenDesign Go)

| Run | Config | Baseline | SuperAgent | Raw evidence |
|---|---|---|---|---|
| 2026-12-31 | current defaults | **1/4** — aborted turn 2, request 43,310 > 42,000 chars | **4/4**, **0 rejections**, peak 27,057 chars | [`results-real-api-archive-recall-2026-12-31.json`](../benchmark/results-real-api-archive-recall-2026-12-31.json) |
| 2026-12-23 rep2 | raised history caps* | **2/4** — aborted turn 3, request 46,648 > 42,000 chars | **4/4**, 0 rejections, peak 36,286 chars | [`results-real-api-archive-recall-rep2.json`](../benchmark/results-real-api-archive-recall-rep2.json) |
| 2026-12-23 rep3 | raised history caps* | **1/4** — aborted turn 2, request 43,538 > 42,000 chars | **4/4**, 0 rejections, peak 35,988 chars | [`results-real-api-archive-recall-rep3.json`](../benchmark/results-real-api-archive-recall-rep3.json) |
| 2026-12-23 rep4 | raised history caps* | **1/4** — aborted turn 2, request 43,637 > 42,000 chars | **4/4**, 0 rejections, peak 35,973 chars | [`results-real-api-archive-recall-rep4.json`](../benchmark/results-real-api-archive-recall-rep4.json) |

\* The three Dec 23 repeats came from a paid experiment that raised `history` response caps to 16k/12k; that change did not lower total tokens, so the shipped defaults were reverted to 8k/6k.

**OpenCode grand total across both providers:** baseline completed all 4 checks in **0/6** runs; SuperAgent completed **4/4 checks in 6/6** runs.

See [`BENCHMARK_REJECTION_RECOVERY.md`](BENCHMARK_REJECTION_RECOVERY.md) and [`BENCHMARK_REAL_API.md`](BENCHMARK_REAL_API.md) for methodology and full caveats.

## DeepSeek Harness (`superagent-dsh`)

**Test:** DSH 0.4.0-rc.2 headless + real `deepseek-v4.1-flash-1214`; three ~26 KB log reads, files deleted, recover the `SHIPMENT LOT` code via `history`. Simulated 42,000-char cap.

### Vercel AI Gateway (current default)

| Run | Baseline (stock DSH, native overflow recovery) | SuperAgent-DSH | Raw evidence |
|---|---|---|---|
| 2027-01-01 Vercel #1 | **3/4**, **1 provider rejection** (62,139 > 42,000 chars), peak 62,139 chars | **4/4**, **0 rejections**, peak 30,398 chars | [`results-dsh-rejection-recovery-vercel-1.json`](../benchmark/results-dsh-rejection-recovery-vercel-1.json) |
| 2027-01-01 Vercel #2 | **3/4**, **1 provider rejection** (61,794 > 42,000 chars), peak 61,794 chars | **4/4**, **0 rejections**, peak 30,675 chars | [`results-dsh-rejection-recovery-vercel-2.json`](../benchmark/results-dsh-rejection-recovery-vercel-2.json) |

**Vercel totals:** baseline **0/2** full success (native overflow recovery completed 3 turns after its rejection, but could not recover the deleted detail); SuperAgent-DSH **2/2** full success, 0 rejections.

### Earlier DSH run (OpenDesign Go)

| Run | Baseline | SuperAgent-DSH | Raw evidence |
|---|---|---|---|
| 2027-01-01 | **3/4**, **2 provider rejections**, peak 62,269 chars; could not recover the deleted detail | **4/4**, **0 rejections**, peak 32,948 chars; recovered `RED-9042` via `history` | [`results-dsh-rejection-recovery.json`](../benchmark/results-dsh-rejection-recovery.json) |

**DSH grand total across both providers:** 3 runs — baseline **0/3** full success (7/15 checks overall, 4 total provider rejections); SuperAgent-DSH **3/3** full success (12/12 checks, 0 rejections).

A previous OpenDesign retry on 2027-01-02 hit `402 insufficient_balance` before any turn completed; that failed attempt was discarded and replaced by the Vercel runs above. The reproducible script is [`benchmark/dsh-rejection-recovery.mjs`](../benchmark/dsh-rejection-recovery.mjs), now defaulting to Vercel and reading the key from `opencode auth export`.

## OpenCode native-compaction A/B (related)

A separate fair A/B against OpenCode's built-in native compaction (summary LLM enabled): SuperAgent passed **4/4 fixed runs** vs native **2/4**, with **0 summary LLM calls**; on the clean pair prompt **−12.2%**, fresh prompt **−85.0%**, peak **−47.1%**, completion **+14.8%**. Raw evidence: [`results-real-api-compaction-vs-native-1.json`](../benchmark/results-real-api-compaction-vs-native-1.json), [`-2.json`](../benchmark/results-real-api-compaction-vs-native-2.json), [`BENCHMARK_NATIVE_COMPACTION.md`](BENCHMARK_NATIVE_COMPACTION.md).

## What is proven / what is not

**Proven in these tests:** under the simulated 42k-char request cap, SuperAgent finished and recovered the deleted detail where the stock harness aborted or failed to recover; the plugin produced zero provider rejections in all 9 runs above (6 OpenCode + 3 DSH); the archive is lossless and recall is deterministic.

**Not yet proven:** independent third-party replication; multi-provider model coverage beyond DeepSeek V4.1 Flash 1214 via two gateways; long multi-hour real-repository sessions; absolute superiority over native compaction in every workload. Treat the numbers as reproducible evidence for this workload, not as a guarantee for every model or provider.

## Reproduce

```sh
# OpenCode (default provider: vercel; key read from `opencode auth export`)
node benchmark/real-api-ab.mjs --auth-from-opencode --provider vercel \
  --tasks archive-recall --port 4400 \
  --out benchmark/results-real-api-archive-recall.json

# DSH (default provider: vercel; DSH_BIN required; key read from opencode auth export if VERCEL_API_KEY is not set)
DSH_BIN=<path-to-dsh-lib-bin.js> node benchmark/dsh-rejection-recovery.mjs
```
