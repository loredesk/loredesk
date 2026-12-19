-- Loredesk SQLite schema: optional concept vectors for hybrid vector search (issue #51).
-- Off by default; populated only when an embedding provider is configured.
-- Never edit a migration after release; add a new numbered file instead.

CREATE TABLE IF NOT EXISTS concept_vectors (
  concept_id    TEXT PRIMARY KEY REFERENCES concepts(id) ON DELETE CASCADE,
  content_hash  TEXT NOT NULL,
  model         TEXT NOT NULL,
  dimensions    INTEGER NOT NULL,
  embedding     BLOB NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS concept_vectors_model_dims ON concept_vectors(model, dimensions);
