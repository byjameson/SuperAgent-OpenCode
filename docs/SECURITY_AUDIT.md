# Security audit and encryption options

Last reviewed: 2027-01-01. This is a self-audit of the SuperAgent codebase and published packages, not an independent third-party penetration test.

## Dependency and supply-chain audit

- **Runtime dependencies: zero** (`package.json` has no `dependencies`; `node:sqlite`, `node:fs`, `node:crypto`, `node:path`, etc. are built-ins). `npm audit --omit=dev` reports 0 vulnerabilities.
- **No network calls from the core or adapters.** Only the opt-in `benchmark/real-api-ab.mjs` script talks to a provider; it reads credentials into child-process memory and redacts keys from logs/results.
- **No telemetry, analytics, or auto-update mechanism.**
- **Package contents** are constrained with `files` and verified with `npm pack --dry-run`; no `.env`, auth files, or local databases are included.
- **Npm publishing** uses temporary granular tokens created and deleted for each release; no long-lived npm token is stored in the repo.

## Data at rest and encryption options

| Data | Default | Protection options |
|---|---|---|
| Live SQLite DB (`memory.db`) | Plaintext local file | OS disk encryption / restricted filesystem permissions; on POSIX the DB directory is chmod `0700` and DB file `0600` by the engine (best-effort) |
| Backups | Plaintext SQLite snapshot via `superagent backup <dest>` | **Encrypted backup**: `superagent backup <dest> --encrypt` uses AES-256-GCM with a scrypt-derived key from `ADAPTIVE_MEMORY_BACKUP_KEY` (>= 8 chars, never logged). `restore-backup <src> <dest>` validates the magic/decryption tag before writing |
| Archived messages/tool outputs and memory content | Lossless raw text by default | Set `retention.redactSecrets: true` (already true in `examples/config.json`) to redact common API keys/tokens/Bearer headers/private keys/password assignments at ingest; optional `retention.redactionPatterns` adds custom regexes. Redaction is pattern-based, not entropy-based |
| Retention | Unlimited (lossless) | Opt-in caps: `retention.maxArchivedMessages`, `maxToolOutputs`, `maxMetricEvents`, `maxMetricAgeDays`; CLI `prune` / `vacuum` |
| Local DB encryption | Not encrypted by the engine | Not built in without native SQLite encryption; use OS disk encryption or store the data directory on an encrypted volume. Encrypted backups are supported today |

## Trust boundaries

- The model cannot self-assign `user`/`project`/`system`/`developer` trust or pin records without provenance grounded in an original user message or archived tool output. Rewriting a trusted record downgrades it to `model` and unpins it.
- Tool operations are filtered to the caller's project and session/branch. The operator CLI and direct `MemoryEngine`/`MemoryStore` APIs are trusted local operator surfaces.
- **Prompt injection through stored content is still possible**: a model that reads untrusted file content and stores it as a `model`-trust record can later see that text in the memory block. Trust labels/provenance are signals, not a sandbox. Review memory with `superagent memories` / `superagent verify` when working with untrusted input.
- Plugin hooks and MCP servers run with the user's local privileges. Review and trust plugin hooks in Codex/Claude Code; keep the data directory private to the OS user.

## Hardening checklist for users

1. Enable secret redaction: set `"retention": { "redactSecrets": true }` in `<dataDir>/config.json` (default in `examples/config.json`).
2. Keep the data directory on an encrypted disk; restrict filesystem access to your OS user.
3. Take encrypted backups with `ADAPTIVE_MEMORY_BACKUP_KEY` set: `superagent backup <dest> --encrypt`; test `restore-backup` periodically.
4. Use opt-in retention caps if you do not need an unlimited archive.
5. Do not store secrets in memory records; redaction is best-effort pattern matching.
6. Run `npm run security:audit` after pulling changes (verifies zero-vulnerability runtime dependency tree).
7. Review plugin/hook trust prompts before enabling them in Codex/Claude Code.

## Known gaps

- No independent security audit/pen test yet.
- No live-DB transparent encryption (only encrypted backups + OS disk encryption).
- Redaction is pattern-based; novel secret formats can slip through.
- Concurrent multi-process use is supported by SQLite WAL/busy timeout but has no cross-process lock around multi-step operations.
- Pre-1.0: security fixes target the latest commit on the default branch only.
