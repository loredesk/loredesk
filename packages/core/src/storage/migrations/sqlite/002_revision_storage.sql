-- Scale-ready revision storage (build plan T1.5).
-- ASSUMPTION: README documents concept_revisions.snapshot as "frontmatter + body".
-- From this migration on, snapshot holds the frontmatter only (still NULL = tombstone)
-- and the body lives in blobs (full text, once per distinct content, gzip) on every
-- 10th version or in body_delta (a compressed edit script against the previous
-- version) in between. Rows written before this migration keep the body inside
-- snapshot and are read as full revisions.

CREATE TABLE blobs (
  hash        TEXT PRIMARY KEY,                 -- sha256 hex of the uncompressed body
  data        BLOB NOT NULL                     -- gzip
);

ALTER TABLE concept_revisions ADD COLUMN body_hash TEXT REFERENCES blobs(hash);
ALTER TABLE concept_revisions ADD COLUMN body_delta BLOB;
