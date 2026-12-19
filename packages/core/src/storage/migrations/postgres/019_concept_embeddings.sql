-- Loredesk PostgreSQL schema: optional concept embeddings for hybrid vector search (issue #51).
-- Off by default; populated only when an embedding provider is configured.
-- Never edit a migration after release; add a new numbered file instead.

CREATE TABLE concept_embeddings (
  concept_id    TEXT COLLATE "C" PRIMARY KEY REFERENCES concepts(id) ON DELETE CASCADE,
  content_hash  TEXT COLLATE "C" NOT NULL,
  model         TEXT COLLATE "C" NOT NULL,
  dimensions    INTEGER NOT NULL,
  embedding     BYTEA NOT NULL,
  updated_at    TEXT COLLATE "C" NOT NULL
);

CREATE INDEX concept_embeddings_model_dims ON concept_embeddings(model, dimensions);
