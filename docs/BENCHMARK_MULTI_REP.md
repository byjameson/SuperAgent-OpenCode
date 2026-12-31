# Multi-repetition & real-task-pack benchmarks

`benchmark/multi-rep-ab.mjs` is the large-benchmark orchestrator. It runs each
`(task, arm, repetition)` job as an isolated `benchmark/real-api-ab.mjs` process with its own
proxy port, resumes completed jobs, and writes paired statistics to `summary.json` and
`analysis.md`.

It works with the built-in local coding suite and with external task packs (SWE-rebench-style
JSON). It uses real API tokens; use `--dry-run` to inspect the job matrix without spending
anything. The mock E2E suites remain free.

## Quick start

```sh
# 3 repetitions x 10 local tasks x 3 arms = 90 jobs (uses real API tokens)
node benchmark/multi-rep-ab.mjs --auth-from-opencode --provider openscale \
  --suite local --tasks all --arms baseline,plugin,plugin-minimal \
  --reps 3 --concurrency 2 --out-dir benchmark/out/multi-rep-local

# Dry run: print jobs only
node benchmark/multi-rep-ab.mjs --suite local --tasks all --arms baseline,plugin \
  --reps 3 --out-dir benchmark/out/multi-rep-local --dry-run

# Resume after an interruption (completed job JSON files are skipped)
node benchmark/multi-rep-ab.mjs ... --resume

# External real-task pack
node benchmark/multi-rep-ab.mjs --auth-from-opencode --provider openscale \
  --suite pack --task-pack path/to/tasks.json --tasks all \
  --arms baseline,plugin --reps 3 --concurrency 2 \
  --out-dir benchmark/out/multi-rep-pack
```

Each job writes `<out-dir>/rep<r>-<task>-<arm>.json` (the `real-api-ab.mjs` result) and a
`.log` file. The orchestrator writes:

- `summary.json` — per-arm aggregates, paired comparisons vs `baseline` (mean diff, %, 95% CI,
  wins/losses/ties, exact sign-test p-value, correctness checks), per-run rows.
- `analysis.md` — readable tables of the same.

## Task-pack schema

`--task-pack` accepts a JSON array (or `{ "tasks": [...] }`). Each task:

```json
{
  "id": "my-real-task",
  "files": { "path/in/project": "file contents" },
  "turns": [{ "prompt": "Fix the failing test. Run node test.mjs and stop." }],
  "setupCommand": "git clone https://example.com/repo.git . && git checkout <commit>",
  "setupTimeoutMs": 300000,
  "checks": [
    { "name": "tests pass", "command": "node test.mjs", "expectExitCode": 0, "timeoutMs": 120000 },
    { "name": "assistant explains fix", "textIncludes": "fixed" }
  ],
  "expectedFailureArms": []
}
```

- `files` — initial project files written into the isolated sandbox before `setupCommand`.
- `turns` — one or more prompts. Use `{ "prompt": "...", "newSession": true }` to start a fresh
  OpenCode session for a recall/persistence test.
- `setupCommand` — trusted benchmark command run in the project directory before the agent
  starts (clone/checkout/install; inherits the benchmark process environment).
- `checks` — shell commands run after all turns in the project directory (exit code compared to
  `expectExitCode`, default 0) and/or `textIncludes` checks against concatenated assistant text.
  A task with no checks is marked failed.
- `expectedFailureArms` — optional list of arms where failure is expected (recorded in the
  result).

See [`examples/task-pack.example.json`](../examples/task-pack.example.json) for a minimal pack.

## Real-task benchmark notes

- **Cost.** For the built-in local suite, one 30-run repetition was about 1M prompt + 43k
  completion tokens (~$0.025 at DeepSeek V4.1 Flash preset rates). A 20-task real-repo pack
  with 3 arms and 3 reps is ~180 long runs and can cost $10–$100+ depending on model and task
  length; start with a small subset (`--tasks`) and one rep, then scale.
- **Sandboxing.** Each job runs in an isolated temp directory with redirected `HOME`/`XDG_*` and
  a local recording proxy. The API key is read from the environment or `opencode auth export`
  and passed only to the child OpenCode process. The proxy records provider-reported usage.
- **Limitations.** The orchestrator is a thin process scheduler; external real-repo tasks must
  provide their own setup and checks. `real-api-ab.mjs` currently runs a single provider model
  per job; pass `--model` to compare a different model. Results are only as good as the task
  pack and checks; check for test leakage/flakiness before trusting a pack.
- **Validation.** The infrastructure is covered by `--dry-run` and `node --check`; paid
  multi-rep runs are opt-in and not part of CI.
