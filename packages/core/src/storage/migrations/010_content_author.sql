-- Loredesk schema v0.2, part 4: track content author across reverts for sleep human protection.
-- Never edit a migration after release; add a new numbered file instead.

ALTER TABLE concept_revisions ADD COLUMN content_author TEXT REFERENCES actors(id);

UPDATE concept_revisions
SET content_author = (
  SELECT c.actor FROM changes c WHERE c.id = concept_revisions.change_id
)
WHERE content_author IS NULL;
