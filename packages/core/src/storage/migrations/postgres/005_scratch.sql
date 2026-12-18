-- Loredesk PostgreSQL schema: private short-term memory per actor; outside OKF, not versioned (build plan T2.7).
-- Never edit a migration after release; add a new numbered file instead.

CREATE TABLE scratch (
  actor       TEXT COLLATE "C" NOT NULL REFERENCES actors(id),
  scope       TEXT COLLATE "C" NOT NULL CHECK (scope IN ('agent','task')),
  task_id     TEXT COLLATE "C" NOT NULL DEFAULT '',
  key         TEXT COLLATE "C" NOT NULL,
  value       TEXT COLLATE "C" NOT NULL,
  expires_at  TEXT COLLATE "C",
  updated_at  TEXT COLLATE "C" NOT NULL,
  PRIMARY KEY (actor, scope, task_id, key)
);
CREATE INDEX scratch_expires ON scratch(expires_at) WHERE expires_at IS NOT NULL;
