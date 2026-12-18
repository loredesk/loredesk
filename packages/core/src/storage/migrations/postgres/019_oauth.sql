-- Loredesk PostgreSQL schema: OAuth 2.1 tables with multi-tenant tenant_id and RLS (issue #67).
-- Never edit a migration after release; add a new numbered file instead.

CREATE TABLE oauth_clients (
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true), ''),
  client_id TEXT COLLATE "C" NOT NULL,
  client_name TEXT NOT NULL DEFAULT '',
  redirect_uris TEXT NOT NULL,
  grant_types TEXT NOT NULL,
  response_types TEXT NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, client_id)
);

CREATE TABLE oauth_codes (
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true), ''),
  code_hash TEXT COLLATE "C" NOT NULL,
  client_id TEXT COLLATE "C" NOT NULL,
  actor_id TEXT COLLATE "C" NOT NULL,
  redirect_uri TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL DEFAULT 'S256',
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, code_hash),
  FOREIGN KEY (tenant_id, client_id) REFERENCES oauth_clients(tenant_id, client_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, actor_id) REFERENCES actors(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_oauth_codes_expires ON oauth_codes(tenant_id, expires_at);

CREATE TABLE oauth_tokens (
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true), ''),
  token_hash TEXT COLLATE "C" NOT NULL,
  token_type TEXT NOT NULL CHECK (token_type IN ('access', 'refresh')),
  family_id TEXT COLLATE "C" NOT NULL,
  client_id TEXT COLLATE "C" NOT NULL,
  actor_id TEXT COLLATE "C" NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  rotated_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, token_hash),
  FOREIGN KEY (tenant_id, client_id) REFERENCES oauth_clients(tenant_id, client_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, actor_id) REFERENCES actors(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_oauth_tokens_family ON oauth_tokens(tenant_id, family_id);
CREATE INDEX idx_oauth_tokens_actor ON oauth_tokens(tenant_id, actor_id);
CREATE INDEX idx_oauth_tokens_expires ON oauth_tokens(tenant_id, expires_at);

ALTER TABLE oauth_clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_clients FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON oauth_clients FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE oauth_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_codes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON oauth_codes FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE oauth_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON oauth_tokens FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));
