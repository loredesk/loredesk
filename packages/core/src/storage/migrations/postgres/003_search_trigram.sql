-- Loredesk PostgreSQL schema: full-text and trigram search index (build plan T1.6, issue #63).
-- Never edit a migration after release; add a new numbered file instead.

-- Serialize extension creation across parallel isolated schemas so concurrent migrations
-- never race on pg_extension with SQLSTATE 23505.
SELECT pg_advisory_xact_lock(hashtext('loredesk_extension_pg_trgm'));
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

CREATE TABLE concept_fts (
  concept_id       TEXT COLLATE "C" PRIMARY KEY REFERENCES concepts(id) ON DELETE CASCADE,
  id_text          TEXT COLLATE "C" NOT NULL,
  title_text       TEXT COLLATE "C" NOT NULL,
  description_text TEXT COLLATE "C" NOT NULL,
  tags_text        TEXT COLLATE "C" NOT NULL,
  body_text        TEXT COLLATE "C" NOT NULL,
  full_text        TEXT COLLATE "C" NOT NULL,
  search_tsv       TSVECTOR NOT NULL
);

CREATE INDEX concept_fts_tsv_idx ON concept_fts USING GIN (search_tsv);
CREATE INDEX concept_fts_trgm_idx ON concept_fts USING GIN (full_text public.gin_trgm_ops);

-- Backfill concepts written before this migration (idempotent). Text here is not run
-- through foldDiacritics (SQL cannot), mirroring SQLite 003_search_trigram.sql.
INSERT INTO concept_fts (
  concept_id,
  id_text,
  title_text,
  description_text,
  tags_text,
  body_text,
  full_text,
  search_tsv
)
WITH src AS (
  SELECT
    c.id AS concept_id,
    lower(c.id) AS id_text,
    lower(COALESCE(c.title, '')) AS title_text,
    lower(COALESCE(c.description, '')) AS description_text,
    lower(
      COALESCE(
        (SELECT string_agg(value, ' ') FROM jsonb_array_elements_text(c.tags::jsonb) AS value),
        ''
      )
    ) AS tags_text,
    lower(c.body) AS body_text
  FROM concepts c
)
SELECT
  concept_id,
  id_text,
  title_text,
  description_text,
  tags_text,
  body_text,
  id_text || E'\n' || title_text || E'\n' || description_text || E'\n' || tags_text || E'\n' || body_text,
  setweight(to_tsvector('simple', title_text), 'A')
    || setweight(to_tsvector('simple', description_text), 'B')
    || setweight(to_tsvector('simple', replace(tags_text || ' ' || id_text, '/', ' ')), 'C')
    || setweight(to_tsvector('simple', body_text), 'D')
FROM src
ON CONFLICT (concept_id) DO NOTHING;
