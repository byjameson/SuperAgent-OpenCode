# 10-second demo: rejected-request recovery

![SuperAgent 10-second rejected-request recovery demo](demo-rejection-recovery.svg)

## What happens in the demo

A real provider is proxied with a simulated **42,000-message-character limit** (HTTP 400 `context_length_exceeded`).

1. The agent reads three log files (`data/log-a.txt`, `data/log-b.txt`, `data/log-c.txt`). Line 100 of `log-a.txt` contains `SHIPMENT LOT: RED-9042`.
2. All three files are deleted from disk.
3. With **stock OpenCode/DSH**, the request grows past the limit and the provider rejects it with `400 context_length_exceeded`; the deleted detail is gone.
4. With **SuperAgent**, each large tool output is replaced in-flight by a short archive note while the full original is stored losslessly in local SQLite/FTS5. The run stays under the limit (**0 provider rejections**), the agent calls `history retrieve`, and returns **`RED-9042`** — **4/4 checks**.

The same engine powers both primary plugins:

- **OpenCode:** baseline 1/4 vs SuperAgent 4/4 (0 rejections)
- **DeepSeek Harness 0.4:** baseline 3/4 with 2 rejections vs SuperAgent-DSH 4/4 (0 rejections)

## Try it yourself (60 seconds)

### OpenCode

```sh
opencode plugin add superagent-opencode
```

Start a session, ask it to read three large files with the `read` tool, delete the files, then ask it to recover a code from the oldest file using only `history`. Or run the scripted A/B (needs a provider key):

```sh
npm run bench:real -- --auth-from-opencode --provider vercel \
  --tasks archive-recall --port 4400 \
  --out benchmark/results-real-api-archive-recall.json
```

### DeepSeek Harness

```sh
dsh plugin add superagent-dsh@0.1.14
```

Scripted A/B (needs `DSH_BIN`; defaults to Vercel AI Gateway and reads the key from `opencode auth export` unless `VERCEL_API_KEY` is set):

```sh
node benchmark/dsh-rejection-recovery.mjs
```

## Why it matters

- **No provider rejection** in the constrained-window tests: the outgoing request stays bounded while the raw history remains lossless.
- **No second LLM, no API keys, no telemetry, zero runtime deps, MIT, local-first — completely free.**
- **Exact recall:** `history search` / `history retrieve` returns the original archived text, not a model-written summary.

## Honest caveats

- The 42,000-char limit is simulated by a local proxy, not a hard limit of the upstream provider.
- Current Vercel results are 2 runs for OpenCode and 2 runs for DSH on one provider/model (`deepseek/deepseek-v4.1-flash-1214`); earlier OpenDesign runs are listed in [`EVIDENCE_SUMMARY.md`](EVIDENCE_SUMMARY.md). Independent replication across other models/providers is still needed.
- Synthetic 26 KB log files, not a multi-hour real repository session.
