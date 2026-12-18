-- Loredesk PostgreSQL schema v0.2, part 5: sleep limits on sleeps rows and persistent scheduler/desk settings.
-- Never edit a migration after release; add a new numbered file instead.

ALTER TABLE sleeps ADD COLUMN max_ops BIGINT NOT NULL DEFAULT 200;
ALTER TABLE sleeps ADD COLUMN protect TEXT COLLATE "C" NOT NULL DEFAULT 'human' CHECK (protect IN ('human', 'none'));

-- Durable key-value store for host-side runtime config and scheduler state
-- (last configured sleep triggers, sleep.due deduplication state, first-tick anchor).
CREATE TABLE desk_settings (
  key        TEXT COLLATE "C" PRIMARY KEY,
  value      TEXT COLLATE "C" NOT NULL,
  updated_at TEXT COLLATE "C" NOT NULL
);
