-- Loredesk schema v0.2, part 2: sleep cycles and per-actor roles.
-- Never edit a migration after release; add a new numbered file instead.

-- Sleep cycles
CREATE TABLE sleeps (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  actor        TEXT NOT NULL REFERENCES actors(id),
  state        TEXT NOT NULL CHECK (state IN ('running','committed','aborted')),
  since_change INTEGER NOT NULL,                -- packet covers changes after this one
  head_change  INTEGER NOT NULL,                -- head change id when packet was computed
  lease_until  TEXT NOT NULL,
  packet       TEXT NOT NULL,                   -- JSON dream packet
  ops          TEXT NOT NULL DEFAULT '[]',      -- staged ops, applied on sleep_end
  change_id    INTEGER REFERENCES changes(id),  -- set on commit
  report_id    TEXT REFERENCES concepts(id),    -- sleep/<date> dream journal
  started_at   TEXT NOT NULL,
  ended_at     TEXT
);
CREATE INDEX sleeps_state_id ON sleeps(state, id);

-- Host-granted per-actor roles (e.g. 'sleeper')
CREATE TABLE actor_roles (
  actor      TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('sleeper')),
  granted_at TEXT NOT NULL,
  PRIMARY KEY (actor, role)
);
