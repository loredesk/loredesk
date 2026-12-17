-- Loredesk schema v0.2, part 3: per-change metadata history for sleep revert.
-- Never edit a migration after release; add a new numbered file instead.

-- Records before/after metadata changes (link weight/kind, concept salience, section descriptions)
-- made within a change so `revert c-<n>` restores exact prior values atomically.
CREATE TABLE change_meta (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  change_id          INTEGER NOT NULL REFERENCES changes(id),
  kind               TEXT NOT NULL CHECK (kind IN ('link', 'salience', 'section')),
  src                TEXT NOT NULL,
  dst                TEXT NOT NULL DEFAULT '',
  before_weight      REAL,
  before_kind        TEXT,
  after_weight       REAL,
  after_kind         TEXT,
  before_salience    REAL,
  after_salience     REAL,
  before_description TEXT,
  after_description  TEXT
);
CREATE INDEX change_meta_change ON change_meta(change_id);
