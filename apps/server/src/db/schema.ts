/**
 * SQLite schema + migrations, tracked with `PRAGMA user_version`.
 * Append new migrations to the end of MIGRATIONS – never edit an already shipped one.
 */
import type { DatabaseSync } from "node:sqlite";

const MIGRATIONS: string[] = [
  // v1 – initial schema
  `
  CREATE TABLE IF NOT EXISTS projects (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    root_path   TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS threads (
    id                    TEXT PRIMARY KEY,
    project_id            TEXT NOT NULL,
    title                 TEXT NOT NULL,
    mode                  TEXT NOT NULL DEFAULT 'solo',
    participant_agent_ids TEXT NOT NULL DEFAULT '[]',
    lead_agent_id         TEXT,
    status                TEXT NOT NULL DEFAULT 'idle',
    archived              INTEGER NOT NULL DEFAULT 0,
    pinned                INTEGER NOT NULL DEFAULT 0,
    created_at            INTEGER NOT NULL,
    updated_at            INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_threads_project ON threads(project_id, updated_at);

  CREATE TABLE IF NOT EXISTS messages (
    id           TEXT PRIMARY KEY,
    thread_id    TEXT NOT NULL,
    role         TEXT NOT NULL,
    agent_id     TEXT,
    to_agent_id  TEXT,
    visibility   TEXT NOT NULL DEFAULT 'public',
    parts        TEXT NOT NULL DEFAULT '[]',
    streaming    INTEGER NOT NULL DEFAULT 0,
    run_id       TEXT,
    reply_to_id  TEXT,
    usage        TEXT,
    created_at   INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at);

  CREATE TABLE IF NOT EXISTS agents (
    id               TEXT PRIMARY KEY,
    name             TEXT NOT NULL,
    avatar           TEXT NOT NULL,
    color            TEXT NOT NULL,
    role             TEXT NOT NULL,
    description      TEXT NOT NULL DEFAULT '',
    system_prompt    TEXT NOT NULL DEFAULT '',
    account_id       TEXT,
    model            TEXT,
    tools            TEXT NOT NULL DEFAULT '["*"]',
    permission_mode  TEXT NOT NULL DEFAULT 'ask',
    enabled          INTEGER NOT NULL DEFAULT 1,
    created_at       INTEGER NOT NULL,
    updated_at       INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id                   TEXT PRIMARY KEY,
    thread_id            TEXT NOT NULL,
    parent_task_id       TEXT,
    title                TEXT NOT NULL,
    description          TEXT NOT NULL DEFAULT '',
    assignee_agent_id    TEXT,
    created_by_agent_id  TEXT,
    status               TEXT NOT NULL DEFAULT 'todo',
    depends_on           TEXT NOT NULL DEFAULT '[]',
    result               TEXT,
    ord                  REAL NOT NULL DEFAULT 0,
    created_at           INTEGER NOT NULL,
    updated_at           INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_tasks_thread ON tasks(thread_id);

  CREATE TABLE IF NOT EXISTS runs (
    id          TEXT PRIMARY KEY,
    thread_id   TEXT NOT NULL,
    agent_id    TEXT NOT NULL,
    task_id     TEXT,
    status      TEXT NOT NULL,
    activity    TEXT,
    error       TEXT,
    usage       TEXT,
    started_at  INTEGER NOT NULL,
    ended_at    INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_runs_thread_status ON runs(thread_id, status);

  CREATE TABLE IF NOT EXISTS accounts (
    id              TEXT PRIMARY KEY,
    kind            TEXT NOT NULL,
    label           TEXT NOT NULL,
    auth_mode       TEXT NOT NULL,
    base_url        TEXT,
    has_secret      INTEGER NOT NULL DEFAULT 0,
    email           TEXT,
    options         TEXT,
    status          TEXT NOT NULL DEFAULT 'unknown',
    status_message  TEXT,
    models          TEXT NOT NULL DEFAULT '[]',
    default_model   TEXT,
    created_at      INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS connectors (
    id              TEXT PRIMARY KEY,
    kind            TEXT NOT NULL,
    label           TEXT NOT NULL,
    email           TEXT,
    status          TEXT NOT NULL DEFAULT 'unknown',
    status_message  TEXT,
    scopes          TEXT,
    config          TEXT,
    tools           TEXT,
    enabled         INTEGER NOT NULL DEFAULT 1,
    created_at      INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS attachments (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    mime        TEXT NOT NULL,
    size        INTEGER NOT NULL,
    path        TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS approval_rules (
    agent_id    TEXT NOT NULL,
    tool        TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (agent_id, tool)
  );

  CREATE TABLE IF NOT EXISTS settings (
    id    INTEGER PRIMARY KEY CHECK (id = 1),
    data  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS kv (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL,
    updated_at  INTEGER NOT NULL
  );
  `,
  // v2 – per-chat mode / effort / model, and a usage log that outlives deleted chats
  `
  ALTER TABLE threads ADD COLUMN chat_mode TEXT;
  ALTER TABLE threads ADD COLUMN effort TEXT;
  ALTER TABLE threads ADD COLUMN model TEXT;
  ALTER TABLE runs ADD COLUMN account_id TEXT;
  ALTER TABLE runs ADD COLUMN model TEXT;
  ALTER TABLE runs ADD COLUMN chat_mode TEXT;

  CREATE TABLE IF NOT EXISTS usage_log (
    run_id         TEXT PRIMARY KEY,
    thread_id      TEXT NOT NULL,
    thread_title   TEXT NOT NULL DEFAULT '',
    project_id     TEXT,
    agent_id       TEXT NOT NULL,
    agent_name     TEXT NOT NULL DEFAULT '',
    account_id     TEXT,
    account_label  TEXT NOT NULL DEFAULT '',
    kind           TEXT,
    model          TEXT NOT NULL DEFAULT '',
    input_tokens   INTEGER NOT NULL DEFAULT 0,
    cached_tokens  INTEGER NOT NULL DEFAULT 0,
    output_tokens  INTEGER NOT NULL DEFAULT 0,
    cost_usd       REAL,
    created_at     INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_log(created_at);

  INSERT OR IGNORE INTO usage_log
    SELECT r.id, r.thread_id, COALESCE(t.title, ''), t.project_id, r.agent_id, COALESCE(a.name, ''), a.account_id, COALESCE(c.label, ''), c.kind,
           COALESCE(a.model, c.default_model, ''),
           COALESCE(json_extract(r.usage, '$.inputTokens'), 0), 0, COALESCE(json_extract(r.usage, '$.outputTokens'), 0),
           json_extract(r.usage, '$.costUsd'), r.started_at
    FROM runs r
    LEFT JOIN threads t ON t.id = r.thread_id
    LEFT JOIN agents a ON a.id = r.agent_id
    LEFT JOIN accounts c ON c.id = a.account_id
    WHERE r.usage IS NOT NULL;
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

/** Apply pending migrations. Each migration runs in its own transaction. */
export function migrate(db: DatabaseSync): void {
  try {
    db.exec("PRAGMA journal_mode = WAL");
  } catch {
    /* in-memory / read-only dbs: ignore */
  }
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA synchronous = NORMAL");

  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  const current = Number(row?.user_version ?? 0);
  if (current > MIGRATIONS.length) {
    throw new Error(
      `HipIDE database schema v${current} is newer than this build supports (v${MIGRATIONS.length}). Please update HipIDE.`,
    );
  }
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw new Error(`Database migration v${v + 1} failed: ${(err as Error).message}`);
    }
  }
}
