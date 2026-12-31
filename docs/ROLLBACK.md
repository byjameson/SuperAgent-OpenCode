# Rollback, backup and recovery

The engine can be rolled back at several levels without ever touching your project files, your global OpenCode configuration, or deleting history versions.

## 1. Turn the plugin off

- Quick switch: set `"enabled": false` in `<dataDir>/config.json`. On the next OpenCode process start the adapter registers nothing and does nothing.
- Full removal from a project: delete `<project>/.opencode/plugins/superagent/`. Nothing else in OpenCode was modified.
- Data is separate from the plugin: remove the data directory only if you also want to delete memory/archive (default `~/.superagent/engine`). Take a backup first.

## 2. Roll back memory state (checkpoints)

Every accepted user prompt creates a memory checkpoint **before** it is processed (snapshot of project/global/current-branch records). Two ways to roll back:

- **OpenCode session revert:** when OpenCode emits `session.revert.committed` for a message, the adapter finds the matching checkpoint by message id (or by journal `seq` when the harness only reports a sequence) and rolls it back. If no checkpoint matches (for example reverting to an assistant message or a synthetic checkpoint message), the engine does nothing and records `revert_checkpoint_unmatched` in metrics.
- **Manual CLI:**

```powershell
npm run cli -- checkpoints --session <sessionId> --data-dir <dir>
npm run cli -- rollback <checkpointId> --data-dir <dir>
```

What rollback does:

1. Restores snapshot records whose content/category/importance/confidence/pinned/status/verification/related/file references changed after the checkpoint (a new version is written; old versions stay in `memory_versions`).
2. Archives records created after the checkpoint **by the checkpoint's session/branch** while serving that prompt (`originSessionId` matches, and `originSeq >= checkpoint.seq`, falling back to `createdAt >= checkpoint.createdAt` when sequences are unavailable). Records that already existed at checkpoint time are protected by snapshot membership.
3. Writes a `checkpoint_rollback` metric event with `{checkpointId, restored, archived}`.

What rollback never does: touch files on disk, delete versions, or roll back memory created concurrently by a different session or branch. Project/global records changed by another session after the checkpoint are restored to the snapshot state only if they are part of the snapshot and differ (flagged as restored); concurrent unrelated additions with a different `originSessionId` are left alone.

## 3. Fork behaviour

On `session.forked`, the child session gets its own branch id and a copy of the parent's branch-local (session-scope) records. Project/global memory stays shared. Writes in the child never modify the parent branch's session records, so abandoning a forked experiment does not pollute the original session.

## 4. Backup and restore

```powershell
# consistent SQLite snapshot (VACUUM INTO), safe while OpenCode is running
npm run cli -- backup D:\backups\memory-2026-12-23.db --data-dir "$HOME\.superagent\engine"

# encrypted backup (AES-256-GCM + scrypt; key comes only from env, never logged)
$env:ADAPTIVE_MEMORY_BACKUP_KEY = "use-a-long-random-passphrase"
npm run cli -- backup D:\backups\memory-2026-12-23.enc --encrypt --data-dir "$HOME\.superagent\engine"
npm run cli -- restore-backup D:\backups\memory-2026-12-23.enc D:\restore\memory.db
$env:ADAPTIVE_MEMORY_BACKUP_KEY = ""
```

To restore: close OpenCode processes using the data directory. For a plain backup, replace `<dataDir>/memory.db` with the backup file (remove stale `memory.db-wal`/`memory.db-shm` files next to it), then reopen; for an encrypted backup use `restore-backup <src> <dest.db>` with `ADAPTIVE_MEMORY_BACKUP_KEY` set (it validates the magic/AEAD tag and SQLite header before writing), then replace `memory.db` with the restored file. Restoring an older backup discards everything written after that backup (memory, archive, checkpoints, metrics). The live database remains plaintext SQLite, so use OS disk encryption for at-rest protection of the running store.

Schema migrations run automatically on open and are versioned (`PRAGMA user_version`). Opening a database created by a newer schema version fails with a clear error instead of corrupting it — restore the matching backup or upgrade the code.

## 5. Fixing bad memory without a full rollback

- Run checks: `npm run cli -- verify --project <projectId> --data-dir <dir>`. It reports stale tracked files, missing provenance, conflicting pinned instructions, duplicates and low-confidence active records.
- Apply evidence-based repairs (see `RepairOp` in `src/core/verification.ts`): `{ "id": "...", "action": "update" | "invalidate" | "archive" | "supersede", "patch"?: {...}, "newRecord"?: {...}, "evidenceMessageIds": ["..."], "reason": "..." }`. Pass a JSON array via `--ops file.json` or stdin (`--ops -`). Repair attempts are bounded by `verification.maxRepairAttempts`.
- The agent can do the same through the `memory` tool (`op: "repair"`, `op: "verify"`, `op: "invalidate"`, `op: "supersede"`), always with evidence message ids from the archive.
- Archived/invalidated records are never deleted; `memory_search` with `include_archived` or status filters can still find them, and `history` can retrieve original messages/tool outputs by reference.

## 6. Emergency compaction fallback

If deterministic compaction reconstruction throws:

- with `compaction.fallbackEnabled: true` (default) the adapter leaves the event untouched so OpenCode's native compaction can run, and records `compaction_native_fallback`;
- with `fallbackEnabled: false` the adapter supplies a minimal safe summary (pointing the model at `memory_search` and `history`) instead of letting a summary LLM call run.

To get native LLM compaction back unconditionally, set `"compaction": { "replaceNative": false }`; the adapter then only archives compaction input and records `compaction_native_allowed`.
