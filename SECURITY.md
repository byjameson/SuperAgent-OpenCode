# Security policy

## Reporting a vulnerability

Please **do not** open a public issue for a vulnerability that could lead to data exposure, trust-boundary bypass, arbitrary file access, or credential leakage. Use the repository's private GitHub security advisory ("Report a vulnerability") and include:

- affected version/commit,
- steps to reproduce or a proof of concept,
- impact and any suggested mitigation.

You can expect an acknowledgement within a few days. There is no bug bounty program.

See [`docs/SECURITY_AUDIT.md`](docs/SECURITY_AUDIT.md) for the current self-audit, dependency/supply-chain review, encryption options, and user hardening checklist.

## Security model and scope

This project is designed as a **local, single-user memory layer**. It is not a sandbox and does not try to defend against a malicious host or a compromised model.

- **Local data only.** Memory, archive and metrics are stored in a plaintext SQLite database under the configured data directory (default `~/.superagent/engine`). Pattern-based secret redaction (`retention.redactSecrets`), opt-in retention pruning, and AES-256-GCM encrypted backups are available, but the live database itself is not encrypted by default. Anyone who can read that directory or its plain backups can read everything stored there.
- **No telemetry / no network from core.** The core and the OpenCode adapter make no network calls and never read API keys. Only the opt-in `benchmark/real-api-ab.mjs` script talks to a provider; it reads the key from the environment or `opencode auth export` into child-process memory and is intended not to write it to logs or results.
- **Trust isolation.** The model cannot self-assign `user`/`project`/`system`/`developer` trust or pin records without provenance grounded in an original user message or archived tool output. Rewriting a trusted record downgrades it to `model` and unpins it (recorded with a `trust_downgrade` event). Id-based tool operations (`retrieve`, `update`, `merge`, `invalidate`, `archive`, `supersede`, `repair`, `history source/retrieve`) are filtered to the caller's project and session/branch.
- **Prompt injection is still possible through memory content.** A model that reads untrusted file content and stores it as a `model`-trust record can later see that text in the memory block. Trust labels and provenance help the model and operator, but they are not a guarantee against prompt injection. Review memory with the CLI (`npm run cli -- memories`, `verify`) when working with untrusted input.
- **No privilege separation.** The operator CLI and direct `MemoryEngine`/`MemoryStore` APIs are trusted operator surfaces and are not restricted by project/session visibility.
- **Best-effort adapter.** Engine failures in adapter hooks are caught so they do not break an agent session; that favors availability over failing loudly.

## Supported versions

The project is pre-1.0; security fixes are applied to the latest commit on the default branch only.
