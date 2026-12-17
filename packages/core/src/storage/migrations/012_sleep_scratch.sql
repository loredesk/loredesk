-- Loredesk schema v0.2, part 6: opt-in scratchpad promotion during sleep.
-- Never edit a migration after release; add a new numbered file instead.

ALTER TABLE sleeps ADD COLUMN reads_scratch INTEGER NOT NULL DEFAULT 0 CHECK (reads_scratch IN (0, 1));

-- Tracks scratch entries promoted into draft concepts during sleep commits so
-- unchanged entries whose target concept is still live are not re-proposed.
CREATE TABLE scratch_promotions (
  id          INTEGER PRIMARY KEY,
  change_id   INTEGER NOT NULL REFERENCES changes(id),
  actor       TEXT NOT NULL,
  scope       TEXT NOT NULL CHECK (scope IN ('agent', 'task')),
  task_id     TEXT NOT NULL DEFAULT '',
  key         TEXT NOT NULL,
  value_hash  TEXT NOT NULL,
  concept_id  TEXT NOT NULL,
  promoted_at TEXT NOT NULL
);
CREATE INDEX scratch_promotions_lookup ON scratch_promotions(actor, scope, task_id, key, value_hash);
CREATE INDEX scratch_promotions_concept ON scratch_promotions(concept_id);
