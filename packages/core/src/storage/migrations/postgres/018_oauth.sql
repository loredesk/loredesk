-- Loredesk PostgreSQL schema: OAuth 2.1 tables for single-tenant remote MCP (issue #67).
-- Never edit a migration after release; add a new numbered file instead.

CREATE TABLE oauth_clients (
  client_id TEXT COLLATE "C" PRIMARY KEY,
  client_name TEXT NOT NULL DEFAULT '',
  redirect_uris TEXT NOT NULL,
  grant_types TEXT NOT NULL,
  response_types TEXT NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  created_at TEXT NOT NULL
);

CREATE TABLE oauth_codes (
  code_hash TEXT COLLATE "C" PRIMARY KEY,
  client_id TEXT COLLATE "C" NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  actor_id TEXT COLLATE "C" NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL DEFAULT 'S256',
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_oauth_codes_expires ON oauth_codes(expires_at);

CREATE TABLE oauth_tokens (
  token_hash TEXT COLLATE "C" PRIMARY KEY,
  token_type TEXT NOT NULL CHECK (token_type IN ('access', 'refresh')),
  family_id TEXT COLLATE "C" NOT NULL,
  client_id TEXT COLLATE "C" NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  actor_id TEXT COLLATE "C" NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  rotated_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_oauth_tokens_family ON oauth_tokens(family_id);
CREATE INDEX idx_oauth_tokens_actor ON oauth_tokens(actor_id);
CREATE INDEX idx_oauth_tokens_expires ON oauth_tokens(expires_at);
