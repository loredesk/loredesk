-- Loredesk PostgreSQL schema: scale-ready revision storage (build plan T1.5).
-- Never edit a migration after release; add a new numbered file instead.
-- Snapshot holds frontmatter only (NULL = tombstone); bodies live in blobs
-- (full text, once per distinct content, gzip) on every 10th version or in
-- body_delta (a compressed edit script against the previous version) in between.

CREATE TABLE blobs (
  hash        TEXT COLLATE "C" PRIMARY KEY,     -- sha256 hex of the uncompressed body
  data        BYTEA NOT NULL                    -- gzip
);

ALTER TABLE concept_revisions ADD COLUMN body_hash TEXT COLLATE "C" REFERENCES blobs(hash);
ALTER TABLE concept_revisions ADD COLUMN body_delta BYTEA;
