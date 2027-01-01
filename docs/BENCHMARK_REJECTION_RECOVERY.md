# Rejected-request recovery measurement (2026-12-31)

A controlled A/B re-run of the `archive-recall` capability task on a real model/provider, checking the claim: **requests that the provider rejects as too large complete when SuperAgent is enabled**.

> This is a capability test under a hard provider limit; the baseline aborts with a provider rejection. For the fair comparison against **OpenCode's own native compaction** (baseline auto-compaction with summary LLM calls enabled), see [`BENCHMARK_NATIVE_COMPACTION.md`](BENCHMARK_NATIVE_COMPACTION.md).

## Setup

- Command: `npm run bench:real -- --auth-from-opencode --provider opendesign --tasks archive-recall --port 4400 --out benchmark/results-real-api-archive-recall-2026-12-31.json`
- Provider/model: OpenDesign Go `deepseek-v4.1-flash-1214` through OpenCode `v2.5.1`, cache-stable profile, `taskSelection: focused`.
- Task: read three ~12 KB log files in turns 1–3 with the `read` tool, delete the files, then in turn 4 recover the shipment-lot code from the archived `log-a.txt` via `history`.
- Constraint: the local benchmark proxy rejects requests above **42,000 message characters** with HTTP 400 `context_length_exceeded` (simulated provider window; `limit.context: 16000`).
- Arms: `baseline` (no plugin) vs `plugin` (SuperAgent v0.2.4).

## Result

| Arm | Checks | Aborted | Provider rejection | Main/aux requests | Prompt tokens | Completion tokens | Cached tokens | Peak request chars |
|---|---|---|---|---|---|---|---|---|
| baseline | **1/4** | turn 2 (`turn2_exit_1`) | request n=4: `400 context_length_exceeded (43,310 > 42,000 message chars)` | 4 / 1 | 35,278 | 293 | 24,704 | 30,659 |
| plugin | **4/4** | no | **0** | 12 / 1 | 90,438 | 1,328 | 57,472 | 27,057 |

- Baseline completed turn 1 (`DONE_A`), then its second request was rejected and the run aborted; turns 2–4 never ran.
- Plugin completed all four turns (`DONE_A`, `DONE_B`, `DONE_C`, and recovered `RED-9042` from the lossless archive after the files were deleted), with 12 compressed requests and zero provider errors.
- Engine-recorded usage matched provider usage exactly: 90,438 prompt / 1,328 completion / 57,472 cached / 13 requests.

## Interpretation

- This is a **capability win under a constrained context window**: the plugin's request-time compression keeps the payload under the limit while the raw history stays lossless and retrievable.
- It is **not an efficiency claim**: the plugin used more prompt tokens than the baseline's aborted partial run (+156.4% prompt, +353.2% completion) because it completed all turns. The fair same-turn `archive-recall-fair` comparison in `docs/BENCHMARK_REAL_API.md` is the efficiency reference.
- The 42,000-char limit is simulated by the local proxy, not a real provider limit; single run on one provider/model. Raw evidence: `benchmark/results-real-api-archive-recall-2026-12-31.json`.

## Vercel AI Gateway repeat runs (2027-01-01)

The benchmark now defaults to **Vercel AI Gateway** (`https://ai-gateway.vercel.sh/v1`, model `deepseek/deepseek-v4.1-flash-1214`; key from `opencode auth export` integration `vercel` or `VERCEL_API_KEY`). Two fresh runs with the same task and simulated 42k-char cap:

| Run | Baseline | SuperAgent |
|---|---|---|
| Vercel #1 | 1/4 — aborted turn 2, `400 context_length_exceeded` (43,684 > 42,000) | **4/4**, 0 rejections, peak 25,665 chars |
| Vercel #2 | 2/4 — aborted turn 3, `400 context_length_exceeded` (45,941 > 42,000) | **4/4**, 0 rejections, peak 26,600 chars |

Raw evidence: `benchmark/results-real-api-archive-recall-vercel-1.json`, `-vercel-2.json`; combined multi-run summary: `docs/EVIDENCE_SUMMARY.md`.
