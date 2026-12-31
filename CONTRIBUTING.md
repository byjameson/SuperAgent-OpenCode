# Contributing

Thanks for considering a contribution. This project is a local-first memory engine for coding agents; the core (`src/core/`) must stay harness-agnostic and free of runtime dependencies.

## Ground rules

- **Zero runtime dependencies in the core.** Node.js >= 24 built-ins only (`node:sqlite`, `node:fs`, `node:crypto`, ...). `typescript` and `@types/node` are dev-only.
- **No network, telemetry, or hidden API calls** from the core or the adapter. Network access belongs only to the opt-in benchmark scripts.
- **No second LLM or embedding provider.** Memory selection, search, compaction reconstruction and verification are deterministic. Semantic judgement stays with the main agent through the `memory`, `memory_search` and `history` tools.
- **No harness imports in `src/core/`.** OpenCode-specific code lives in `src/adapters/opencode/`.
- **Safety invariants are not negotiable:** model/tool writes cannot self-promote trust or pin without provenance; id-based retrieval/mutations stay inside the caller's project and session/branch; old content is archived, never silently destroyed; user messages and unarchived content are never dropped.
- **Do not commit credentials, personal access tokens, local configs, databases, or benchmark proxy logs.** The benchmark reads credentials from the environment or `opencode auth export` into process memory only.

## Development setup

```powershell
npm install          # dev dependencies only
npm run typecheck    # tsc --noEmit
npm run build        # compile src/ -> dist/ (npm package exports/bin and GitHub installs use dist/; commit the rebuilt dist/ with source changes)
npm test             # node:test unit/integration suite (offline)
npm pack --dry-run   # verifies the publishable tarball (runs build via prepack)
```

Optional free checks (need a local OpenCode v2.5.1 binary for the E2E ones):

```powershell
npm run bench:offline -- --no-write
npm run bench:task-focus -- --no-write
npm run e2e:opencode
npm run e2e:compaction
```

The paid real-API benchmark (`npm run bench:real -- ...`) is opt-in. It is not required for normal contributions; never lower the budget caps just to make it finish.

## Making changes

- **Token-affecting or selection changes:** update the relevant benchmark scripts and `docs/BENCHMARK*.md` numbers with freshly generated output. Be explicit about whether numbers are simulated (`chars/4` estimator) or provider-reported.
- **Configuration changes:** update `src/core/config.ts` defaults, `src/core/types.ts` / `src/core/memory-types.ts` where needed, `examples/config.json`, `docs/INSTALL.md`, and tests.
- **Behaviour changes:** update `docs/ARCHITECTURE.md`; add any new verified gap or caveat to `docs/KNOWN_LIMITATIONS.md`. Keep claims in `README.md` backed by a test or benchmark.
- **New tests:** add them to the appropriate file in `tests/` (or a new `tests/*.test.ts`). Tests must be offline, deterministic and clean up temporary directories. Do not require OpenCode or an API key.
- **Docs:** keep English consistent with the existing docs. Do not overstate what was measured.

## Pull request checklist

1. `npm run typecheck` is clean.
2. `npm run build` succeeds and `npm pack --dry-run` produces the tarball (dist/ exports/bin work under Node 24; Node refuses `.ts` type-stripping inside `node_modules`).
3. `npm test` passes (all tests, no new skips).
4. `npm run bench:offline -- --no-write` and `npm run bench:task-focus -- --no-write` exit 0.
5. Docs/config/examples are updated for user-visible changes.
6. No secrets, DB files, logs, or personal paths are included.

## Reporting bugs and requesting features

Open a GitHub issue with reproduction steps, expected vs actual behaviour, Node/OpenCode versions, and relevant (redacted) config. For security issues, follow [`SECURITY.md`](SECURITY.md) instead of opening a public issue.
