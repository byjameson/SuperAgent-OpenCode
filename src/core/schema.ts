export const SCHEMA_VERSION = 2;

export const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL DEFAULT '',
  branch_id TEXT NOT NULL,
  parent_session_id TEXT,
  next_seq INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  message_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  seq INTEGER NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  content TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  delivery TEXT NOT NULL DEFAULT 'steer',
  state TEXT NOT NULL DEFAULT 'received',
  retry_count INTEGER NOT NULL DEFAULT 0,
  request_ref TEXT,
  error TEXT,
  received_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  delivered_at INTEGER,
  UNIQUE(session_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_messages_session_state ON messages(session_id, state, seq);
CREATE INDEX IF NOT EXISTS idx_messages_project ON messages(project_id, seq);

CREATE TABLE IF NOT EXISTS archived_messages (
  message_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL,
  content_json TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_archived_messages_session ON archived_messages(session_id, created_at);
CREATE VIRTUAL TABLE IF NOT EXISTS archived_messages_fts USING fts5(
  message_id UNINDEXED, session_id UNINDEXED, project_id UNINDEXED, text,
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS tool_outputs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  tool TEXT NOT NULL,
  call_id TEXT,
  message_id TEXT,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  exit_code INTEGER,
  bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tool_outputs_session ON tool_outputs(session_id, created_at);
CREATE VIRTUAL TABLE IF NOT EXISTS tool_outputs_fts USING fts5(
  id UNINDEXED, session_id UNINDEXED, project_id UNINDEXED, tool, content,
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL DEFAULT '',
  session_id TEXT,
  scope TEXT NOT NULL DEFAULT 'project',
  branch_id TEXT NOT NULL DEFAULT 'main',
  category TEXT NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  source_message_id TEXT,
  source_ref TEXT,
  importance REAL NOT NULL DEFAULT 0.5,
  confidence REAL NOT NULL DEFAULT 0.5,
  trust TEXT NOT NULL DEFAULT 'model',
  status TEXT NOT NULL DEFAULT 'active',
  task_id TEXT,
  related_json TEXT NOT NULL DEFAULT '[]',
  pinned INTEGER NOT NULL DEFAULT 0,
  verification TEXT NOT NULL DEFAULT 'unverified',
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_used_at INTEGER,
  use_count INTEGER NOT NULL DEFAULT 0,
  superseded_by TEXT,
  invalidated_reason TEXT,
  origin_session_id TEXT,
  origin_seq INTEGER,
  file_refs_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(project_id, scope, branch_id, status);
CREATE INDEX IF NOT EXISTS idx_memories_hash ON memories(project_id, scope, branch_id, content_hash);
CREATE INDEX IF NOT EXISTS idx_memories_source ON memories(source_message_id);
CREATE INDEX IF NOT EXISTS idx_memories_category ON memories(project_id, category);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  memory_id UNINDEXED, project_id UNINDEXED, category, content,
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS memory_versions (
  memory_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  change_reason TEXT,
  changed_by TEXT,
  source_message_id TEXT,
  PRIMARY KEY (memory_id, version)
);

CREATE TABLE IF NOT EXISTS memory_issues (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL DEFAULT '',
  memory_id TEXT,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolution TEXT
);
CREATE INDEX IF NOT EXISTS idx_issues_project_status ON memory_issues(project_id, status);

CREATE TABLE IF NOT EXISTS checkpoints (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  branch_id TEXT NOT NULL DEFAULT 'main',
  message_id TEXT,
  seq INTEGER,
  label TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  memory_snapshot_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_session ON checkpoints(session_id, created_at);

CREATE TABLE IF NOT EXISTS file_states (
  project_id TEXT NOT NULL,
  path TEXT NOT NULL,
  hash TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  mtime_ms INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, path)
);

CREATE TABLE IF NOT EXISTS memory_file_refs (
  memory_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  path TEXT NOT NULL,
  hash_at_write TEXT NOT NULL,
  PRIMARY KEY (memory_id, path)
);
CREATE INDEX IF NOT EXISTS idx_memory_file_refs_path ON memory_file_refs(project_id, path);

CREATE TABLE IF NOT EXISTS metric_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  session_id TEXT,
  project_id TEXT,
  provider TEXT,
  model TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL,
  data_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_metric_events_session ON metric_events(session_id, ts);
CREATE INDEX IF NOT EXISTS idx_metric_events_project ON metric_events(project_id, ts);
CREATE INDEX IF NOT EXISTS idx_metric_events_kind ON metric_events(kind, ts);
`;

/** Migration 2: project-scoped archive lookups (cold-start state check, history filters) and memory task/list indexes. */
export const SCHEMA_V2 = `
CREATE INDEX IF NOT EXISTS idx_archived_messages_project ON archived_messages(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_tool_outputs_project ON tool_outputs(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_tool_outputs_session_call ON tool_outputs(session_id, call_id, created_at);
CREATE INDEX IF NOT EXISTS idx_memories_project_status_order ON memories(project_id, status, pinned, importance, updated_at);
CREATE INDEX IF NOT EXISTS idx_memories_task ON memories(project_id, task_id);
`;

export const MIGRATIONS: Array<{ version: number; sql: string }> = [
  { version: 1, sql: SCHEMA_V1 },
  { version: 2, sql: SCHEMA_V2 },
];
