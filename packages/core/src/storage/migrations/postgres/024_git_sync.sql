-- Loredesk PostgreSQL schema v0.8, part 2: Git sync (OKF bundle mirror on publish).
-- Never edit a migration after release; add a new numbered file instead.

CREATE TABLE IF NOT EXISTS git_sync_config (
  id                   TEXT COLLATE "C" PRIMARY KEY,
  enabled              BIGINT NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  remote_url           TEXT COLLATE "C" NOT NULL DEFAULT '',
  branch               TEXT COLLATE "C" NOT NULL DEFAULT 'main',
  subdir               TEXT COLLATE "C" NOT NULL DEFAULT '',
  include_drafts       BIGINT NOT NULL DEFAULT 0 CHECK (include_drafts IN (0, 1)),
  commit_author_name   TEXT COLLATE "C" NOT NULL DEFAULT 'Loredesk',
  commit_author_email  TEXT COLLATE "C" NOT NULL DEFAULT 'loredesk@local',
  commit_message       TEXT COLLATE "C" NOT NULL DEFAULT 'chore(okf): sync knowledge bundle',
  auth_token           TEXT COLLATE "C",
  allow_local_remote   BIGINT NOT NULL DEFAULT 0 CHECK (allow_local_remote IN (0, 1)),
  last_event_seq       BIGINT NOT NULL DEFAULT 0,
  last_sync_at         TEXT COLLATE "C",
  last_sync_status     TEXT COLLATE "C" CHECK (last_sync_status IS NULL OR last_sync_status IN ('ok', 'noop', 'error')),
  last_commit_sha      TEXT COLLATE "C",
  last_error           TEXT COLLATE "C",
  consecutive_failures BIGINT NOT NULL DEFAULT 0,
  updated_at           TEXT COLLATE "C" NOT NULL,
  updated_by           TEXT COLLATE "C"
);
