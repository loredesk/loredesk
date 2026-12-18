-- Loredesk PostgreSQL schema: record the live lease holder at event time so inbox
-- reads after lease expiry retain events that occurred while the actor held the lease.
-- Never edit a migration after release; add a new numbered file instead.

ALTER TABLE events ADD COLUMN lease_owner TEXT COLLATE "C";
