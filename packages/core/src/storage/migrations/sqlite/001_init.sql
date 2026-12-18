-- Loredesk schema v0.1, part 1. See README "Data model".
-- Never edit a migration after release; add a new numbered file instead.

CREATE TABLE actors (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('agent','human')),
  name        TEXT NOT NULL,
  token_hash  TEXT,
  created_at  TEXT NOT NULL
);

CREATE TABLE concepts (
  id          TEXT PRIMARY KEY,
  type        TEXT NOT NULL,
  title       TEXT,
  description TEXT,
  resource    TEXT,
  tags        TEXT NOT NULL DEFAULT '[]',
  timestamp   TEXT,
  extra       TEXT NOT NULL DEFAULT '{}',
  body        TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'published'
              CHECK (status IN ('draft','published','archived')),
  author      TEXT REFERENCES actors(id),
  version     INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX concepts_type ON concepts(type);

CREATE TABLE changes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  actor       TEXT REFERENCES actors(id),
  kind        TEXT NOT NULL CHECK (kind IN ('write','import','revert','sleep','task')),
  message     TEXT,
  reverts     INTEGER REFERENCES changes(id)
);

CREATE TABLE concept_revisions (
  concept_id  TEXT NOT NULL,
  version     INTEGER NOT NULL,
  change_id   INTEGER NOT NULL REFERENCES changes(id),
  snapshot    TEXT,
  PRIMARY KEY (concept_id, version)
);
CREATE INDEX revisions_change ON concept_revisions(change_id);

CREATE TABLE tags (
  name        TEXT PRIMARY KEY,
  change_id   INTEGER NOT NULL REFERENCES changes(id),
  created_by  TEXT,
  created_at  TEXT NOT NULL
);

CREATE TABLE links (
  src         TEXT NOT NULL REFERENCES concepts(id) ON DELETE CASCADE,
  dst         TEXT NOT NULL,
  label       TEXT,
  weight      REAL NOT NULL DEFAULT 0.5,
  kind        TEXT,
  PRIMARY KEY (src, dst, label)
);
CREATE INDEX links_dst ON links(dst);

-- ASSUMPTION: README declares concepts_fts as external content over concepts.rowid.
-- We use a contentless index fed with normalised text instead: SQLite's unicode61
-- tokenizer does not fold letters such as Polish "ł", and concepts.rowid is not
-- stable across VACUUM (concepts has a TEXT primary key). concept_search gives each
-- concept a stable FTS rowid. Only ChangeService writes these tables.
CREATE TABLE concept_search (
  rid         INTEGER PRIMARY KEY AUTOINCREMENT,
  concept_id  TEXT NOT NULL UNIQUE
);

CREATE VIRTUAL TABLE concepts_fts USING fts5(
  id, title, description, tags, body,
  content='', contentless_delete=1,
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE projects (
  concept_id  TEXT PRIMARY KEY REFERENCES concepts(id) ON DELETE CASCADE,
  state       TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','done','archived')),
  owner       TEXT REFERENCES actors(id),
  kinds       TEXT NOT NULL DEFAULT '["task"]'
);

CREATE TABLE tasks (
  concept_id  TEXT PRIMARY KEY REFERENCES concepts(id) ON DELETE CASCADE,
  project_id  TEXT REFERENCES projects(concept_id),
  state       TEXT NOT NULL DEFAULT 'open'
              CHECK (state IN ('open','claimed','blocked','done','cancelled')),
  assignee    TEXT REFERENCES actors(id),
  created_by  TEXT NOT NULL REFERENCES actors(id),
  kind        TEXT NOT NULL DEFAULT 'task',
  parent_id   TEXT REFERENCES tasks(concept_id),
  blocks      TEXT REFERENCES tasks(concept_id),
  priority    INTEGER NOT NULL DEFAULT 2,
  due_at      TEXT,
  remind_at   TEXT,
  recur       TEXT,
  refs        TEXT NOT NULL DEFAULT '[]',
  ready       INTEGER NOT NULL DEFAULT 1,
  lease_owner TEXT REFERENCES actors(id),
  lease_until TEXT,
  result      TEXT
);
CREATE INDEX tasks_queue ON tasks(assignee, state, ready, priority, due_at);
CREATE INDEX tasks_tree  ON tasks(parent_id);

CREATE TABLE events (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  actor       TEXT,
  kind        TEXT NOT NULL,
  concept_id  TEXT,
  payload     TEXT NOT NULL DEFAULT '{}'
);
