-- Loredesk schema v0.8, part 2: Git sync (OKF bundle mirror on publish).
-- Never edit a migration after release; add a new numbered file instead.

CREATE TABLE IF NOT EXISTS git_sync_config (
  id                   TEXT PRIMARY KEY,
  enabled              INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  remote_url           TEXT NOT NULL DEFAULT '',
  branch               TEXT NOT NULL DEFAULT 'main',
  subdir               TEXT NOT NULL DEFAULT '',
  include_drafts       INTEGER NOT NULL DEFAULT 0 CHECK (include_drafts IN (0, 1)),
  commit_author_name   TEXT NOT NULL DEFAULT 'Loredesk',
  commit_author_email  TEXT NOT NULL DEFAULT 'loredesk@local',
  commit_message       TEXT NOT NULL DEFAULT 'chore(okf): sync knowledge bundle',
  auth_token           TEXT,
  allow_local_remote   INTEGER NOT NULL DEFAULT 0 CHECK (allow_local_remote IN (0, 1)),
  last_event_seq       INTEGER NOT NULL DEFAULT 0,
  last_sync_at         TEXT,
  last_sync_status     TEXT CHECK (last_sync_status IS NULL OR last_sync_status IN ('ok', 'noop', 'error')),
  last_commit_sha      TEXT,
  last_error           TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  updated_at           TEXT NOT NULL,
  updated_by           TEXT
);
