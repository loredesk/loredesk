-- Record the live lease holder at event time so inbox reads after lease expiry
-- retain events that occurred while the actor held the lease.

ALTER TABLE events ADD COLUMN lease_owner TEXT;
