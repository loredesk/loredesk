-- Loredesk PostgreSQL schema v0.8, part 3: server-side provenance of sleep proposals (#016).
-- Never edit a migration after release; add a new numbered file instead.
--
-- A concept is treated as a SleepProposal by the review paths only when its id is
-- recorded here. Rows are inserted only by sleep transactions (and by admin/local
-- bundle imports); ordinary concept writes can neither create nor edit proposals.

CREATE TABLE IF NOT EXISTS sleep_proposal_origins (
  concept_id TEXT COLLATE "C" PRIMARY KEY
);

-- Backfill: existing proposals whose earliest retained revision was written by a
-- sleep transaction or by a bundle import.
INSERT INTO sleep_proposal_origins (concept_id)
SELECT c.id
FROM concepts c
JOIN concept_revisions r ON r.concept_id = c.id
JOIN changes ch ON ch.id = r.change_id
WHERE c.type = 'SleepProposal'
  AND ch.kind IN ('sleep', 'import')
  AND r.version = (SELECT MIN(r2.version) FROM concept_revisions r2 WHERE r2.concept_id = c.id)
ON CONFLICT (concept_id) DO NOTHING;
