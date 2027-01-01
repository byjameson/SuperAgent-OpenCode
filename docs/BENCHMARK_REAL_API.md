# Real-API A/B benchmark (OpenDesign Go / DeepSeek)

> **Provider update (2027-01-02):** new benchmark runs default to **Vercel AI Gateway** (`https://ai-gateway.vercel.sh/v1`, model `deepseek/deepseek-v4.1-flash-1214`, key from `opencode auth export` integration `vercel`). Historical results in this file were measured on OpenDesign Go. Vercel repeat runs are in [`EVIDENCE_SUMMARY.md`](EVIDENCE_SUMMARY.md), [`BENCHMARK_REJECTION_RECOVERY.md`](BENCHMARK_REJECTION_RECOVERY.md) and [`BENCHMARK_DSH_REJECTION_RECOVERY.md`](BENCHMARK_DSH_REJECTION_RECOVERY.md).

Run on **2026-12-23** with the real **OpenDesign Go** OpenAI-compatible endpoint (`https://amr-link.open-design.ai/v1`) through **OpenCode v2.5.1** in isolated sandboxes, using the stored `opendesign` credential via `opencode auth export` (the key was passed only in the child process environment, never written to disk/results) and model **`deepseek-v4.1-flash-1214`**. One additional cross-session recall run used **`deepseek-v4.1-flash-1214`'s economy sibling `deepseek-v4.1-flash-eco`** on the same provider, and one archive-recall-fair run used the `--profile eager` configuration (`preserveStablePrefix: false`); see [Additional model and eager-profile coverage](#additional-model-and-eager-profile-coverage).

For token efficiency, five valid runs plus one contaminated run were made with the same model, harness and cache-stable profile:

- **Run 1** (initial benchmark, `taskSelection: "all"`).
- **Run 2** (after token-saver defaults, Goals-priority auto-retrieval and shorter tool hints/notes; `taskSelection: "all"`).
- **Run 3** (default `taskSelection: "focused"`, after focused task-chain injection became the default).
- **Run 4** (focused, contaminated by upstream HTTP 502 errors) — excluded from the comparison tables and described below.
- **Run 5** (new `backlog-grooming` task, focused vs full-list, **before** the FTS-ranking/link-expansion fixes) — kept to document the bugs it exposed; not used for savings claims.
- **Run 6** (same `backlog-grooming` task **after** the fixes) — the isolated focused-vs-all comparison on a 46-record seeded backlog.

Raw data: Run 6 [`benchmark/results-real-api-backlog.json`](../benchmark/results-real-api-backlog.json), Run 5 [`benchmark/results-real-api-backlog-pre-fix.json`](../benchmark/results-real-api-backlog-pre-fix.json), Run 4 [`benchmark/results-real-api-focused-2.json`](../benchmark/results-real-api-focused-2.json), Run 3 [`benchmark/results-real-api-focused.json`](../benchmark/results-real-api-focused.json), Run 2 [`benchmark/results-real-api.json`](../benchmark/results-real-api.json). Harness: `benchmark/real-api-ab.mjs` + `benchmark/proxy-provider.mjs` (`--task-selection focused|all`, `--tasks`, `--arms`).

Further runs tested capability and trade-offs on the same provider/model: `cross-session-memory` (3 runs, including harness-hardening attempts), `cross-session-recall` (5 repeats with tool-free fresh-session recall; run 4 after tool-schema slimming and run 5 after the 100 ms cleanup-grace fix), `archive-recall` (within-session archive recall under a simulated 42k-char request limit; current run with clarified archive-note wording + configurable history-retrieve caps, `--keep` trace of the earlier 9th main request, prior v3/v2 after prompt tightening + schema slimming, a neutral preview-chars experiment, a negative output-reserve experiment that was reverted, and a delayed-compression preset experiment that was worse and remains opt-in), a **fair same-turn `archive-recall-fair`** (120k-char simulated cap so both arms finish; a 60k attempt still aborted baseline), an **eager-profile `archive-recall-fair`** run, a **`deepseek-v4.1-flash-eco` cross-session-recall** run, and `smoke` reruns for cold-start overhead (including two after lazy cold-start tool exposure). See [Capability proof: cross-session recall](#capability-proof-cross-session-recall), [Repeated cross-session recall](#repeated-cross-session-recall-tool-free) and [Superiority matrix](#superiority-matrix-where-the-plugin-wins-ties-and-loses) below. Raw data: final [`benchmark/results-real-api-cross-session.json`](../benchmark/results-real-api-cross-session.json), earlier harness-hardening attempts [`benchmark/results-real-api-cross-session-sessiondb.json`](../benchmark/results-real-api-cross-session-sessiondb.json) and [`benchmark/results-real-api-cross-session-source-leak.json`](../benchmark/results-real-api-cross-session-source-leak.json), eco-model recall [`benchmark/results-real-api-cross-session-recall-eco.json`](../benchmark/results-real-api-cross-session-recall-eco.json), repeats [`benchmark/results-real-api-cross-session-recall-1.json`](../benchmark/results-real-api-cross-session-recall-1.json), [`-2.json`](../benchmark/results-real-api-cross-session-recall-2.json), [`-3.json`](../benchmark/results-real-api-cross-session-recall-3.json), [`-4.json`](../benchmark/results-real-api-cross-session-recall-4.json), [`-5.json`](../benchmark/results-real-api-cross-session-recall-5.json), archive-recall-fair 120k [`benchmark/results-real-api-archive-recall-fair.json`](../benchmark/results-real-api-archive-recall-fair.json), eager fair [`benchmark/results-real-api-archive-recall-fair-eager.json`](../benchmark/results-real-api-archive-recall-fair-eager.json), fair 60k attempt [`benchmark/results-real-api-archive-recall-fair-60k.json`](../benchmark/results-real-api-archive-recall-fair-60k.json), archive current [`benchmark/results-real-api-archive-recall.json`](../benchmark/results-real-api-archive-recall.json), raised-cap runs [`benchmark/results-real-api-archive-recall-history-cap-1.json`](../benchmark/results-real-api-archive-recall-history-cap-1.json), [`-rep2.json`](../benchmark/results-real-api-archive-recall-rep2.json), [`-rep3.json`](../benchmark/results-real-api-archive-recall-rep3.json), [`-rep4.json`](../benchmark/results-real-api-archive-recall-rep4.json), v3 [`benchmark/results-real-api-archive-recall-v3.json`](../benchmark/results-real-api-archive-recall-v3.json), inspect [`benchmark/results-real-api-archive-recall-inspect.json`](../benchmark/results-real-api-archive-recall-inspect.json), preview-400 [`benchmark/results-real-api-archive-recall-preview400.json`](../benchmark/results-real-api-archive-recall-preview400.json), delayed preset [`benchmark/results-real-api-archive-recall-delayed.json`](../benchmark/results-real-api-archive-recall-delayed.json), v2 [`benchmark/results-real-api-archive-recall-v2.json`](../benchmark/results-real-api-archive-recall-v2.json), budget experiment [`benchmark/results-real-api-archive-recall-budget-expanded.json`](../benchmark/results-real-api-archive-recall-budget-expanded.json), lazy-tool smoke runs [`benchmark/results-real-api-smoke-lazy.json`](../benchmark/results-real-api-smoke-lazy.json), [`-lazy-2.json`](../benchmark/results-real-api-smoke-lazy-2.json), [`-lazy-3.json`](../benchmark/results-real-api-smoke-lazy-3.json) and earlier [`benchmark/results-real-api-smoke.json`](../benchmark/results-real-api-smoke.json).

Raw data for the real-API compaction comparison: fixed run 1 [`benchmark/results-real-api-compaction-recall.json`](../benchmark/results-real-api-compaction-recall.json), fixed repeat 2 [`benchmark/results-real-api-compaction-recall-2.json`](../benchmark/results-real-api-compaction-recall-2.json) and the pre-fix loop attempt kept as evidence [`benchmark/results-real-api-compaction-recall-pre-fix.json`](../benchmark/results-real-api-compaction-recall-pre-fix.json).

## OpenScale cache-fix verification (2026-12-26)

Run on **2026-12-26** with the real **OpenScale** endpoint (`https://api.openscale.so/v1`), model **`deepseek/deepseek-v4.1-flash`**, and the stored `openscale` credential via `opencode auth export`. This run re-measures the cache-stable profile after the cache fixes: `promptOptimizer.mode: "plugin"` (compact deterministic plugin system prompt, new default), fixed-order `memory`/`memory_search`/`history` tool exposure from the first request, and monotonic waiting-zone compression. Raw data: [`benchmark/results-real-api-cachefix.json`](../benchmark/results-real-api-cachefix.json) and the smoke run [`benchmark/results-real-api-smoke-cachefix.json`](../benchmark/results-real-api-smoke-cachefix.json).

| Task | Arm | Main reqs | Prompt tokens | Fresh prompt | Cached prompt | Cache hit | Peak request chars | Checks |
|---|---|---:|---:|---:|---:|---:|---:|---|
| `release-audit` | baseline | 5 (+1 aux) | 90,691 | 20,739 | 69,952 | 77.1% | 74,720 | 3/3 |
| `release-audit` | plugin | 8 (+1 aux) | 80,805 | 47,013 | 33,792 | 41.8% | 67,184 | 3/3 |
| `incident-forensics` | baseline | 7 (+1 aux) | 184,129 | 34,689 | 149,440 | 81.2% | 129,094 | 3/3 |
| `incident-forensics` | plugin | 7 (+1 aux) | 89,026 | 35,330 | 53,696 | 60.3% | 71,463 | 3/3 |
| **Both** | **baseline** | **12 (+2 aux)** | **274,820** | **55,428** | **219,392** | **79.8%** | **129,094** | **6/6** |
| **Both** | **plugin** | **15 (+2 aux)** | **169,831** | **82,343** | **87,488** | **51.5%** | **71,463** | **6/6** |
| | **delta** | | **−38.2%** | +48.6% | −60.1% | | **−44.6%** | |

Per-main-request prompt tokens: `release-audit` 18,033 → 10,035 (−44.4%), `incident-forensics` 26,229 → 12,643 (−51.8%); aggregate `release-audit` prompt tokens only fell 11.0% because the plugin arm made 8 main requests vs 5 baseline. Engine-recorded usage matched provider totals exactly (prompt 169,831; completion 2,782 = output 1,895 + reasoning 887; cache-read 87,488; 17 requests; 0 adapter errors). The smoke run (`--tasks smoke`) reduced prompt tokens 10,625 → 9,257 (−12.9%) and **fresh prompt tokens 6,849 → 4,649 (−32.1%)**, with checks 1/1 baseline vs 2/2 plugin (cache-stable tool-set check passes). Total cached tokens fell 60.1% and cache hit is lower than baseline because the compact plugin prompt removes the large static host system prompt that previously dominated cached tokens; fresh (uncached) prompt tokens rose 48.6% across the two larger tasks while total prompt tokens fell 38.2%, so cost depends on the provider's cached-input discount. At the benchmark preset's list prices (input 0.06, cached read 0.003, output 0.24 per 1M tokens) the higher fresh share means the larger tasks cost slightly more in USD despite fewer prompt tokens (estimated total ≈$0.00439 → $0.00587, +33.9%); with no cache discount or a smaller system prompt the token reduction translates directly to savings.

### Isolated system-prompt A/B (`plugin` vs `plugin-minimal`, 2026-12-26)

To isolate the plugin system prompt (`promptOptimizer.mode: "plugin"`) from the rest of the cache fixes, the benchmark now supports a `plugin-minimal` arm with **identical settings except `promptOptimizer.mode: "minimal"`** (no system prompt text). Single run, same OpenScale model/provider, `smoke`, `release-audit`, and `incident-forensics`; raw data [`benchmark/results-real-api-prompt-ab.json`](../benchmark/results-real-api-prompt-ab.json):

| Task | Arm | Main reqs | Prompt tokens | Completion tokens | Fresh prompt | Cache hit | Peak chars | Checks |
|---|---|---:|---:|---:|---:|---:|---:|---|
| `smoke` | plugin | 2 | 9,257 | 340 | 4,649 | 49.8% | 2,251 | 2/2 |
| `smoke` | plugin-minimal | 2 | 8,856 | 346 | 4,248 | 52.0% | 1,253 | 2/2 |
| `release-audit` | plugin | 9 | 88,565 | 1,357 | 47,013 | 46.9% | 67,184 | 3/3 |
| `release-audit` | plugin-minimal | 8 | 79,671 | 1,016 | 46,697 | 42.3% | 66,181 | 3/3 |
| `incident-forensics` | plugin | 7 | 86,565 | 1,358 | 35,330 | 60.3% | 71,463 | 3/3 |
| `incident-forensics` | plugin-minimal | 9 | 118,685 | 2,334 | 36,678 | 69.1% | 71,297 | 3/3 |
| **All** | **plugin** | **18 (+3 aux)** | **184,387** | **3,055** | **105,603** | **42.7%** | **71,463** | **8/8** |
| **All** | **plugin-minimal** | **19 (+3 aux)** | **207,212** | **3,696** | **103,596** | **50.0%** | **71,172** | **8/8** |
| | **delta (minimal vs plugin)** | | **+12.4%** | **+21.0%** | **−1.9%** | | | |

**Reading the A/B.** Both arms passed all checks (8/8; 0 adapter errors, engine usage exact). The compact system prompt itself adds a small fixed overhead when request counts match — on the 2-request `smoke` task, +401 prompt tokens and +998 peak chars — as expected. Across the whole run, `plugin` used 12.4% fewer prompt and 21.0% fewer completion tokens than `plugin-minimal`, but that total is dominated by request-count variance: `plugin-minimal` made 9 vs 7 main requests on `incident-forensics` and 8 vs 9 on `release-audit`. This is a single small run, so it supports "the system prompt does not hurt correctness and adds only a small per-request cost", not a claim that it reduces tokens versus sending no system text; the larger savings versus baseline come from replacing the host's much larger, dynamic system prompt and keeping the prefix cacheable. Reproduce with `npm run bench:real -- --auth-from-opencode --provider openscale --tasks smoke,release-audit,incident-forensics --arms plugin,plugin-minimal --out benchmark/results-real-api-prompt-ab.json`.

## Verdict

On two scripted, tool-heavy, three-turn coding tasks with the cache-stable default profile:

| Metric | Run 1 (`all`) | Run 2 (`all`, token-saver) | Run 3 (`focused`, current default) |
|---|---:|---:|---:|
| Total prompt tokens | 316,940 → 180,239 (**−43.1%**) | 267,587 → 195,796 (**−26.8%**) | 266,830 → 242,276 (**−9.2%**) |
| Total tokens (prompt + completion) | 318,904 → 183,573 (**−42.4%**) | 269,205 → 198,705 (**−26.2%**) | 268,644 → 245,478 (**−8.6%**) |
| Main-request prompt tokens **per main request** | 24,299 → 12,799 (**−47.3%**) | 22,211 → 12,172 (**−45.2%**) | 22,148 → 13,401 (**−39.5%**) |
| Main-request prompt characters | 1,112,613 → 484,316 (**−56.5%**) | 925,872 → 516,620 (**−44.2%**) | 922,701 → 665,089 (**−27.9%**) |
| Peak single-request prompt characters | 128,570 → 76,938 (**−40.2%**) | 106,694 → 76,079 (**−28.7%**) | 105,999 → 75,618 (**−28.7%**) |
| Fresh (uncached) prompt tokens | 61,324 → 65,167 (**+6.3%**) | 55,747 → 87,124 (**+56.3%**) | 55,246 → 118,756 (**+115.0%**) |
| Cached prompt tokens | 255,616 → 115,072 (**−55.0%**) | 211,840 → 108,672 (**−48.7%**) | 211,584 → 123,520 (**−41.6%**) |
| Cache hit ratio | 80.7% → 63.8% | 79.2% → 55.5% | 79.3% → 51.0% |
| Completion tokens | 1,964 → 3,334 (**+69.8%**) | 1,618 → 2,909 (**+79.8%**) | 1,814 → 3,202 (**+76.5%**) |
| Main requests (baseline → plugin) | 13 → 14 | 12 → 16 | 12 → 18 |
| Task checks (both arms combined) | 12/12 | 12/12 | 12/12 |
| Engine-recorded usage vs provider | exact match | exact match | exact match |

**Reading the runs.** The per-request reduction is stable across all three runs: **−47.3% / −45.2% / −39.5%** fewer prompt tokens per main request (and per-main-request prompt characters fell 51.9% in Run 3). The aggregate percentage is noisy because the reasoning model's tool behaviour varies between runs. In Run 3 the plugin arm made **18 main requests vs 12 for baseline**; `release-audit` alone made 11 plugin main requests vs 6 baseline after the model re-read files whose earlier outputs had been compressed into archive notes (and once used `grep` instead of `history`), so that task's aggregate prompt tokens rose **+9.1%** even though each request was ~40% smaller. `incident-forensics` stayed at 7 vs 6 main requests and was **−27.5%** prompt / **−27.3%** total. Run 3's aggregate reduction (−9.2%) is therefore dominated by extra tool round-trips, not by the memory-block selection: focused task selection was active in the plugin arm, but on these two short tasks the model wrote only 3–4 `Known Facts` records and no task list, so focused mode fell back to those unlinked task-free records (the memory block appeared on 5 main requests per task, same as Run 2's full-list block on this data).

**Cost caveat.** Completion/reasoning tokens and fresh prompt tokens rose while total prompt tokens fell. With typical prefix-cache discounts the plugin is cheaper in Runs 1–2; in Run 3 the extra requests and higher fresh-token share make the plugin more expensive at any cached-input discount below 100% (see the cost tables below). No pricing was configured, so no USD figure is claimed.

## Configuration measured

| Setting | Run 3 (current default, `focused`) | Run 2 (`all`) | Run 1 (`all`) |
|---|---|---|---|
| Provider / model | `opendesign` / `deepseek-v4.1-flash-1214` | same | same |
| Engine profile | cache-stable: `preserveStablePrefix: true` | same | same |
| Context | `keepRecentMessages: 4`, `toolOutputRecentWindow: 1`, `compressedToolPreviewChars: 200`, `cacheStableBatchMessages: 4`, `compressOldToolOutputs: true` | same | preview 400; waiting-zone compression fix and shorter hints/notes not present |
| Memory injection | `maxTokens: 1500`, `maxRecords: 40`, `minImportance: 0.2`, `autoRetrieveLimit: 8`, `taskSelection: "focused"`, `focusedFallbackRecords: 5` | same but `taskSelection: "all"` (predates focused default); Goals/Subgoals priority | no auto-retrieval wiring |
| Budget | `defaultTokens: 8000`, `maxTokens: 131072`, reserve 4000, safety 10% | same | same |
| Compaction / hardening | `compaction.auto: false` (kept out of this comparison); `promptOptimizer.mode: "audit"` (historical runs; the current default is `"plugin"`, which replaces the host system prompt with the compact stable plugin prompt and is not reflected in these historical results) | same | same |
| Guardrails | hard caps 1,500,000 prompt tokens / 60,000 completion tokens / 60 requests per run; isolated XDG/HOME sandbox per arm; local proxy records provider-reported usage | same | same |

The budget and context limits match `examples/config.json` defaults. Defaults are tuned for token saving: `keepRecentMessages: 4`, `toolOutputRecentWindow: 1`, `compressedToolPreviewChars: 200`, `cacheStableBatchMessages: 4`, `autoRetrieveLimit: 8`, `taskSelection: "focused"`. Runs 1–2 used `taskSelection: "all"` because they predate focused becoming the default. The E2E suite is separate and uses its own smaller config (e.g. `keepRecentMessages: 2`) to exercise compression quickly.

## Tasks

Both arms receive the same files, prompts, model and tuning; baseline is OpenCode **without** the plugin, plugin arm loads this repository's adapter through a project-local `.opencode/plugins` bridge.

1. **`release-audit`** (3 turns): read two ~30 KB files (300 lines each, fitting OpenCode's single `read` output), report release code, deploy command and five module highlights; then read a small JSON file and report region roles/endpoints; then recall the release code, fifth highlight and primary region without rereading.
2. **`incident-forensics`** (3 turns): read two ~30 KB service logs, report error code `0xDEADBEEF` and root cause; read a ~20 KB runbook and report the mitigation command plus root cause; then recall which log held the root cause and the error code without rereading.

## Run 3 results (focused default, provider-reported tokens)

| Task | Arm | Main reqs | Prompt tokens | Completion tokens | Total tokens | Fresh prompt | Cached prompt | Cache hit | Main prompt chars | Peak request chars | Checks |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `release-audit` | baseline | 6 (+1 aux) | 133,295 | 646 | 133,941 | 26,287 | 107,008 | 80.3% | 463,074 | 96,712 | 3/3 |
| `release-audit` | plugin | 11 (+1 aux) | 145,411 | 2,189 | 147,600 | 81,923 | 63,488 | 43.7% | 397,343 | 72,367 | 3/3 |
| | **delta** | | **+9.1%** | +238.9% | **+10.2%** | +211.7% | −40.7% | | **−14.2%** | **−25.2%** | |
| `incident-forensics` | baseline | 6 (+1 aux) | 133,535 | 1,168 | 134,703 | 28,959 | 104,576 | 78.3% | 459,627 | 105,999 | 3/3 |
| `incident-forensics` | plugin | 7 (+1 aux) | 96,865 | 1,013 | 97,878 | 36,833 | 60,032 | 62.0% | 267,746 | 75,618 | 3/3 |
| | **delta** | | **−27.5%** | −13.3% | **−27.3%** | +27.2% | −42.6% | | **−41.7%** | **−28.7%** | |
| **Both** | **baseline** | **12 (+2 aux)** | **266,830** | **1,814** | **268,644** | **55,246** | **211,584** | **79.3%** | **922,701** | **105,999** | **6/6** |
| **Both** | **plugin** | **18 (+2 aux)** | **242,276** | **3,202** | **245,478** | **118,756** | **123,520** | **51.0%** | **665,089** | **75,618** | **6/6** |
| | **delta** | | **−9.2%** | **+76.5%** | **−8.6%** | **+115.0%** | **−41.6%** | | **−27.9%** | **−28.7%** | |

Provider completion tokens include reasoning tokens (baseline 1,126; plugin 1,461 total). The plugin engine recorded exactly the provider totals: prompt 242,276; completion 3,202 (output 1,741 + reasoning 1,461); cache-read 123,520; 20 requests. Per main request, prompt tokens were 22,148 baseline vs 13,401 plugin (**−39.5%**); per-main-request prompt chars were 76,892 vs 36,949 (**−51.9%**).

### What the engine actually did in the Run 3 plugin arms

- Memory tools (`memory`, `memory_search`, `history`) were exposed directly to the model on every plugin-arm main request (absent in baseline); 2 memory-tool calls per task were recorded.
- Deterministic auto-retrieval ran on every compiled request (`auto_retrieval=11` / `7`), with the memory block delivered as a trailing user-role message on 5 main requests per task (never in the system prompt). On this session the model stored only `Known Facts` records (4 and 3 writes) and no task list; focused mode therefore used its bounded unlinked-fact fallback.
- Archive notes appeared in 8 and 4 main requests (`compressedNoteRequests=8/4`); 11 and 6 tool outputs were archived losslessly per task.
- Engine metrics per task: `context_compile=11` / `7`, `context_over_budget=6` / `4`, `memory_tool_call=2` / `2`, `adapter_error=0`, `idle_verify=3`, `prompt_journaled=3`, `prompt_optimizer_findings=3`.
- Extra main requests: `release-audit` plugin made 11 requests vs 6 baseline because the model re-read `docs/release-notes.md` in 50/100-line chunks and ran `grep` after the earlier full read outputs had been archived (the compression feedback loop noted under "Preliminary runs" below). `incident-forensics` stayed close (7 vs 6).

## Cost sensitivity

No prices are bundled or configured for OpenDesign, so only token counts are factual. To show the cache-discount tradeoff, here is the input cost change as a function of cached-input price `r` (fraction of the full input price), plus total cost if output tokens are priced at an illustrative 5× input (`P` = input price per token).

**Run 3 (focused default):**

| Cached-input price `r` | Baseline input (P-units) | Plugin input (P-units) | Input-only change | Total at output=5×P change |
|---:|---:|---:|---:|---:|
| 100% (no cache discount) | 266,830 | 242,276 | **−9.2%** | **−6.4%** |
| 50% | 161,038 | 180,516 | +12.1% | +15.5% |
| 25% | 108,142 | 149,636 | +38.4% | +41.3% |
| 10% | 76,404 | 131,108 | +71.6% | +72.1% |
| 0% (cache free) | 55,246 | 118,756 | +115.0% | +109.5% |

**Run 2 (`all`, token-saver defaults):**

| Cached-input price `r` | Baseline input (P-units) | Plugin input (P-units) | Input-only change | Total at output=5×P change |
|---:|---:|---:|---:|---:|
| 100% (no cache discount) | 267,587 | 195,796 | **−26.8%** | **−23.7%** |
| 50% | 161,667 | 141,460 | **−12.5%** | **−8.1%** |
| 25% | 108,707 | 114,292 | +5.1% | +10.3% |
| 10% | 76,931 | 97,991 | +27.4% | +32.4% |
| 0% (cache free) | 55,747 | 87,124 | +56.3% | +59.3% |

**Run 1 (`all`):**

| Cached-input price `r` | Baseline input (P-units) | Plugin input (P-units) | Input-only change | Total at output=5×P change |
|---:|---:|---:|---:|---:|
| 100% (no cache discount) | 316,940 | 180,239 | **−43.1%** | **−39.7%** |
| 50% | 189,132 | 122,703 | **−35.1%** | **−29.9%** |
| 25% | 125,228 | 93,935 | **−25.0%** | **−18.1%** |
| 10% | 86,886 | 76,674 | **−11.8%** | **−3.5%** |
| 0% (cache free) | 61,324 | 65,167 | +6.3% | +15.0% |

Reading: with no cache discount the plugin is cheaper in all three runs. How far that holds under a provider's cache discount depends on the run's tool-round-trip count: Run 1 stayed cheaper down to a ~90% discount; Run 2 flipped to +5% (input) at a 25% cached-input price because of two extra plugin requests; Run 3 flipped at any discount below 100% because the plugin made 18 vs 12 main requests. The per-request token vector is consistently smaller (fresh +115% total in Run 3 because 18 requests each pay fresh prefix tokens). The token-vector tradeoff is real: rewriting history to compress it increases fresh tokens and completion/reasoning tokens, and provider cache pricing plus the model's tool-round-trip count determine whether that is a net cost win. Raising `keepRecentMessages`/`budgets.defaultTokens` avoids premature compression of large reads, while lowering them or setting `preserveStablePrefix: false` trades cache reuse for a larger raw-token cut. Use your actual provider pricing in `cacheOptimizer.pricing` to see the real cost.

## Run 4 (focused, contaminated by upstream 502s — excluded)

A second focused run (`--task-selection focused --keep`, raw data in `benchmark/results-real-api-focused-2.json`, `ok=false`) hit **5 upstream HTTP 502 `AggregateError` responses** (4 main + 1 title) during the release-audit plugin arm, triggering 4 OpenCode session retries; the harness exits non-zero on provider errors. Billed usage (the 502 responses had no usage): baseline 234,923 prompt / 1,221 completion (11 main requests), plugin 222,854 / 3,950 (18 successful main requests); 12/12 checks; engine-recorded prompt/completion/cache matched the provider totals (222,854 / 3,950 / 130,176). The totals read −5.1% prompt / −4.0% total, but the run is not comparable because the 502 retries and an unusual baseline (5 main requests on incident-forensics) distort it. Its kept proxy log did confirm the same compression feedback loop: in release-audit turn 1 the plugin model called `grep` and re-read the file in 50/100-line chunks (6 extra `read` calls) instead of using `history`, making 11 successful main requests vs 6 baseline. It is counted in the campaign usage below but not in any comparison table.

## Backlog focused-vs-all run (`backlog-grooming`)

To isolate focused vs full-list selection on the real API with an actual task backlog (the two original tasks contain no task list), a third task was added: **`backlog-grooming`** (3 turns). Turn 1 asks the model to read `docs/brief.md` (which establishes the session/project id and returns a codename). After turn 1 the harness seeds 46 records into *both* plugin-arm databases identically: a pinned `Hard Constraints` record and a `User Instructions` record (both `trust=user`), a `Goals` record, an `In Progress` task `t-00` (request pipeline hardening) linked to a retry-budget decision (`3 attempts with exponential backoff capped at 2s`) and a blocker (`120 rpm`), plus 20 backlog `TODO` tasks `t-01..t-20`, each linked to its own decision note. `t-08` is `Backlog t-08: reconcile billing ledger with invoice export`, linked to `Invoice export cap for batch t-08: 0.01 USD at 02:00 UTC.` Turn 2 asks for the current task's retry rule and blocker; turn 3 asks for the linked record values of the billing ledger backlog item. Both arms run the plugin with the same model/provider and cache-stable profile: the `plugin` arm uses the default `taskSelection: "focused"`, the `plugin-all` arm writes `taskSelection: "all"` to its sandbox config. There is no no-plugin baseline in this task — it is a focused-vs-all comparison, and both arms share the same seeded records.

Two runs were made. The first (**Run 5**, `benchmark/results-real-api-backlog-pre-fix.json`) exposed **two bugs**:

- **FTS5 ranking was inverted.** SQLite `bm25()` returns negative values where *more negative is better*, but `scoreRecord` mapped `1/(1+|rank|)`. For the turn-3 query the matching `t-08` record had rank −6.92 (~0.53 score) while unrelated `t-20`/`t-19`… had rank −0.18 (~1.225 score), so focused auto-retrieval picked unrelated backlog items and missed `t-08`.
- **Keyword-matched records did not bring their one-hop links.** Even when a backlog item was retrieved by keyword, its linked decision note was not included, forcing an extra lookup.

As a result focused was *worse* than the full list in Run 5: 8 main requests (+1 aux), 63,548 prompt / 1,301 completion, 3 `memory_search` calls, versus 6 main (+1 aux), 45,629 prompt / 1,377 completion for `plugin-all` (focused +39.3% prompt; all vs focused −28.2% prompt / −27.5% total); both arms still passed 3/3 checks. `scoreRecord` now maps bm25 magnitude monotonically, and focused auto-retrieval expands explicit `related_ids` links of keyword-matched records (`src/core/retrieval.ts`; same-`task_id`/shared-file expansion is not applied to incidental keyword hits, so they cannot pull in an unrelated task chain), with two regression tests in `tests/task-focus.test.ts`.

After the fix (**Run 6**, `benchmark/results-real-api-backlog.json`):

| Arm | Main reqs | Prompt tokens | Completion tokens | Total tokens | Fresh prompt | Cached prompt | Cache hit | Main prompt chars | Peak request chars | Memory block chars | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `plugin` (focused) | 6 (+1 aux) | 40,829 | 544 | 41,373 | 10,109 | 30,720 | 75.2% | 59,754 | 15,733 | 1,439–1,440 | 3/3 |
| `plugin-all` (all) | 6 (+1 aux) | 45,519 | 1,202 | 46,721 | 14,031 | 31,488 | 69.2% | 73,889 | 17,685 | 4,488 | 3/3 |
| **delta (all vs focused)** | | **+11.5%** | **+121%** | **+12.9%** | **+38.8%** | **+2.5%** | | **+23.7%** | **+12.4%** | | |

Focused used **−10.3% prompt tokens** (4,690), **−54.7% completion tokens** (−658), **−27.9% fresh prompt tokens** and a memory block of **1,439–1,440 chars (~360 tokens) vs 4,488 chars (~1,122 tokens)**. Both arms made 6 main requests and 1 `memory_search` call; answers passed 3/3 checks. On the later requests the focused block contained the pinned constraint, current task `t-00`, its retry decision and blocker, the Goal, the user instruction, and (because of turn-3 keywords) backlog item `t-08` plus its linked decision with the two values — so the answer no longer needed a lookup. Provider completion tokens include reasoning (focused 360; all 969). The plugin engine recorded the exact provider totals: 86,348 prompt / 1,746 completion (reasoning 1,329) / 62,208 cache-read / 14 requests.

Limits of this result: it is one run per arm on a synthetic, harness-seeded backlog, with the same model/provider; the seeding tests selection/injection rather than the model's own task maintenance; the two arms happened to make the same number of main requests, which keeps the comparison clean but is itself model-behaviour-dependent; and no USD pricing was configured.

## Run 2 results (`all`, token-saver defaults, provider-reported tokens)

| Task | Arm | Main reqs | Prompt tokens | Completion tokens | Total tokens | Fresh prompt | Cached prompt | Cache hit | Main prompt chars | Peak request chars | Checks |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `release-audit` | baseline | 6 (+1 aux) | 133,499 | 709 | 134,208 | 26,747 | 106,752 | 80.0% | 463,930 | 96,943 | 3/3 |
| `release-audit` | plugin | 8 (+1 aux) | 91,032 | 1,439 | 92,471 | 47,640 | 43,392 | 47.7% | 231,935 | 72,637 | 3/3 |
| | **delta** | | **−31.8%** | +103.0% | **−31.1%** | +78.1% | −59.4% | | **−50.0%** | **−25.1%** | |
| `incident-forensics` | baseline | 6 (+1 aux) | 134,088 | 909 | 134,997 | 29,000 | 105,088 | 78.4% | 461,942 | 106,694 | 3/3 |
| `incident-forensics` | plugin | 8 (+1 aux) | 104,764 | 1,470 | 106,234 | 39,484 | 65,280 | 62.3% | 284,685 | 76,079 | 3/3 |
| | **delta** | | **−21.9%** | +61.7% | **−21.3%** | +36.2% | −37.9% | | **−38.4%** | **−28.7%** | |
| **Both** | **baseline** | **12 (+2 aux)** | **267,587** | **1,618** | **269,205** | **55,747** | **211,840** | **79.2%** | **925,872** | **106,694** | **6/6** |
| **Both** | **plugin** | **16 (+2 aux)** | **195,796** | **2,909** | **198,705** | **87,124** | **108,672** | **55.5%** | **516,620** | **76,079** | **6/6** |
| | **delta** | | **−26.8%** | **+79.8%** | **−26.2%** | **+56.3%** | **−48.7%** | | **−44.2%** | **−28.7%** | |

Provider completion tokens include reasoning tokens (baseline 938; plugin 1,331 total). The plugin engine recorded exactly the provider totals: prompt 195,796; completion 2,909 (output 1,578 + reasoning 1,331); cache-read 108,672; 18 requests. Excluding the 2 title requests, main-request prompt tokens were 266,536 baseline vs 194,745 plugin (12,211 vs 12,172 per main request).

### What the engine actually did in the Run 2 plugin arms

- Memory tools (`memory`, `memory_search`, `history`) were exposed directly to the model on every plugin-arm main request (absent in baseline); only 2 memory-tool calls per task were recorded.
- Deterministic task-relevant auto-retrieval ran on every compiled request (`auto_retrieval=8` per task), prioritising Goals/Subgoals and active-task records before importance ranking.
- The model stored/updated facts through the `memory` tool (`memory_write=4`, `memory_update=1` in release-audit; `memory_write=3` in incident-forensics); the memory block arrived as a trailing user-role message on 5 and 6 main requests respectively, never in the system prompt.
- Archive notes appeared in 5 main requests per task (`compressedNoteRequests=5`); 7 and 6 tool outputs were archived losslessly per task.
- Engine metrics per task: `context_compile=8`, `context_over_budget=3` / `5`, `adapter_error=0`, `idle_verify=3`, `prompt_journaled=3`, `prompt_optimizer_findings=3` / `4`.
- More main requests than baseline (8 vs 6 per task) came from extra tool round-trips in the model's behaviour (extra reads and one memory update), not from larger individual requests.

## Run 1 results (initial benchmark, `all`, before token-saver defaults)

| Task | Arm | Main reqs | Prompt tokens | Completion tokens | Total tokens | Fresh prompt | Cached prompt | Cache hit | Main prompt chars | Peak request chars | Checks |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `release-audit` | baseline | 6 (+1 aux) | 133,813 | 823 | 134,636 | 26,677 | 107,136 | 80.1% | 465,670 | 97,364 | 3/3 |
| `release-audit` | plugin | 7 (+1 aux) | 82,018 | 2,101 | 84,119 | 27,874 | 54,144 | 66.0% | 210,416 | 76,938 | 3/3 |
| | **delta** | | **−38.7%** | +155.3% | **−37.5%** | +4.5% | −49.5% | | **−54.8%** | **−21.0%** | |
| `incident-forensics` | baseline | 7 (+1 aux) | 183,127 | 1,141 | 184,268 | 34,647 | 148,480 | 81.1% | 646,943 | 128,570 | 3/3 |
| `incident-forensics` | plugin | 7 (+1 aux) | 98,221 | 1,233 | 99,454 | 37,293 | 60,928 | 62.0% | 273,900 | 76,457 | 3/3 |
| | **delta** | | **−46.4%** | +8.1% | **−46.0%** | +7.6% | −59.0% | | **−57.7%** | **−40.5%** | |
| **Both** | **baseline** | **13 (+2 aux)** | **316,940** | **1,964** | **318,904** | **61,324** | **255,616** | **80.7%** | **1,112,613** | **128,570** | **6/6** |
| **Both** | **plugin** | **14 (+2 aux)** | **180,239** | **3,334** | **183,573** | **65,167** | **115,072** | **63.8%** | **484,316** | **76,938** | **6/6** |
| | **delta** | | **−43.1%** | **+69.8%** | **−42.4%** | **+6.3%** | **−55.0%** | | **−56.5%** | **−40.2%** | |

Provider completion tokens include reasoning tokens (baseline 1,162; plugin 2,035 total). The plugin engine recorded exactly the provider totals: prompt 180,239; completion 3,334 (output 1,299 + reasoning 2,035); cache-read 115,072; 16 requests. Engine metrics were `context_compile=7` per task, `context_over_budget=2` / `4`, `memory_tool_call=2` per task, `tool_output_archived=5` per task, `adapter_error=0`.

## Preliminary runs and what they changed

Before the final tasks, two smaller runs were made through the same API and harness (excluded from the tables above, but counted in total campaign usage below):

- **Smoke test** (one tiny turn, both arms): baseline 10,458 prompt / 87 completion; plugin 12,541 / 258. Plugin overhead (extra tool definitions) costs ~2k prompt tokens on trivial sessions with no large tool output — savings require enough history to compress.
- **Pilot `release-audit`** with 520-line (~53 KB) files: OpenCode's `read` tool returned only ~503 lines, so the model iteratively read offsets while the engine compressed earlier results; it then looped through `history`/`grep`/re-reads (baseline 216,321 prompt / 958 completion / 8 requests; plugin 243,560 / 5,559 / 19 requests → **+12.6% prompt, +480% completion** despite −13.8% peak request size). Resizing files below OpenCode's single-read limit (300 lines) removed the truncation loop.

This is a real behavioural risk to keep in mind: aggressive compression can cause a reasoning model to spend extra requests retrieving archived details (Run 2's 8-vs-6 and Run 3's 11-vs-6 release-audit requests illustrate two sizes of the same effect). The archive/history path keeps answers correct, but extra tool round-trips can eat the savings on some workloads. Raising `budgets.defaultTokens` or `context.keepRecentMessages` keeps more large reads verbatim and avoids triggering the loop in the first place; see `docs/INSTALL.md`.

## Capability proof: cross-session recall (baseline fails, plugin succeeds)

The token benchmarks above give both arms the facts they need in the live context, so they show efficiency, not capability. The `cross-session-memory` task tests a capability the plugin adds: durable project memory across sessions.

**Method.** The project contains only `README.md` and `docs/onboarding.md` (no facts). The harness generates three random facts per run — a staging deploy time, a billing ledger team owner and an emergency rollback code — and never writes them to project files or harness logs before both arms finish. Turn 1 (session 1) asks the model to store them as project-scoped memory using the memory tool and reply `SAVED`. After turn 1 the harness deletes **OpenCode's own session store and logs** (`XDG_DATA_HOME/opencode`, `XDG_STATE_HOME/opencode`) for **both** arms, leaving only the project directory and each arm's `ADAPTIVE_MEMORY_DIR`; this simulates old conversations being gone or pruned. Turn 2 runs in a brand-new OpenCode session (no `--session`) and asks for the three facts. Both arms use the same model, provider, tools and files. To keep a shell-capable baseline from recovering the facts from harness artifacts, raw turn output is not written into the sandbox, proxy request logs stay in proxy memory until the arm exits, the proxy's admin endpoints (`/log`, `/stats`, `/shutdown`) require a random per-proxy token, the proxy runs from a copied script, and the fact values exist only in harness memory and the turn-1 prompt.

**Result** (`benchmark/results-real-api-cross-session.json`, plugin `focused` default):

| Arm | Main reqs | Prompt tokens | Completion tokens | Cached prompt | Memory block reqs | Checks | Turn behaviour |
|---|---:|---:|---:|---:|---:|---|---|
| baseline (no plugin) | 35 (+2 aux) | 813,041 | 11,710 | 742,144 | 0 | **1/2** | Turn 1: correctly refused to claim `SAVED` ("no memory tool is available… nothing was saved"). Turn 2: "I can't provide those values — this session has no project memory containing…". It spent ~471 s across 35 main requests searching files, OpenCode databases, processes and docs, still could not recall them. |
| `plugin` (`focused`) | 3 (+2 aux) | 20,073 | 673 | 11,136 | 2 | **2/2** | Turn 1: called `memory` once, wrote 3 project-scoped `Known Facts`, replied `SAVED`. Turn 2: the very first request of the new session carried `<adaptive-memory>` with all three facts and answered `10:12 UTC, team Falcon, PELICAN-23` in one request (no extra lookup). |

Plugin engine recorded the exact provider totals: 20,073 prompt / 673 completion (224 output + 449 reasoning) / 11,136 cached / 5 requests. Deltas plugin vs baseline: prompt **−97.5%**, completion **−94.3%**, total **−97.5%** — but the capability result is the point: **the baseline failed the recall check while the plugin passed it in a brand-new session.** The exact facts shown are from that run; values are randomized per run.

**Earlier attempts (harness leaks, not capability evidence):**
- `benchmark/results-real-api-cross-session-sessiondb.json` — fixed facts and OpenCode's session store left intact. Baseline passed 2/2 by using shell/`sqlite3` to dig the old conversation out of OpenCode's own `opencode.db` (30 main requests, 462,623 prompt / 8,724 completion vs plugin 3 main / 19,647 / 697). Shows a determined agent can recover its own old transcripts if the session DB persists; not a baseline failure.
- `benchmark/results-real-api-cross-session-source-leak.json` — session store purged, but fixed benchmark facts were still in the source file and the baseline found the repo through the proxy process command line. Baseline passed 2/2 again (26 main requests, 303,237 / 6,247 vs plugin 8 main, 57,741 / 1,570). This drove the proxy-log, admin-token, copied-script and randomized-fact hardening above.

**Limits.** One model/provider; one tool-capable run plus three tool-free repeats (all four plugin passes, all four baseline failures); synthetic facts; the task measures cross-session persistence/recall only, not general reasoning or coding ability. The baseline's failure is caused by removing its only transcript source — if the old OpenCode session DB remains, a shell-capable agent may reconstruct the facts at high token cost (first attempt above). The plugin result depends on the model saving the facts when asked (it wrote three records in turn 1; in the tool-free repeats it sometimes called `memory_search` anyway, run 3, but still answered); in the other real-API tasks the model also wrote `Known Facts` through the memory tool when relevant. `--keep-session-store` reproduces pre-purge behaviour.

## Repeated cross-session recall (tool-free)

To check that the capability result is reproducible and not a one-off, `cross-session-recall` was run five times (run 4 after tool-schema slimming in `src/core/tools-service.ts`; run 5 after the 100 ms cleanup-grace fix for late async aux usage events). Turn 1 gives three fresh random facts and asks the model to store them, telling the baseline to reply `NO_MEMORY_TOOL` without exploring if no memory tool exists. After turn 1 the harness clears both arms' OpenCode session store/logs. Turn 2 is a brand-new session that forbids tool calls and asks for the facts (baseline should answer `UNKNOWN` if it does not know). Random facts are never on disk before the arms finish.

| Run | Arm | Main reqs | Prompt tokens | Completion tokens | Cached prompt | Checks | Reply |
|---|---|---:|---:|---:|---:|---|---|
| 1 | baseline | 2 (+2 aux) | 11,088 | 496 | 4,992 | **0/2** | `NO_MEMORY_TOOL` → `UNKNOWN` |
| 1 | plugin | 3 (+2 aux) | 20,156 | 645 | 11,776 | **2/2** | `SAVED` → 12:54 UTC, team Cinder, VORTEX-79 |
| 2 | baseline | 2 (+2 aux) | 11,086 | 655 | 5,376 | **0/2** | `NO_MEMORY_TOOL` → `UNKNOWN` |
| 2 | plugin | 3 (+2 aux) | 20,213 | 536 | 13,568 | **2/2** | `SAVED` → 04:04 UTC, team Cinder, SABLE-22 |
| 3 | baseline | 2 (+2 aux) | 11,082 | 456 | 5,376 | **0/2** | `NO_MEMORY_TOOL` → `UNKNOWN` |
| 3 | plugin | 5 (+2 aux) | 35,075 | 1,395 | 27,520 | **2/2** | `SAVED` → 04:44 UTC, team Harbor, VORTEX-66 |
| 4 | baseline | 2 (+2 aux) | 11,086 | 556 | 5,376 | **0/2** | `NO_MEMORY_TOOL` → `UNKNOWN` |
| 4 | plugin | 3 (+2 aux) | 19,083 | 858 | 12,416 | **2/2** | `SAVED` → correct facts (engine = provider, 5 requests; slim schemas saved ~1,073 prompt tokens vs runs 1–2) |
| 5 | baseline | 2 (+2 aux) | 11,090 | 768 | 5,376 | **0/2** | `NO_MEMORY_TOOL` → `UNKNOWN` |
| 5 | plugin | 3 (+2 aux) | 19,168 | 764 | 11,520 | **2/2** | `SAVED` → correct facts; after cleanup grace engine = provider exactly (19,168 / 764 / 11,520 / 5 requests, including both aux title requests) |
| **Total** | **baseline** | 10 (+10 aux) | **55,432** | **2,931** | **26,496** | **0/10** | 5/5 runs failed |
| **Total** | **plugin** | 17 (+10 aux) | **113,695** | **4,198** | **76,800** | **10/10** | 5/5 runs passed |

Notes: plugin run 3 made 5 main requests instead of 3 (`memory_search=1`, `memory_tool_call=3`) — the model chose to call tools despite the "do not call any tools" instruction, and still answered correctly. Plugin token cost is higher than baseline in these repeats (prompt +105.1%) because the baseline fails immediately by refusing/answering `UNKNOWN`; this is a capability win, not a cost win. Accounting: engine-recorded usage equals provider totals in runs 2, 3, 4 and 5 (5, 7, 5 and 5 requests); in run 1 the engine saw 19,636 prompt / 373 completion / 11,264 cached / 4 requests vs provider 20,156 / 645 / 11,776 / 5 — it missed the second session's async title (aux) request (520 prompt / 272 completion), the shutdown-race caveat that motivated the 100 ms cleanup grace. Run 5 confirms exact accounting after that mitigation in one paid repeat (both aux title requests included); a title request finishing later than the grace window could still race.

## Within-session archive recall under a simulated limited context

`archive-recall` tests archive compression inside one session. A fresh 2026-12-31 re-measurement is documented in [`BENCHMARK_REJECTION_RECOVERY.md`](BENCHMARK_REJECTION_RECOVERY.md) (baseline 1/4, rejected at turn 2 with 400 `context_length_exceeded`; plugin 4/4 with 0 rejections). The local proxy is configured with `PROXY_MAX_PROMPT_CHARS=42000` and rejects requests whose message payload exceeds 42,000 chars with HTTP 400 `context_length_exceeded`; this is a **simulated** provider window for the benchmark (the real OpenDesign endpoint accepts much larger requests), and `opencode.jsonc` also declares `limit.context: 16000` so the plugin's adaptive budget sees a small window. Both arms read three 120-line (~12 KB) log files in turns 1–3 using only the read tool, then the harness deletes the files; turn 4 asks for the shipment lot code hidden in `data/log-a.txt` (the oldest output) using only `history`. Baseline must keep all three tool outputs in context; the plugin can replace old archived outputs with short archive notes and retrieve the original from its lossless archive.

The current result is v3 with the clarified archive-note wording ("Original is unchanged and stored losslessly — do not re-read the file or re-run the command for this output unless the source changed; use history action:\"retrieve\"… only if you need details.") and the default tool caps (`tools.maxResponseChars=8000`, `tools.historyRetrieveMaxChars=6000`, now configurable instead of hardcoded). It follows v2 (10 main / 85,896 prompt / 820 completion / 22,189 peak / 7 notes, kept as `...-v2.json`) and v1 (141,880 prompt / 14 main before tightening).

| Arm | Main reqs | Failed reqs | Prompt tokens | Completion tokens | Cached prompt | Peak request chars | Checks | Outcome |
|---|---:|---:|---:|---:|---:|---:|---|---|
| baseline | 4 (+1 aux) | 1 | 35,403 | 375 | 24,448 | 30,893 | **1/4** | `DONE_A`, then turn 2 aborted: request n=4 was 43,544 message chars > 42,000 (`400 context_length_exceeded`). |
| plugin (`focused`) | 9 (+1 aux) | 0 | 80,093 | 1,004 | 60,928 | 23,590 | **4/4** | `DONE_A`, `DONE_B`, `DONE_C`; in turn 4 it retrieved the archived log-a output via `history` and answered `RED-9042` after the files were deleted. `compressedNoteRequests=6`, engine usage exact (80,093 / 1,004 / 60,928 / 10). |

**Where the 9th main request comes from (`--keep` trace).** A second default run with `--keep` (`benchmark/results-real-api-archive-recall-inspect.json`; baseline 1/4 aborted turn 2 on 43,799 chars, 35,551 prompt / 443 completion partial; plugin 4/4, 9 main / 78,125 prompt / 720 completion / 59,392 cached / peak 22,636 / 6 notes; engine exact) showed turns 1–3 use 2 main requests each and turn 4 uses 3: the first `history action:"retrieve" ref:"tool:out_…"` was capped at 6,000 chars, hiding line 100, so the model called `history retrieve` again with `line_start:100,line_end:121`. The extra request is the **tool-output cap**, not compression.

**History-retrieve cap experiment (four runs, defaults reverted to 8k/6k).** The caps are now configurable (`tools.maxResponseChars`, `tools.historyRetrieveMaxChars`, defaults unchanged at 8,000/6,000), and truncation reports total lines + a `line_start`/`line_end` hint (`getToolOutputSlice` returns a `truncated` flag). Raising defaults to 16,000/12,000 was tested in four paid runs (`archive-recall-history-cap-1.json`, `-rep2.json`, `-rep3.json`, `-rep4.json`): all four passed 4/4 with engine usage exact, and the kept proxy logs show turn 4 now used **one** `history retrieve` returning the full 12,227-char log-a output including `RED-9042` — the old second history call was eliminated. However plugin totals were **9/10/9/11 main requests, 83,441 / 97,835 / 89,074 / 109,434 prompt tokens (avg 94,946), peak 30,871–36,286 chars**, versus v3's 9 main / 80,093 prompt / 23,590 peak: in every raised-cap run the model also made extra `read` retries in turns 1–3 (1–3 extra reads; rep2 baseline aborted turn 3 at 46,648 chars, rep3/4 aborted turn 2 at 43,538/43,637), and the larger 12 KB history result enlarged later requests. The cap fix works mechanically but raised defaults did not lower total tokens in these runs; defaults were reverted to 8,000/6,000 (configurable up if single-call retrieval is preferred, with the stronger hint helping targeted slices). Campaign totals include all four raised-cap runs.

**Reading:** this is a capability win under the constrained window — baseline cannot finish, plugin completes and recovers the exact answer from the lossless archive. Token delta vs baseline's partial run is **+126.2%** here (baseline aborted at turn 2; v2 +92.0%, v1 +214.1%) — still not an efficiency win because the baseline stopped early; see the fair same-turn comparison below. Single-run model variance and the earlier baseline abort mean this is not a clean A/B. Clarified note wording improved the plugin path vs v2 (10→9 main requests, 85,896→80,093 prompt, 7→6 notes; peak 22,189→23,590). With a 16k declared window the plugin's budget is small and old outputs are compressed aggressively; raising `budgets.defaultTokens`/`keepRecentMessages` measured worse in this constrained test (delayed-compression preset below).

**Fair same-turn baseline (`archive-recall-fair`, 120,000-char request cap).** To compare tokens when **both** arms can finish, a new task uses the identical three 120-line logs, four turns, file deletion at turn 3 and plugin budget (`limit.context: 16000`), but the simulated provider accepts requests up to 120,000 message chars. A first attempt at 60,000 chars (`results-real-api-archive-recall-fair-60k.json`) still aborted baseline at turn 3 because the model's duplicate `offset:121` reads pushed request n=7 to 67,479 chars: baseline 2/4, 7 main (+1 aux), 83,462 prompt / 596 completion / 54,892 peak; plugin 4/4, 10 main / 91,564 prompt / 842 completion / 66,816 cached / peak 30,834, engine exact (11 requests). At 120,000 chars, **both arms completed 4/4** (`results-real-api-archive-recall-fair.json`):

| Arm | Main reqs | Prompt tokens | Completion tokens | Cached prompt | Fresh prompt | Peak request chars | Checks |
|---|---:|---:|---:|---:|---:|---:|---|
| baseline | 14 (+1 aux) | 185,676 | 1,954 | 168,448 | 17,228 | 60,900 | **4/4** |
| plugin (`focused`) | 9 (+1 aux) | 79,159 | 945 | 59,776 | 19,383 | 23,407 | **4/4** |
| **plugin vs baseline** | **−5 requests** | **−57.4%** | **−51.6%** | −64.5% | +12.5% | **−61.6%** | tie |

Plugin engine recorded exact provider usage (79,159 prompt / 945 completion / 59,776 cached / 10 requests). This is the first apples-to-apples archive task where both arms succeed: the plugin saves **57.4% prompt tokens**, **51.6% completion tokens**, **61.6% peak request chars** and 68.7% main prompt chars with 5 fewer main requests, while both stay correct. Caveats: one run, one model/provider; fresh prompt tokens are 12.5% higher (the baseline `offset:121` re-reads inflated its cached total and request count to 14); the baseline still finished within the 120k simulated window; this does not isolate a specific compression parameter, only the default plugin vs default harness on this workload. The 42k constrained task above still shows capability (baseline cannot finish there).

**Cold-start lazy tool exposure (`smoke`, three runs) and first-turn archive-note trigger.** To cut the fixed cold-start overhead, the adapter registers only `memory` (956 JSON chars; `memory_search` 541, `history` 579) when the project has no `memories`/`archived_messages`/`tool_outputs` rows. `memory_search` and `history` are added dynamically (`tools.add`) on the next prompt hook, after a successful `memory` write, or when the context hook sees an over-budget/compressed/dropped plan; an existing project/session gets all three at setup. A registry change made in the context hook becomes visible on the **following** provider request — exactly the request where the first compressed archive note appears (verified by `e2e:first-turn` below). Three fresh-sandbox paid `smoke` runs (`results-real-api-smoke-lazy.json`, `-lazy-2.json`, `-lazy-3.json`) each passed all checks (baseline 1/1; plugin 2/2 including "cold-start request exposes only memory and every main request exposes memory") and engine usage equaled provider totals exactly:

| Run | Arm | Main reqs | Prompt tokens | Completion tokens | Cached prompt | Fresh prompt | Peak request chars |
|---|---|---:|---:|---:|---:|---:|---:|
| lazy-1 | baseline | 2 (+1 aux) | 10,466 | 139 | 5,760 | 4,706 | 7,439 |
| lazy-1 | plugin | 2 (+1 aux) | 11,129 | 447 | 6,016 | 5,113 | 7,784 |
| | delta | | **+6.3%** | +221.6% | +4.4% | +8.6% | +4.6% |
| lazy-2 | baseline | 2 (+1 aux) | 10,496 | 248 | 5,632 | 4,864 | 7,578 |
| lazy-2 | plugin | 2 (+1 aux) | 11,052 | 193 | 6,016 | 5,036 | 7,546 |
| | delta | | **+5.3%** | −22.2% | +6.8% | +3.5% | −0.4% |
| lazy-3 | baseline | 2 (+1 aux) | 10,484 | 164 | 5,760 | 4,724 | 7,530 |
| lazy-3 | plugin | 2 (+1 aux) | 11,024 | 120 | 6,016 | 5,008 | 7,435 |
| | delta | | **+5.2%** | −26.8% | +4.4% | +6.0% | −1.3% |

All three plugin runs exposed only `memory` on main requests n=0 and n=1 (`memoryToolsByMainRequest`), because the one-turn smoke sessions stayed under budget and never wrote memory or got a follow-up prompt. Average plugin overhead fell from **+12.1%** prompt before laziness (`results-real-api-smoke.json`: baseline 10,552 vs plugin 11,832 with all three schemas on both main requests) and +19.5% before schema slimming to **+5.6%** across three runs (avg baseline 10,482, plugin 11,068.3; run deltas +663 / +556 / +540 prompt tokens). Completion tokens at this tiny scale swing with model reasoning (+221.6% / −22.2% / −26.8%) and are not a stable signal.

**First-turn archive-note gap closed (real OpenCode mock E2E).** New `e2e:first-turn` (`benchmark/e2e-long-first-turn-mock.mjs`, **18/18 checks**) drives one user turn through three 300-line `read` calls under a 4,000-token budget. Main requests: n=0 and n=1 expose only `memory`; n=1 is over budget, so the context hook registers the extra tools for the following request; n=2 carries the first archive note **and** exposes `memory_search` + `history`; n=3 calls `history search` and receives archived `FINAL_LINE_1`; n=4 is final. One prompt journaled, 9 archived messages, no adapter errors, engine usage exact (6,100 input / 115 output / 2,200 cache-read over 6 requests). A 59th unit test covers both sides: a fitting context stays lazy; an over-budget/compressed context registers retrieval tools. The third paid smoke run after this change (`-lazy-3.json`) was +5.2% prompt with only `memory` on both main requests, so cold-start savings are unchanged. Remaining nuance: if everything fits the budget in a first turn and no memory write/prompt has occurred, only `memory` is exposed until one of those triggers, even if the model proactively wants to search the archive. Baseline still wins trivial sessions, now by ~5–6% prompt instead of ~12%.

### Additional model and eager-profile coverage

- **Economy model (`deepseek-v4.1-flash-eco`), `cross-session-recall`** (`results-real-api-cross-session-recall-eco.json`; randomized facts, OpenCode store purged after turn 1): baseline failed **0/2** (turn 1 `NO_MEMORY_TOOL`, turn 2 `UNKNOWN`; 4 main +1 aux, 21,580 prompt / 732 completion / 15,360 cached / 6,220 fresh / peak 10,016), plugin passed **2/2** (3 main +1 aux, 18,090 prompt / 479 completion / 6,656 cached / 11,434 fresh / peak 10,279; engine exact 18,090 / 479 / 6,656 / 4 including aux; 1 `memory` call). Lazy tool exposure is visible in the real provider requests: n=0 exposed only `memory`, n=1–2 all three after the memory write. Plugin prompt was 16.2% below this baseline draw only because the eco baseline made 4 main requests; the signal is capability (store + fresh-session recall works on a second model), not a token-efficiency claim.
- **Eager profile, `archive-recall-fair --profile eager`** (`results-real-api-archive-recall-fair-eager.json`): both arms **4/4**. Baseline 15 main (+1 aux) / 253,750 prompt / 2,247 completion / 224,512 cached / 29,238 fresh / peak 108,566 chars. Plugin 12 main (+1 aux) / 115,507 prompt / 884 completion / 74,368 cached / 41,139 fresh / peak 34,668 / 9 compressed-note requests; engine exact (115,507 / 884 / 74,368 / 13). Vs the same-run baseline: prompt **−54.5%**, completion **−60.7%**, total **−54.5%**, peak **−68.1%**, 3 fewer main requests, fresh +40.7%. However the baseline draw itself differed sharply from the cache-stable fair run (15 vs 14 main, 253,750 vs 185,676 prompt, peak 108,566 vs 60,900), showing model non-determinism; and versus the **cache-stable plugin** run earlier, eager used prompt **+46.0%** (115,507 vs 79,159), fresh **+112.2%** (41,139 vs 19,383), peak **+48.1%** (34,668 vs 23,407), 12 vs 9 main requests and a lower cache hit ratio (64.4% vs 75.5%), with completion −6.5% (884 vs 945). That is consistent with eager compression rewriting old messages early, busting the provider prefix cache and triggering extra round-trips; eager is **not** a token-saving win on this workload and remains opt-in (e.g., for providers with no cache discount). Its tool exposure was also lazy: main requests 0–2 exposed only `memory`, then requests 3–11 all three (`tool_output_archived=8`, `memory_tool_call=2`). Single run per profile; cross-run comparisons are indicative, not controlled.

### Real-API compaction replacement (`compaction-recall`)

To measure OpenCode auto-compaction on the real provider, `compaction-recall` sets a simulated 12,000-token context / 1,000-token output limit plus `compaction.auto: true`, reads a 400-line (~51 KB) file whose line 100 contains `COMPACTION-CODE-7319`, deletes the file after turn 1, then asks the model to recover that exact code from the compacted conversation/archive. Two additional fresh runs (2027-01-01) comparing the same task against OpenCode's native summary LLM are summarized in [`BENCHMARK_NATIVE_COMPACTION.md`](BENCHMARK_NATIVE_COMPACTION.md) (plugin recovered 4/4 fixed runs vs native compaction 2/4). Two fixed runs were made; the plugin passed **3/3 checks in both** (5 main requests each, 1 aux title request, no summary LLM call), while the baseline recovered the code in run 1 (2/2) and failed turn 2 (`turn2_exit_1`, 1/2) in run 2. **Fixed run 1** (`results-real-api-compaction-recall.json`):

| Arm | Main reqs | Aux reqs | Prompt tokens | Completion tokens | Cached prompt | Fresh prompt | Peak request chars | Checks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| baseline | 46 | 3 (title + **2 native summary requests**, 12,110 and 28,913 chars) | 384,875 | 10,013 | 341,632 | 43,243 | 27,996 | **2/2** |
| plugin (`focused`) | 5 | 1 (title only; **no summary request**) | 33,761 | 571 | 21,120 | 12,641 | 17,551 | **3/3** |
| **plugin vs baseline** | **−41** | **−2** | **−91.2%** | **−94.3%** | −93.8% | −70.8% | **−37.3%** | baseline 2/2, plugin 3/3 |

**Fixed repeat 2** (`results-real-api-compaction-recall-2.json`): baseline 11 main + 2 aux (title + 1 native summary), 81,923 prompt / 4,894 completion / 66,688 cached / peak 21,365, **aborted turn 2 (`turn2_exit_1`, 1/2 checks)**; plugin 5 main + 1 aux (title only, no summary), 34,175 prompt / 636 completion / 22,912 cached / peak 18,782, **3/3 checks**, engine exact (34,175 prompt / 636 completion / 22,912 cached / 6 requests) → prompt **−58.3%**, completion **−87.0%**, total −59.9%, main −6, aux −1 versus the baseline's partial run. Across the pre-fix attempt + two fixed runs, the plugin passed **3/3 checks in all 3 runs** (5 main each in fixed runs), while the baseline achieved full 2/2 task success only **1/3** times (2/2 in fixed run 1, 1/2 in pre-fix and fixed repeat 2).

In fixed run 1, plugin engine usage equals provider totals exactly (33,761 prompt / 571 completion / 21,120 cached / 6 requests; `compaction_replaced=2`, `context_compile=5`, `tool_output_archived=3`, 2 memory-tool calls). Lazy exposure held: main request n=0 exposed only `memory`; n=1–4 (after compaction) exposed `memory` + `memory_search` + `history`, and the plugin recovered the code using the archive. The deterministic summary now lists recent archived tool outputs and recent archived conversation messages with `history retrieve ref "tool:<id>"`, and the compaction/checkpoint hooks ensure retrieval tools are registered even when the post-compaction prompt fits the budget.

**Bug this task caught and fixed (pre-fix attempt kept as evidence).** The first run (`results-real-api-compaction-recall-pre-fix.json`, included in campaign totals) exposed a real compaction failure mode when no structured memory record existed yet: the old deterministic summary listed only journal user requests, not the completed 51 KB read; the post-compaction request exposed only `memory` (lazy exposure) and the model kept re-reading the file, causing **32 compactions / 36 main requests / 203,985 prompt tokens** (3/3 checks but a token loss); baseline aborted turn 2 (`turn2_exit_1`, 1/2 checks) after 17 main requests / 122,309 prompt (aux 2: title + one native summary of 12,095 chars). Adding the recent-activity summary section and compaction/checkpoint retrieval-tool triggers fixed both the loop and tool availability in the fixed run above. Flow-control summary: baseline turn 1 took ~101 s vs plugin ~12 s; baseline turn 2 ~5.7 s vs plugin ~9.3 s.

Caveats: two fixed runs plus one pre-fix run on one synthetic task/model; the 12k context/1k output limit is configured in the sandbox (real provider window is larger); baseline's native summary + exploration recovered the code once (run 1, 2/2) and failed turn 2 in repeat 2 (1/2), so the plugin is consistently correct (3/3 every run) and cheaper, while baseline uses native summary LLM calls and shows higher variance; the negative real-harness fallback path (reconstruction failure) is still only unit-tested.

**Preview-size follow-up (neutral, default unchanged).** We also ran `archive-recall` with `--preview-chars 400` (optional `examples/config.large-preview.json`; raw `benchmark/results-real-api-archive-recall-preview400.json`): baseline aborted at turn 2 on a 44,092-char request (1/4; 35,678 prompt / 503 completion partial); plugin passed 4/4 with **9 main requests / 80,040 prompt / 790 completion / 59,904 cached / peak 26,070 chars / 6 compressed notes**, engine usage exact (80,040 / 790 / 59,904 / 10). Versus v3 (preview 200): prompt −53 tokens (noise), completion −214, same 9 main requests and 6 notes, peak +2,480 chars (+10.5%). The kept sandbox log confirmed the longer 400-char preview note (max note 710 chars). There is no meaningful benefit in this test, so the default preview stays 200; the `--preview-chars` benchmark flag and example preset remain available for workloads that prefer more visible preview text (each compressed note carries ~200 extra chars).

**Delayed-compression preset experiment (worse, opt-in only).** `examples/config.delayed-compression.json` raises `budgets.defaultTokens` 8000→16000, `context.keepRecentMessages` 4→6 and `context.toolOutputRecentWindow` 1→2 (preview stays 200), exposed to the benchmark via `--preset <file>`. Sandbox config verification after the run confirmed `defaultTokens=16000`, `keepRecentMessages=6`, `toolOutputRecentWindow=2`, `compressedToolPreviewChars=200`, `reserveOutputTokens=4000`. Paid run (`benchmark/results-real-api-archive-recall-delayed.json`): baseline 1/4, aborted turn 2 (43,841 chars; 35,501 prompt / 401 completion partial); plugin 4/4 but **10 main requests / 112,745 prompt / 1,108 completion / 78,720 cached / peak 41,723 chars / 5 compressed notes**, engine exact (112,745 / 1,108 / 78,720 / 11). Versus v3 (9 main / 80,093 prompt / 1,004 completion / 60,928 cached / peak 23,590 / 6 notes): prompt **+40.8%**, peak **+76.9%** (only 277 chars below the 42,000 cap), one extra main request, same 4/4 accuracy. The preset is not adopted as default; it remains opt-in for workloads that prefer more verbatim recent context over token efficiency, with this measured trade-off documented.

**Negative follow-up experiment (reverted).** We also tried capping the fixed output reserve to 12.5% of a declared small window (16k: reserve 4,000 → 2,000, making the message budget 5,200 instead of 3,200) in `decideBudget`, on the theory that more verbatim history would reduce re-reads. One real-API run (`benchmark/results-real-api-archive-recall-budget-expanded.json`) did **not** improve things: baseline aborted at turn 2 (1/4 checks, 4 main + 1 aux, 35,634 prompt / 483 completion, failed request 44,045 > 42,000 chars), while the plugin still passed 4/4 but got **worse** — 11 main requests, 103,051 prompt / 1,074 completion / 72,704 cached, peak 33,904 chars, 8 compressed-note requests. Single-run model variance and the baseline abort mean this is not a clean A/B, but there is no evidence of improvement and per-request size rose, so the change was reverted and the token-saver defaults kept.

## Superiority matrix: where the plugin wins, ties, and loses

| Area / evidence | Plugin vs memoryless baseline | Verdict |
|---|---|---|
| Cross-session recall, transcripts gone (`cross-session-memory` final + 5 `cross-session-recall` repeats + 1 `deepseek-v4.1-flash-eco` recall) | Baseline **1/14 checks across 7 runs** (1/2 once when tools allowed; 0/10 when tool-free; eco run 0/2 with `NO_MEMORY_TOOL` / `UNKNOWN`); plugin **14/14** across 7 runs (fresh-session block delivered the facts without lookup). Run 5 after cleanup grace: plugin 2/2 with engine usage exactly equal to provider totals including both aux title requests. Eco run: plugin 2/2, 3 main + 1 aux, 18,090 prompt / 479 completion / 6,656 cached, engine exact; baseline 0/2, 4 main + 1 aux, 21,580 prompt. | **Plugin wins capability 7/7 runs across two models.** Token cost of the successful plugin path on the tool-free flash-1214 repeats was higher than the baseline's quick refusal (113,695 vs 55,432 prompt across the 5 repeats, +105.1%) — capability, not cost. |
| Within-session archive recall under a simulated 42k-char window (`archive-recall`, current defaults) | Baseline 1/4, aborted at turn 2 (`400 context_length_exceeded`, 43,544 > 42,000; 35,403 prompt / 375 completion partial); plugin 4/4 and recovered `RED-9042` after file deletion (9 main / 80,093 prompt / 1,004 completion / 60,928 cached / peak 23,590 chars / 6 notes; engine usage exact). `--keep` trace showed the 9th main request was turn-4's second `history retrieve` because the 6,000-char cap hides line 100. Raising caps to 16k/12k (4 paid runs): all 4/4 and single 12,227-char history retrieve, but 9/10/9/11 main, 83,441/97,835/89,074/109,434 prompt (avg 94,946), peak 30,871–36,286 due extra read retries and larger context; reverted defaults to 8k/6k. Preview-400: 9 main / 80,040 prompt / peak 26,070 (neutral). | **Plugin wins capability; token vs baseline's partial attempt is not comparable** (+126.2% vs an incomplete baseline; see fair same-turn row). Configurable caps + stronger line/slice hint kept, defaults 8000/6000 (raising eliminated the double history call mechanically but did not lower total tokens in 4 runs). A small-window budget expansion (reserve 4000→2000, budget 3200→5200) was worse (11 main / 103,051 prompt / peak 33,904) and was reverted; preview 400 neutral (default 200); delayed-compression preset worse (10 main / 112,745 prompt / peak 41,723 = +40.8% prompt, +76.9% peak) and remains opt-in only. |
| Fair same-turn archive recall (`archive-recall-fair`, 120k-char simulated cap; both arms finish) | Baseline 4/4: 14 main (+1 aux), 185,676 prompt / 1,954 completion / 168,448 cached / 17,228 fresh / peak 60,900 chars. Plugin 4/4: 9 main (+1 aux), 79,159 prompt / 945 completion / 59,776 cached / 19,383 fresh / peak 23,407 / 6 notes; engine exact. Delta: prompt **−57.4%**, completion **−51.6%**, total **−57.3%**, peak chars **−61.6%**, main requests −5; fresh +12.5%. The 60k attempt aborted baseline at 67,479 chars (2/4) while plugin 4/4 with 10 main / 91,564 prompt / peak 30,834. | **Plugin wins both capability and token/peak efficiency on a task both arms complete** — the fair same-turn comparison the earlier archive test lacked. Caveats: single run, one model/provider; baseline made duplicate `offset:121` reads (14 main); fresh prompt tokens slightly higher; 120k cap is a simulated provider window. |
| Eager profile, archive recall (`archive-recall-fair --profile eager`, single run) | Baseline 4/4: 15 main (+1 aux), 253,750 prompt / 2,247 completion / 224,512 cached / 29,238 fresh / peak 108,566. Plugin 4/4: 12 main (+1 aux), 115,507 prompt / 884 completion / 74,368 cached / 41,139 fresh / peak 34,668; engine exact. Same-run delta: prompt **−54.5%**, completion −60.7%, peak −68.1%, fresh +40.7%. Vs earlier cache-stable plugin run: prompt **+46.0%**, fresh +112.2%, peak +48.1%, 12 vs 9 main, cache hit 64.4% vs 75.5%. | **Plugin beats its same-run baseline, but eager mode is worse than cache-stable in these single runs** (early prefix rewrites bust provider cache and add round-trips) — stays opt-in; baseline draw variance is large. |
| Tool-schema fixed overhead / cold-start laziness | Cold-start fresh project exposes only `memory` (956 JSON chars) instead of all three schemas (2,076; `memory_search` 541, `history` 579); `memory_search`/`history` are registered dynamically after a `memory` write, next prompt with stored context, or an over-budget/compressed/dropped plan (confirmed in real API requests, mock E2E and `e2e:first-turn` 18/18). Three lazy smoke runs: plugin +6.3%, +5.3%, +5.2% prompt vs baseline (avg +5.6%), previously +12.1% with all three on every request and +19.5% before schema slimming. | **Baseline still wins trivial tasks**, but fixed overhead roughly halved; search/history cost no schema tokens until the project has stored context or a compiled request needs archived retrieval. |
| Long tool-heavy tasks, token efficiency (Runs 1–3 real API) | Run 1 **−43.1% prompt / −42.4% total**; Run 2 **−26.8% / −26.2%**; Run 3 **−9.2% / −8.6%**; per-main-request prompt **−47.3% / −45.2% / −39.5%**. Correctness tied 12/12 both arms in all runs. Fresh tokens +6.3% / +56.3% / +115.0%, completion +69.8% / +79.8% / +76.5%; plugin made 14/16/18 vs 13/12/12 main requests. | **Plugin wins per-request and aggregate prompt in these runs, but not absolutely:** fresh/completion tokens rise, model re-read extra requests, Run 2 flips cost at a 25% cached-input price and Run 3 at any cached discount below 100%; Run 3 aggregate gain is only −9.2%. |
| Focused vs full-list memory (Run 6 backlog, 46 seeded records) | Focused 40,829 prompt / 544 completion / 1,439-char block vs full-list 45,519 / 1,202 / 4,488 chars; all vs focused +11.5% prompt, +12.9% total, +121% completion; 3/3 checks both. | **Focused plugin mode wins over full-list plugin mode**; this is not a baseline comparison. |
| Cold-start trivial task (`smoke`, three lazy-tool runs) | Run 1: baseline 10,466 prompt / 139 completion / 5,760 cached vs plugin 11,129 / 447 / 6,016 (+6.3% prompt). Run 2: baseline 10,496 / 248 / 5,632 vs plugin 11,052 / 193 / 6,016 (+5.3%). Run 3 (after first-turn trigger): baseline 10,484 / 164 / 5,760 vs plugin 11,024 / 120 / 6,016 (+5.2%). All 1/1 vs 2/2 checks; engine exact; only `memory` exposed on both main requests (under budget, no memory write). Previously +12.1% with all three tools on every request (`results-real-api-smoke.json`: 10,552 vs 11,832). | **Baseline still wins** on trivial one-turn sessions, but the gap roughly halved with lazy exposure; no history to compress and still one tool schema on every request. First-turn archive notes now arrive with retrieval tools (`e2e:first-turn`). |
| Compaction replacement (real API `compaction-recall` ×2 fixed runs + pre-fix + mock E2E) | **Plugin passed 3/3 checks in all runs (5 main + 1 aux/no summary each fixed run); baseline full task success 1/3 (2/2 in fixed run 1, failed turn 2 with 1/2 in repeat 2 and pre-fix).** Fixed run 1: baseline 46 main + 3 aux (title + 2 native summary LLM requests 12,110/28,913 chars), 384,875 prompt / 10,013 completion / 341,632 cached vs plugin 33,761 / 571 / 21,120, engine exact → prompt −91.2%, completion −94.3%, main −41. Repeat 2: baseline 11 main + 2 aux, 81,923 prompt / 4,894 completion, 1/2 vs plugin 34,175 / 636 / 22,912, 3/3, engine exact → prompt −58.3%, completion −87.0%, main −6. Mock E2E 27/27 checks: zero summary request, deterministic reconstruction, 51 KB output recoverable. Pre-fix attempt (36 main / 32 compactions / 203,985 prompt) exposed and fixed a summary + lazy-tool loop; kept as evidence. | **Plugin wins on correctness consistency + token/request efficiency** (zero summary LLM calls, 5 main requests every fixed run); synthetic task/simulated 12k window; negative fallback path still unit-only. |
| Offline deterministic A/B (`bench:offline`) | Cache-stable default −29.2% total input tokens (peak −26.5% request tokens); eager mode −78.9% (peak −75.0%); cheaper than baseline at every cached-input price shown (illustrative pricing). | **Plugin wins in simulation**, using `chars/4` estimator and an idealized prefix-cache model; not provider-measured cost. |
| Focused memory block offline (`bench:task-focus`) | −72.9% memory-block tokens (7,624 → 2,065 over 8 turns; 320 → 62 record-injections), all relevance checks pass. | **Focused vs full-list plugin modes**, scripted task list; not a baseline answer-quality measurement. |
| Trust/provenance isolation, crash-safe journal, rollback/fork | Covered by unit/fake-host tests and E2E; baseline has no equivalent memory store to attack/rollback. | Plugin-only guarantees; baseline comparison is N/A. |

**Bottom line:** the evidence supports **conditional, demonstrated superiority**, not absolute superiority in every area. The plugin clearly wins cross-session recall (7/7 runs across two models), constrained-context archive recall (completes where baseline aborts), **fair same-turn archive recall on a task both arms complete (prompt −57.4%, completion −51.6%, peak chars −61.6%, 9 vs 14 main requests, both 4/4)**, **real-API compaction replacement where the plugin passed all 3 runs (3/3 checks, 5 main requests each fixed run, zero summary LLM calls) while baseline achieved full success only 1/3 (2/2 in fixed run 1 with 2 native summary calls; failed turn 2 in repeat 2 with 1/2) and plugin used −91.2% prompt / −94.3% completion in fixed run 1 and −58.3% / −87.0% vs the partial baseline in repeat 2**, and typical long tool-heavy prompt efficiency (per-main-request −39.5% to −47.3%). It ties on correctness in the original tasks; loses on trivial cold-start overhead (reduced from +12.1% to +5.3–6.3% by lazy tool exposure, still positive), on fresh/completion-token usage in some runs (fair archive fresh +12.5%, Runs 1–3 fresh/completion up, eager archive fresh +40.7%) and some cache-discount cost regimes, and against an incomplete baseline's partial run the constrained 42k archive test spends more tokens (not an apples-to-apples comparison; the fair 120k run is). Eager mode stayed correct 4/4 and beat its same-run baseline (−54.5% prompt) but used more prompt/fresh/peak tokens than the cache-stable plugin run (+46.0% prompt, +112.2% fresh, +48.1% peak in single runs), so it remains opt-in; the eco model passed fresh-session recall 2/2 where baseline failed 0/2. Clarified note wording improved the plugin path (10→9 main requests, 85,896→80,093 prompt); expanding the small-window budget made archive-recall worse and was reverted; raising history caps to 16k/12k eliminated a double history call mechanically but averaged 94,946 prompt over four runs vs 80,093 and was reverted. Any claim of "absolute superiority in every area" would be contradicted by the smoke runs, Run 3's aggregate/cache caveats and the remaining fresh-token regressions.

## Token usage of the benchmark campaign

| Run | Prompt tokens | Completion tokens | Provider POST attempts |
|---|---:|---:|---:|
| Compaction-recall fixed run 1 (both recover code; baseline 384,875 + plugin 33,761 prompt; baseline 2 native summary aux, plugin none) | 418,636 | 10,584 | 55 |
| Compaction-recall fixed repeat 2 (baseline failed turn 2 1/2; plugin 3/3; 81,923 + 34,175 prompt; baseline 1 native summary) | 116,098 | 5,530 | 19 |
| Compaction-recall pre-fix (plugin 32-compaction loop fixed; baseline aborted turn 2; kept as evidence) | 326,294 | 14,010 | 56 |
| Archive-recall-fair eager profile (both 4/4; baseline 253,750 + plugin 115,507 prompt; plugin 12 vs 15 main) | 369,257 | 3,131 | 29 |
| Cross-session-recall `deepseek-v4.1-flash-eco` (baseline 0/2, plugin 2/2; engine = provider incl. aux) | 39,670 | 1,211 | 9 |
| Smoke lazy-tool run 3 after first-turn trigger (plugin +5.2% prompt; only `memory` exposed) | 21,508 | 284 | 6 |
| Smoke lazy-tool repeat 2 (plugin +5.3% prompt; only `memory` exposed) | 21,548 | 441 | 6 |
| Smoke lazy-tool run 1 (plugin +6.3% prompt; only `memory` exposed) | 21,595 | 586 | 6 |
| Archive-recall-fair 120k (both 4/4; baseline 185,676 + plugin 79,159 prompt) | 264,835 | 2,899 | 25 |
| Archive-recall-fair 60k attempt (baseline aborted turn 3 at 67,479 chars; plugin 4/4) | 175,026 | 1,438 | 20 (1 failed 400) |
| Archive-recall raised-cap repeat 4 (16k/12k; plugin 11 main / 109,434 prompt / peak 35,973) | 144,828 | 1,645 | 18 (1 failed 400) |
| Archive-recall raised-cap repeat 3 (16k/12k; plugin 9 main / 89,074 prompt / peak 35,988) | 124,486 | 2,260 | 16 (1 failed 400) |
| Archive-recall raised-cap repeat 2 (16k/12k; plugin 10 main / 97,835 prompt / peak 36,286) | 142,939 | 1,868 | 18 (1 failed 400) |
| Archive-recall raised-cap run 1 (16k/12k; plugin 9 main / 83,441 prompt / peak 30,871; turn-4 single retrieve) | 119,267 | 1,305 | 16 (1 failed 400) |
| Archive-recall delayed-compression preset (worse, opt-in; plugin 10 main / 112,745 prompt / peak 41,723) | 148,246 | 1,509 | 17 (1 failed 400) |
| Archive-recall inspect `--keep` (default v3 flow; plugin 9 main / 78,125 prompt) | 113,676 | 1,163 | 16 (1 failed 400) |
| Archive-recall preview-400 experiment (neutral; 9 main / 80,040 prompt, peak 26,070) | 115,718 | 1,293 | 16 (1 failed 400) |
| Archive-recall v3 clarified note wording (baseline 1/4 aborted, plugin 4/4; 9 main / 80,093 prompt) | 115,496 | 1,379 | 16 (1 failed 400) |
| Archive-recall budget-expanded experiment (negative, reverted; baseline 1/4, plugin 4/4) | 138,685 | 1,557 | 18 (1 failed 400) |
| Cross-session-recall repeat 5 (after cleanup grace; baseline 0/2, plugin 2/2, engine = provider) | 30,258 | 1,532 | 9 |
| Archive-recall v2 (slim schemas + tightened prompt; baseline 2/4 aborted, plugin 4/4) | 130,627 | 1,190 | 18 (1 failed 400) |
| Cross-session-recall repeat 4 (after schema slimming; baseline 0/2, plugin 2/2) | 30,169 | 1,414 | 9 |
| Smoke rerun v2 (after schema slimming; plugin +12.1% prompt) | 22,384 | 395 | 6 |
| Archive-recall v1 (before schema/prompt tightening) | 187,048 | 2,266 | 22 (1 failed 400) |
| Cross-session-recall repeat 3 (baseline 0/2, plugin 2/2) | 46,157 | 1,851 | 11 |
| Cross-session-recall repeat 2 (baseline 0/2, plugin 2/2) | 31,299 | 1,191 | 9 |
| Cross-session-recall repeat 1 (baseline 0/2, plugin 2/2) | 31,244 | 1,141 | 9 |
| Smoke rerun v1 (before schema slimming; plugin +19.5% prompt) | 23,002 | 250 | 6 |
| Cross-session final (baseline fails 1/2, plugin passes 2/2) | 833,114 | 12,383 | 42 |
| Cross-session attempt 2 (source leak, both pass) | 360,978 | 7,817 | 38 |
| Cross-session attempt 1 (session DB accessible, both pass) | 482,270 | 9,421 | 36 |
| Run 6 (backlog post-fix, focused vs all, tables above) | 86,348 | 1,746 | 14 |
| Run 5 (backlog pre-fix, focused vs all, exposed FTS bug; not used for savings claims) | 109,177 | 2,678 | 16 |
| Run 3 (focused default, tables above) | 509,106 | 5,016 | 34 |
| Run 4 (focused, contaminated by 5 upstream 502s, excluded) | 457,777 | 5,171 | 38 (5 failed) |
| Run 2 (`all`, token-saver defaults, tables above) | 463,383 | 4,527 | 32 |
| Run 1 (`all`, tables above) | 497,179 | 5,298 | 31 |
| Smoke + pilot (preliminary, not in results tables) | 482,880 | 6,862 | 33 |
| **Total campaign** | **7,752,208** | **126,242** | **795** |

No pricing was configured, so no USD amount is computed or guessed; these are the provider-reported token counts. All runs used isolated temp sandboxes; the stored credential was read only into process memory, and the results files contain no key material (the kept Run 4 sandbox was deleted after inspection).

## Reproduce

```powershell
# Uses OPENDESIGN_API_KEY from the environment, or with --auth-from-opencode reads the
# credential stored by `opencode auth login` for the `opendesign` integration.
# --task-selection defaults to "focused" (the engine default); pass "all" to reproduce Runs 1–2.
npm run bench:real -- --auth-from-opencode --model deepseek-v4.1-flash-1214 `
  --tasks all --task-selection focused --out benchmark/results-real-api-focused.json

# Backlog focused-vs-all comparison (the task defines its own plugin + plugin-all arms):
npm run bench:real -- --auth-from-opencode --model deepseek-v4.1-flash-1214 `
  --tasks backlog-grooming --out benchmark/results-real-api-backlog.json

# Capability test: baseline should fail (1/2), plugin should pass (2/2):
npm run bench:real -- --auth-from-opencode --model deepseek-v4.1-flash-1214 `
  --tasks cross-session-memory --out benchmark/results-real-api-cross-session.json

# Cheap tool-free recall repeat (baseline 0/2, plugin 2/2):
npm run bench:real -- --auth-from-opencode --model deepseek-v4.1-flash-1214 `
  --tasks cross-session-recall --out benchmark/results-real-api-cross-session-recall-1.json

# Simulated limited-context archive recall (use a port far from other runs):
npm run bench:real -- --auth-from-opencode --model deepseek-v4.1-flash-1214 `
  --tasks archive-recall --port 4400 --out benchmark/results-real-api-archive-recall.json

# Fair same-turn archive recall (120k cap; both arms complete):
npm run bench:real -- --auth-from-opencode --model deepseek-v4.1-flash-1214 `
  --tasks archive-recall-fair --port 4400 --out benchmark/results-real-api-archive-recall-fair.json

# Compaction replacement (auto-compaction, deleted file; both recover code):
npm run bench:real -- --auth-from-opencode --model deepseek-v4.1-flash-1214 `
  --tasks compaction-recall --out benchmark/results-real-api-compaction-recall.json

# Economy model cross-session recall (baseline 0/2, plugin 2/2):
npm run bench:real -- --auth-from-opencode --model deepseek-v4.1-flash-eco `
  --tasks cross-session-recall --out benchmark/results-real-api-cross-session-recall-eco.json

# Eager-profile fair archive recall (opt-in; both 4/4, engine exact):
npm run bench:real -- --auth-from-opencode --model deepseek-v4.1-flash-1214 `
  --profile eager --tasks archive-recall-fair --port 4400 --out benchmark/results-real-api-archive-recall-fair-eager.json

# Cold-start overhead check (lazy tool exposure):
npm run bench:real -- --auth-from-opencode --model deepseek-v4.1-flash-1214 `
  --tasks smoke --out benchmark/results-real-api-smoke-lazy.json
```

Useful flags: `--task-selection focused|all`, `--arms baseline,plugin,plugin-all,plugin-minimal` (override the task's arms; `plugin-minimal` is identical to `plugin` except `promptOptimizer.mode: "minimal"`, for isolated system-prompt A/B), `--tasks smoke` (tiny connectivity check), `--preview-chars <n>` (override `context.compressedToolPreviewChars`, default 200; `examples/config.large-preview.json` is the optional 400-char preset), `--preset <file>` (merge a config JSON over the benchmark engine config, e.g. `examples/config.delayed-compression.json`; arm task selection and `--preview-chars` still win), `--keep-session-store` (skip the after-turn-1 OpenCode session-store purge in cross-session tasks), `--profile eager`, `--max-prompt-tokens <n>`, `--max-completion-tokens <n>`, `--max-requests <n>`, `--port <n>`, `--keep`. The proxy refuses requests once a cap is reached (HTTP 429), the sandbox is removed on exit unless `--keep`, and the key is never logged. For capability tasks where baseline failure is expected (`expectedFailureArms`), the harness exits 0 with `taskChecksOk: false` and each arm's `expectedFailure` flag set; check each arm's `checks` array. `archive-recall` uses the proxy's per-request `PROXY_MAX_PROMPT_CHARS` limit (42,000 chars) and `limit.context: 16000` as a simulated limited-context provider, not a real OpenDesign limit.

## Not covered

- One provider (`opendesign`) and two models (`deepseek-v4.1-flash-1214` for the main runs and one `deepseek-v4.1-flash-eco` cross-session-recall run), short synthetic tasks (two 3-turn tool-heavy tasks, one 3-turn seeded backlog task, one 2-turn cross-session recall task, tool-free 2-turn recall repeats, 4-turn `archive-recall`/`archive-recall-fair` tasks, a compaction-recall task, and a 1-turn smoke); no other providers, no long multi-hour sessions, no SWE-bench-style real repositories. Eager mode was tested in one `archive-recall-fair` run and compaction replacement in one fixed `compaction-recall` run (+ one pre-fix bug run), both single-run synthetic tasks. `archive-recall-fair`'s 120k-char provider cap is simulated by the local proxy; its baseline made duplicate `offset:121` reads, and baseline request counts/tokens vary noticeably between runs (14 vs 15 main, 185,676 vs 253,750 prompt). Fair cache-stable result fresh prompt tokens rose +12.5% (eager +40.7%) even as total prompt/completion/peak fell sharply.
- The cross-session capability proof uses synthetic facts with the OpenCode session store cleared; it shows the plugin's dedicated memory survives and is recalled when the baseline's transcript source is gone, not that the plugin improves general reasoning or coding. Earlier attempts where the baseline recovered facts from its own session DB or from the benchmark source are kept as harness-hardening evidence, not capability results.
- `archive-recall` relies on a **simulated** provider context limit (proxy rejects >42,000 message chars; `limit.context: 16000`); the real provider window is larger. It shows the plugin can finish and recover archived detail under a constrained window where baseline overflows, but at the shipped defaults even after schema/prompt tightening and clarified notes the plugin spent 80,093 prompt tokens vs baseline's earlier-aborted 35,403 partial (+126.2%; v2 +92.0%) — not an apples-to-apples efficiency comparison. The fair `archive-recall-fair` task raises the simulated cap to 120,000 chars so both arms finish 4/4: plugin 79,159 prompt / 945 completion / 23,407 peak / 9 main vs baseline 185,676 / 1,954 / 60,900 / 14 main (−57.4% prompt, −51.6% completion, −61.6% peak, fresh +12.5%) — a single run on one model/provider with extra baseline offset-121 reads; a 60k cap attempt still aborted baseline at 67,479 chars. Raising history-retrieve caps to 16k/12k eliminated the turn-4 double history call in 4 runs but posted 83,441–109,434 prompt (avg 94,946) and peak 30,871–36,286 due extra turn 1–3 read retries; defaults were reverted to 8k/6k.
- No absolute superiority in every area is claimed: trivial cold-start tasks favor baseline (smoke plugin +5.2–6.3% prompt after lazy tool exposure, avg +5.6%, down from +12.1% with all three schemas), fresh/completion tokens rise on long tasks (and in the eager run), and Run 3's aggregate is cache-price-sensitive; see the superiority matrix above.
- On the two original tasks, Run 3 (focused) had no task list to filter and used its bounded fallback, so it mostly validates end-to-end correctness/accounting with the focused default. The focused-vs-all selection difference is measured directly in the offline task-focus benchmark (`docs/BENCHMARK_TASK_FOCUS.md`) and in one real-API seeded-backlog run (Run 6: focused −10.3% prompt, −54.7% completion, memory block 1,439 vs 4,488 chars, 3/3 checks both arms) — a single synthetic harness-seeded run, not a broad workload study.
- Run-to-run variance is large (clean runs: Run 1 −43.1%, Run 2 −26.8%, Run 3 −9.2% aggregate prompt reduction on the same tasks/model), driven by the reasoning model's extra tool round-trips; a single 2-task run is a small sample. Per-main-request prompt reduction is much more stable (−47.3%, −45.2%, −39.5%).
- No USD cost measurement (pricing was not available/configured).
- Cache-stable is the default profile and the main coverage; eager mode was exercised once on `archive-recall-fair` (both arms 4/4, plugin vs baseline −54.5% prompt, but plugin prompt/fresh/peak rose vs cache-stable in single runs), not across the other tasks or repeated.
- The real provider's cache implementation (minimum cacheable prefix, TTL, write premiums) is not modeled; cache hit counts are provider-reported.
- Interactive TUI revert/fork flows were not exercised here (covered separately by unit/fake-host tests and the real `opencode serve` v2 API `e2e:revert-fork` E2E: fork copies session memory, staged revert/commit archives the parent note while the project fact survives and the child copy stays active); compaction is exercised by the mock E2E and three real-API `compaction-recall` runs (pre-fix + two fixed; plugin 3/3 every run, baseline full success 1/3), while the negative real-harness compaction fallback path remains unit-tested only.
