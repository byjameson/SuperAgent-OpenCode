# Native compaction A/B: OpenCode built-in compaction vs SuperAgent (2027-01-01)

This benchmark answers the fair question raised on the rejected-request post: **does SuperAgent beat OpenCode's own built-in compaction, not just a baseline that crashes?** The rejected-request test (`docs/BENCHMARK_REJECTION_RECOVERY.md`) measures capability under a hard provider limit; this document measures the same recovery task when **OpenCode auto-compaction is enabled and the baseline actually uses its native summary LLM**.

## Setup

- Task: `compaction-recall` in `benchmark/real-api-ab.mjs`.
- Provider/model: OpenDesign Go `deepseek-v4.1-flash-1214` through OpenCode `v2.5.1`, `profile=cache-stable`, `taskSelection=focused`.
- Sandbox: `compaction.auto: true`, simulated `limit.context: 12000` tokens / `limit.output: 1000` tokens.
- Scenario: turn 1 reads a 400-line (~51 KB) `big.txt` whose line 100 contains `COMPACTION-CODE-7319`; the file is deleted after turn 1; turn 2 asks the model to recover that exact code from the compacted conversation or archive.
- Arms:
  - `baseline`: OpenCode without the plugin. Auto-compaction uses OpenCode's **native summary LLM** (additional aux requests).
  - `plugin`: SuperAgent v0.2.12. `compaction.replaceNative: true` — compaction summary is reconstructed deterministically from structured memory + archive refs, with **zero summary LLM requests**.
- Commands:
  - `npm run bench:real -- --auth-from-opencode --provider opendesign --tasks compaction-recall --port 4410 --out benchmark/results-real-api-compaction-vs-native-1.json`
  - `npm run bench:real -- --auth-from-opencode --provider opendesign --tasks compaction-recall --port 4411 --out benchmark/results-real-api-compaction-vs-native-2.json`

## Fresh runs (2027-01-01)

### Run 1 (`results-real-api-compaction-vs-native-1.json`)

| Arm | Main reqs | Aux reqs | Prompt tokens | Completion tokens | Cached prompt | Fresh prompt | Peak request chars | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| baseline (native compaction) | 13 | 2 (title + 1 native summary) | 90,937 | 4,881 | 75,136 | 15,801 | 21,405 | **1/2** (`turn2_exit_1`) |
| plugin | 4 | 1 (title only; **0 summary requests**) | 20,140 | 859 | 14,208 | 5,932 | 7,536 | **3/3** |
| **plugin vs baseline** | -9 | -1 | **-77.9%** | **-82.4%** | — | -62.5% | **-64.8%** | baseline failed recovery; plugin recovered `COMPACTION-CODE-7319` |

- The baseline made its native summary request and ran 13 main requests, but exited on turn 2 without recovering the code. There were **0 provider rejections** (`failedRequests=0`, `rejectedRequests=0`), so this is a native-compaction failure, not the 42k-char crash baseline.
- The plugin finished both turns in 4 main requests and recovered `COMPACTION-CODE-7319`; engine-recorded usage matched provider totals exactly (20,140 prompt / 859 completion / 14,208 cached / 5 requests).

### Run 2 (`results-real-api-compaction-vs-native-2.json`) — both arms complete

| Arm | Main reqs | Aux reqs | Prompt tokens | Completion tokens | Cached prompt | Fresh prompt | Peak request chars | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| baseline (native compaction) | 5 | 3 (title + 2 native summaries) | 36,650 | 1,571 | 21,760 | 14,890 | 20,368 | **2/2** |
| plugin | 6 | 1 (title only; **0 summary requests**) | 32,180 | 1,803 | 29,952 | 2,228 | 10,780 | **3/3** |
| **plugin vs baseline** | +1 | -2 | **-12.2%** | +14.8% | — | **-85.0%** | **-47.1%** | both recovered `COMPACTION-CODE-7319` |

- This is the clean same-task comparison: **both arms recovered the code**. The plugin made one more main request and used +14.8% completion tokens, but **-12.2% prompt**, **-47.1% peak request chars**, **-85.0% fresh prompt**, and **2 fewer summary LLM requests** (zero vs two).
- Total tokens (prompt + completion): baseline 38,221 vs plugin 33,983 (**-11.1%**).
- The plugin's `aux=1` is the async title request only; its checks include `plugin compaction made no summary LLM request (aux <= 1 title)`.

## Combined view with earlier fixed runs

The earlier `compaction-recall` fixed runs in `docs/BENCHMARK_REAL_API.md` used the same task and arms:

| Run | Baseline native compaction | Plugin | Prompt delta |
|---|---|---|---:|
| `results-real-api-compaction-recall.json` | 46 main + 3 aux (2 native summaries), 384,875 prompt, **2/2** | 5 main + 1 aux, 33,761 prompt, **3/3** | **-91.2%** |
| `results-real-api-compaction-recall-2.json` | 11 main + 2 aux (1 native summary), 81,923 prompt, **1/2** (`turn2_exit_1`) | 5 main + 1 aux, 34,175 prompt, **3/3** | **-58.3%** |
| Fresh run 1 (above) | 13 main + 2 aux (1 native summary), 90,937 prompt, **1/2** (`turn2_exit_1`) | 4 main + 1 aux, 20,140 prompt, **3/3** | **-77.9%** |
| Fresh run 2 (above) | 5 main + 3 aux (2 native summaries), 36,650 prompt, **2/2** | 6 main + 1 aux, 32,180 prompt, **3/3** | **-12.2%** |

Across these four fixed runs:

- **Plugin: 4/4 runs recovered the code (3/3 checks each), with zero summary LLM requests.**
- **Baseline native compaction: 2/4 runs recovered the code (2/2 checks); 2/4 exited on turn 2 after making a native summary request.**
- The baseline is not a crash-only strawman: when it works, it makes 1–2 native summary LLM requests and recovers the code; the plugin avoids those requests and recovers the code in every run.
- The token delta varies with the baseline draw (-12.2% to -91.2% prompt). The fair completed-pair comparison is fresh run 2 (both 2/2/3/3): prompt -12.2%, fresh -85.0%, peak -47.1%, completion +14.8%, main requests +1. On the large earlier completed pair (fixed run 1), prompt was -91.2% and completion -94.3%.

## Caveats

- Small synthetic task on one provider/model; two fresh runs plus the two earlier fixed runs (and one pre-fix attempt kept in `docs/BENCHMARK_REAL_API.md`).
- The 12,000-token context / 1,000-token output window is simulated in the sandbox, not a real provider limit.
- Baseline native compaction uses the same model as the main loop; its summary request count varies with OpenCode's compaction heuristics and the model draw.
- The plugin's token advantage is not absolute in every draw: fresh run 2 shows +10.2% main prompt / +14.8% completion because the plugin made 6 main requests vs baseline's 5. The consistent wins are **correctness (4/4 runs), zero summary LLM calls, lower peak request size in both fresh runs, and lower fresh prompt in both fresh runs**.
- Raw evidence: `benchmark/results-real-api-compaction-vs-native-1.json`, `benchmark/results-real-api-compaction-vs-native-2.json`, `benchmark/results-real-api-compaction-recall.json`, `benchmark/results-real-api-compaction-recall-2.json`.
