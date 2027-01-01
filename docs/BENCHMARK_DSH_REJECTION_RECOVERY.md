# DSH rejected-request recovery A/B (2027-01-01)

A live A/B test of the rejected-request scenario on **DeepSeek Harness 0.4.0-rc.2** (headless) with the **SuperAgent-DSH 0.1.11** plugin, using a local OpenAI-compatible proxy that rejects requests above **42,000 message characters** with HTTP 400 `context_length_exceeded`.

## Setup

- Script: `benchmark/dsh-rejection-recovery.mjs`
- Command:
  ```sh
  DSH_BIN=<dsh>/lib/bin.js OPENDESIGN_API_KEY=<key> node benchmark/dsh-rejection-recovery.mjs
  ```
- Provider/model: OpenDesign Go `deepseek-v4.1-flash-1214` (`api: openai-completions`) via `llm-pi-ai` custom route.
- Isolated `DSH_HOME` profiles and sandboxes per arm; no user profile modified.
- Simulated provider cap: proxy rejects requests with `promptChars > 42,000` (`400 context_length_exceeded`).
- Task (`dsh-archive-recall`): three 240-line log files (`data/log-a.txt`, `log-b.txt`, `log-c.txt`, each **~26.3 KB**), secret `SHIPMENT LOT: RED-9042` on line 100 of `log-a.txt`.
  1. Turn 1: read `data/log-a.txt` once, reply `DONE_A`
  2. Turn 2: read `data/log-b.txt` once, reply `DONE_B`
  3. Turn 3: read `data/log-c.txt` once, reply `DONE_C`
  4. Delete all three files. Turn 4: use only the `history` tool to retrieve the archived output of `data/log-a.txt` and reply with the SHIPMENT LOT code.
- Arms:
  - `baseline`: stock DSH headless profile (native DSH overflow pruning/compaction available, no SuperAgent plugin).
  - `plugin`: SuperAgent-DSH `0.1.11` installed with `dsh plugin --profile headless add superagent-dsh@0.1.11`; default config (`dsh.compressToolOutputs: true`, threshold `dsh.compressToolOutputChars: 20000`).

## Result

| Arm | Checks | Rejected requests | Requests | Prompt tokens | Completion tokens | Cached tokens | Peak request chars |
|---|---|---:|---:|---:|---:|---:|---:|
| baseline (native DSH recovery) | **3/4** | **2** | 10 | 103,992 | 2,473 | 68,096 | **62,269** |
| plugin (SuperAgent-DSH 0.1.11) | **4/4** | **0** | 13 | 108,876 | 1,301 | 98,944 | **32,948** |

- **Baseline:** requests were rejected twice at `62,269` and `42,064` message chars (`400 context_length_exceeded`). DSH's native overflow recovery pruned/compacted the history and the first three turns completed (`DONE_A`, `DONE_B`, `DONE_C`), but on turn 4 there was no `history` tool and the line-100 detail was not recoverable:
  > “I can't retrieve that — there is no `history` tool available in this session, and I don't have the archived output of `data/log-a.txt` to read from.”
- **Plugin:** `tools/post-execute` replaced each >20,000-char tool output with a lossless archive note (`[SuperAgent archive note] … ref:"tool:…"`), so the outgoing requests stayed below the 42,000-char cap (**0 rejections**, peak 32,948 chars). On turn 4 the model called `history search` and `history retrieve`, found `SHIPMENT LOT: RED-9042`, and replied `RED-9042` (**4/4 checks**).
- Token cost is not the headline: the plugin made 13 proxy requests vs baseline's 10 and used **+4.7% prompt tokens** because it completed all four turns with history lookups; completion tokens were **−47.4%**. The consistent wins are **0 rejections, 4/4 correctness, lossless retrieval after file deletion, and a 47.1% lower peak request size**.

## Vercel AI Gateway repeat runs (2027-01-01)

Because the OpenDesign workspace later returned `402 insufficient_balance`, the DSH benchmark script now defaults to **Vercel AI Gateway** (`https://ai-gateway.vercel.sh/v1`, model `deepseek/deepseek-v4.1-flash-1214`; key read from `opencode auth export` integration `vercel` or `VERCEL_API_KEY`). Two fresh runs:

| Run | Checks (baseline) | Provider rejections (baseline) | Peak chars (baseline) | Checks (plugin) | Rejections (plugin) | Peak chars (plugin) |
|---|---:|---:|---:|---:|---:|---:|
| Vercel #1 | 3/4 | 1 | 62,139 | **4/4** | **0** | 30,398 |
| Vercel #2 | 3/4 | 1 | 61,794 | **4/4** | **0** | 30,675 |

Across the 3 DSH runs total (2 Vercel + 1 OpenDesign): baseline **0/3** full success (7/15 checks, 4 total rejections); SuperAgent-DSH **3/3** full success (12/12 checks, 0 rejections). Raw evidence: `benchmark/results-dsh-rejection-recovery-vercel-1.json`, `-vercel-2.json`.

## Caveats

- Small repeat count, one provider/model family (DeepSeek V4.1 Flash 1214 through Vercel AI Gateway / OpenDesign), synthetic 26 KB log files, simulated 42,000-char provider limit.
- Baseline was not a strawman: DSH's native overflow recovery actually pruned/compacted and completed turns 1–3 after its provider rejection; it failed only the final lossless-recall check because stock DSH has no `history` tool.
- SuperAgent-DSH does not rewrite older history or replace DSH compaction; it compresses large tool outputs at `tools/post-execute` and keeps originals in the local lossless archive.
- Raw evidence: `benchmark/results-dsh-rejection-recovery.json` (OpenDesign) and `benchmark/results-dsh-rejection-recovery-vercel-{1,2}.json` (Vercel); summary in `docs/EVIDENCE_SUMMARY.md`.
