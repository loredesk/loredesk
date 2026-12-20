-- Loredesk schema v0.3, part 2: webhook notification channels and filter modes.
-- Never edit a migration after release; add a new numbered file instead.

ALTER TABLE webhooks ADD COLUMN channel TEXT NOT NULL DEFAULT 'generic'
  CHECK (channel IN ('generic', 'slack', 'discord'));
ALTER TABLE webhooks ADD COLUMN filter_mode TEXT NOT NULL DEFAULT 'all'
  CHECK (filter_mode IN ('all', 'blocking_human'));
