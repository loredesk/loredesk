-- Loredesk PostgreSQL schema v0.2, part 11: indexes for history retention and events archive cutoffs.
-- Never edit a migration after release; add a new numbered file instead.
CREATE INDEX IF NOT EXISTS events_at ON events(at);
CREATE INDEX IF NOT EXISTS changes_at ON changes(at);
