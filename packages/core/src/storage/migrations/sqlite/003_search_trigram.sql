-- Second full-text index for partial and fuzzy matches (build plan T1.6).
-- ASSUMPTION: README lists one concepts_fts table; search fuses this trigram index
-- with the word index (README "search": two indexes fused with RRF).
CREATE VIRTUAL TABLE concepts_fts_tri USING fts5(
  id, title, description, tags, body,
  content='', contentless_delete=1,
  tokenize='trigram remove_diacritics 1'
);

-- Backfill concepts written before this migration. Text here is not run through
-- foldDiacritics (SQL cannot), so letters such as "ł" match only after the next write.
INSERT INTO concepts_fts_tri (rowid, id, title, description, tags, body)
SELECT cs.rid, c.id, COALESCE(c.title, ''), COALESCE(c.description, ''),
       (SELECT COALESCE(group_concat(value, ' '), '') FROM json_each(c.tags)), c.body
FROM concepts c JOIN concept_search cs ON cs.concept_id = c.id;
