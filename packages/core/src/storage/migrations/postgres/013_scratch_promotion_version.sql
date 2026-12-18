-- Loredesk PostgreSQL schema v0.2, part 7: tie scratch_promotions markers to the promoted concept revision version.
-- Never edit a migration after release; add a new numbered file instead.

ALTER TABLE scratch_promotions ADD COLUMN concept_version BIGINT;

UPDATE scratch_promotions
SET concept_version = (
  SELECT MIN(r.version)
  FROM concept_revisions r
  WHERE r.concept_id = scratch_promotions.concept_id
    AND r.change_id = scratch_promotions.change_id
    AND r.snapshot IS NOT NULL
)
WHERE concept_version IS NULL;
