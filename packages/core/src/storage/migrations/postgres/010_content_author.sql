-- Loredesk PostgreSQL schema v0.2, part 4: track content author across reverts for sleep human protection.
-- Never edit a migration after release; add a new numbered file instead.
-- A programmatic post-SQL step (packages/core/src/storage/migration-steps.ts) runs inside the
-- same transaction after this SQL to resolve pre-upgrade revert chains (c-<n> and id@<version>,
-- including reverts of reverts), erring conservatively toward human protection when an id@<version>
-- target is ambiguous or no restored revision can be matched.

ALTER TABLE concept_revisions ADD COLUMN content_author TEXT COLLATE "C" REFERENCES actors(id);

UPDATE concept_revisions
SET content_author = (
  SELECT c.actor FROM changes c WHERE c.id = concept_revisions.change_id
)
WHERE content_author IS NULL;
