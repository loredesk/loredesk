-- Private short-term memory per actor; outside OKF, not versioned (build plan T2.7).

CREATE TABLE scratch (
  actor       TEXT NOT NULL REFERENCES actors(id),
  scope       TEXT NOT NULL CHECK (scope IN ('agent','task')),
  task_id     TEXT NOT NULL DEFAULT '',
  key         TEXT NOT NULL,
  value       TEXT NOT NULL,
  expires_at  TEXT,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (actor, scope, task_id, key)
);
CREATE INDEX scratch_expires ON scratch(expires_at) WHERE expires_at IS NOT NULL;
