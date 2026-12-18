-- Loredesk schema v0.2, part 5: sleep limits on sleeps rows and persistent scheduler/desk settings.
-- Never edit a migration after release; add a new numbered file instead.

ALTER TABLE sleeps ADD COLUMN max_ops INTEGER NOT NULL DEFAULT 200;
ALTER TABLE sleeps ADD COLUMN protect TEXT NOT NULL DEFAULT 'human' CHECK (protect IN ('human', 'none'));

-- Durable key-value store for host-side runtime config and scheduler state
-- (last configured sleep triggers, sleep.due deduplication state, first-tick anchor).
CREATE TABLE desk_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
