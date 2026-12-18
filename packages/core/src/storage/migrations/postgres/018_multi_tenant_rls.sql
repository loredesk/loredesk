-- Loredesk PostgreSQL schema: multi-tenant tenant_id and row-level security (issue #64).
-- Never edit a migration after release; add a new numbered file instead.

-- Step A: Add tenant_id to all 25 application tables (backfilling existing rows cleanly),
-- then switch the default to fail closed when app.tenant_id is unset or empty.
ALTER TABLE actors ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE concepts ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE changes ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE concept_revisions ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE tags ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE links ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE concept_search ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE projects ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE tasks ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE events ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE blobs ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE concept_fts ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE task_deps ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE scratch ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE concept_stats ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE sections ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE link_meta ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE sleeps ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE actor_roles ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE change_meta ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE desk_settings ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE scratch_promotions ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE webhooks ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE webhook_deliveries ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');
ALTER TABLE acl ADD COLUMN tenant_id TEXT COLLATE "C" NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'default');

ALTER TABLE actors ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE concepts ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE changes ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE concept_revisions ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE tags ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE links ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE concept_search ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE projects ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE tasks ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE events ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE blobs ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE concept_fts ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE task_deps ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE scratch ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE concept_stats ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE sections ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE link_meta ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE sleeps ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE actor_roles ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE change_meta ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE desk_settings ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE scratch_promotions ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE webhooks ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE webhook_deliveries ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');
ALTER TABLE acl ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '');

-- Step B: Drop all existing foreign key constraints in current_schema().
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT c.relname AS tbl, con.conname
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema()
      AND con.contype = 'f'
      AND c.relname <> 'schema_migrations'
  LOOP
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', r.tbl, r.conname);
  END LOOP;
END $$;

-- Step C: Drop old PRIMARY KEY and UNIQUE constraints on all 25 tables,
-- then add composite tenant-scoped PKs and UNIQUE constraints.
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT c.relname AS tbl, con.conname
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema()
      AND con.contype IN ('p', 'u')
      AND c.relname IN (
        'actors',
        'concepts',
        'changes',
        'concept_revisions',
        'tags',
        'links',
        'concept_search',
        'projects',
        'tasks',
        'events',
        'blobs',
        'concept_fts',
        'task_deps',
        'scratch',
        'concept_stats',
        'sections',
        'link_meta',
        'sleeps',
        'actor_roles',
        'change_meta',
        'desk_settings',
        'scratch_promotions',
        'webhooks',
        'webhook_deliveries',
        'acl'
      )
  LOOP
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', r.tbl, r.conname);
  END LOOP;
END $$;

ALTER TABLE actors ADD PRIMARY KEY (tenant_id, id);
ALTER TABLE concepts ADD PRIMARY KEY (tenant_id, id);
ALTER TABLE changes ADD PRIMARY KEY (tenant_id, id);
ALTER TABLE concept_revisions ADD PRIMARY KEY (tenant_id, concept_id, version);
ALTER TABLE tags ADD PRIMARY KEY (tenant_id, name);
ALTER TABLE links ADD PRIMARY KEY (tenant_id, src, dst, label);
ALTER TABLE links ADD CONSTRAINT links_tenant_ord_key UNIQUE (tenant_id, ord);
ALTER TABLE concept_search ADD PRIMARY KEY (tenant_id, rid);
ALTER TABLE concept_search ADD CONSTRAINT concept_search_tenant_concept_id_key UNIQUE (tenant_id, concept_id);
ALTER TABLE projects ADD PRIMARY KEY (tenant_id, concept_id);
ALTER TABLE tasks ADD PRIMARY KEY (tenant_id, concept_id);
ALTER TABLE events ADD PRIMARY KEY (tenant_id, seq);
ALTER TABLE blobs ADD PRIMARY KEY (tenant_id, hash);
ALTER TABLE concept_fts ADD PRIMARY KEY (tenant_id, concept_id);
ALTER TABLE task_deps ADD PRIMARY KEY (tenant_id, task_id, depends_on);
ALTER TABLE scratch ADD PRIMARY KEY (tenant_id, actor, scope, task_id, key);
ALTER TABLE concept_stats ADD PRIMARY KEY (tenant_id, concept_id);
ALTER TABLE sections ADD PRIMARY KEY (tenant_id, path);
ALTER TABLE link_meta ADD PRIMARY KEY (tenant_id, src, dst);
ALTER TABLE sleeps ADD PRIMARY KEY (tenant_id, id);
ALTER TABLE actor_roles ADD PRIMARY KEY (tenant_id, actor, role);
ALTER TABLE change_meta ADD PRIMARY KEY (tenant_id, id);
ALTER TABLE desk_settings ADD PRIMARY KEY (tenant_id, key);
ALTER TABLE scratch_promotions ADD PRIMARY KEY (tenant_id, id);
ALTER TABLE webhooks ADD PRIMARY KEY (tenant_id, id);
ALTER TABLE webhook_deliveries ADD PRIMARY KEY (tenant_id, id);
ALTER TABLE webhook_deliveries ADD CONSTRAINT webhook_deliveries_tenant_webhook_event_key UNIQUE (tenant_id, webhook_id, event_seq);
ALTER TABLE acl ADD PRIMARY KEY (tenant_id, actor, prefix);

-- Step D: Re-add every foreign key constraint with tenant_id as the leading column.
ALTER TABLE concepts
  ADD CONSTRAINT concepts_author_fkey
  FOREIGN KEY (tenant_id, author) REFERENCES actors(tenant_id, id);

ALTER TABLE changes
  ADD CONSTRAINT changes_actor_fkey
  FOREIGN KEY (tenant_id, actor) REFERENCES actors(tenant_id, id);
ALTER TABLE changes
  ADD CONSTRAINT changes_reverts_fkey
  FOREIGN KEY (tenant_id, reverts) REFERENCES changes(tenant_id, id);

ALTER TABLE concept_revisions
  ADD CONSTRAINT concept_revisions_change_id_fkey
  FOREIGN KEY (tenant_id, change_id) REFERENCES changes(tenant_id, id);
ALTER TABLE concept_revisions
  ADD CONSTRAINT concept_revisions_body_hash_fkey
  FOREIGN KEY (tenant_id, body_hash) REFERENCES blobs(tenant_id, hash);
ALTER TABLE concept_revisions
  ADD CONSTRAINT concept_revisions_content_author_fkey
  FOREIGN KEY (tenant_id, content_author) REFERENCES actors(tenant_id, id);

ALTER TABLE tags
  ADD CONSTRAINT tags_change_id_fkey
  FOREIGN KEY (tenant_id, change_id) REFERENCES changes(tenant_id, id);

ALTER TABLE links
  ADD CONSTRAINT links_src_fkey
  FOREIGN KEY (tenant_id, src) REFERENCES concepts(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE projects
  ADD CONSTRAINT projects_concept_id_fkey
  FOREIGN KEY (tenant_id, concept_id) REFERENCES concepts(tenant_id, id) ON DELETE CASCADE;
ALTER TABLE projects
  ADD CONSTRAINT projects_owner_fkey
  FOREIGN KEY (tenant_id, owner) REFERENCES actors(tenant_id, id);

ALTER TABLE tasks
  ADD CONSTRAINT tasks_concept_id_fkey
  FOREIGN KEY (tenant_id, concept_id) REFERENCES concepts(tenant_id, id) ON DELETE CASCADE;
ALTER TABLE tasks
  ADD CONSTRAINT tasks_project_id_fkey
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, concept_id);
ALTER TABLE tasks
  ADD CONSTRAINT tasks_assignee_fkey
  FOREIGN KEY (tenant_id, assignee) REFERENCES actors(tenant_id, id);
ALTER TABLE tasks
  ADD CONSTRAINT tasks_created_by_fkey
  FOREIGN KEY (tenant_id, created_by) REFERENCES actors(tenant_id, id);
ALTER TABLE tasks
  ADD CONSTRAINT tasks_parent_id_fkey
  FOREIGN KEY (tenant_id, parent_id) REFERENCES tasks(tenant_id, concept_id);
ALTER TABLE tasks
  ADD CONSTRAINT tasks_blocks_fkey
  FOREIGN KEY (tenant_id, blocks) REFERENCES tasks(tenant_id, concept_id);
ALTER TABLE tasks
  ADD CONSTRAINT tasks_lease_owner_fkey
  FOREIGN KEY (tenant_id, lease_owner) REFERENCES actors(tenant_id, id);

ALTER TABLE concept_fts
  ADD CONSTRAINT concept_fts_concept_id_fkey
  FOREIGN KEY (tenant_id, concept_id) REFERENCES concepts(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE task_deps
  ADD CONSTRAINT task_deps_task_id_fkey
  FOREIGN KEY (tenant_id, task_id) REFERENCES tasks(tenant_id, concept_id) ON DELETE CASCADE;
ALTER TABLE task_deps
  ADD CONSTRAINT task_deps_depends_on_fkey
  FOREIGN KEY (tenant_id, depends_on) REFERENCES tasks(tenant_id, concept_id) ON DELETE CASCADE;

ALTER TABLE scratch
  ADD CONSTRAINT scratch_actor_fkey
  FOREIGN KEY (tenant_id, actor) REFERENCES actors(tenant_id, id);

ALTER TABLE concept_stats
  ADD CONSTRAINT concept_stats_concept_id_fkey
  FOREIGN KEY (tenant_id, concept_id) REFERENCES concepts(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE sleeps
  ADD CONSTRAINT sleeps_actor_fkey
  FOREIGN KEY (tenant_id, actor) REFERENCES actors(tenant_id, id);
ALTER TABLE sleeps
  ADD CONSTRAINT sleeps_change_id_fkey
  FOREIGN KEY (tenant_id, change_id) REFERENCES changes(tenant_id, id);
ALTER TABLE sleeps
  ADD CONSTRAINT sleeps_report_id_fkey
  FOREIGN KEY (tenant_id, report_id) REFERENCES concepts(tenant_id, id);

ALTER TABLE actor_roles
  ADD CONSTRAINT actor_roles_actor_fkey
  FOREIGN KEY (tenant_id, actor) REFERENCES actors(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE change_meta
  ADD CONSTRAINT change_meta_change_id_fkey
  FOREIGN KEY (tenant_id, change_id) REFERENCES changes(tenant_id, id);

ALTER TABLE scratch_promotions
  ADD CONSTRAINT scratch_promotions_change_id_fkey
  FOREIGN KEY (tenant_id, change_id) REFERENCES changes(tenant_id, id);

ALTER TABLE webhooks
  ADD CONSTRAINT webhooks_created_by_fkey
  FOREIGN KEY (tenant_id, created_by) REFERENCES actors(tenant_id, id);

ALTER TABLE webhook_deliveries
  ADD CONSTRAINT webhook_deliveries_webhook_id_fkey
  FOREIGN KEY (tenant_id, webhook_id) REFERENCES webhooks(tenant_id, id) ON DELETE CASCADE;
ALTER TABLE webhook_deliveries
  ADD CONSTRAINT webhook_deliveries_event_seq_fkey
  FOREIGN KEY (tenant_id, event_seq) REFERENCES events(tenant_id, seq);

ALTER TABLE acl
  ADD CONSTRAINT acl_actor_fkey
  FOREIGN KEY (tenant_id, actor) REFERENCES actors(tenant_id, id);

-- Step E: Recreate all secondary btree indexes with tenant_id as the leading column.
-- GIN indexes concept_fts_tsv_idx and concept_fts_trgm_idx are kept intact.
DROP INDEX IF EXISTS concepts_type;
CREATE INDEX concepts_type ON concepts(tenant_id, type);

DROP INDEX IF EXISTS revisions_change;
CREATE INDEX revisions_change ON concept_revisions(tenant_id, change_id);

DROP INDEX IF EXISTS links_dst;
CREATE INDEX links_dst ON links(tenant_id, dst);

DROP INDEX IF EXISTS tasks_queue;
CREATE INDEX tasks_queue ON tasks(tenant_id, assignee, state, ready, priority, due_at);

DROP INDEX IF EXISTS tasks_tree;
CREATE INDEX tasks_tree ON tasks(tenant_id, parent_id);

DROP INDEX IF EXISTS deps_reverse;
CREATE INDEX deps_reverse ON task_deps(tenant_id, depends_on);

DROP INDEX IF EXISTS scratch_expires;
CREATE INDEX scratch_expires ON scratch(tenant_id, expires_at) WHERE expires_at IS NOT NULL;

DROP INDEX IF EXISTS sleeps_state_id;
CREATE INDEX sleeps_state_id ON sleeps(tenant_id, state, id);

DROP INDEX IF EXISTS change_meta_change;
CREATE INDEX change_meta_change ON change_meta(tenant_id, change_id);

DROP INDEX IF EXISTS scratch_promotions_lookup;
CREATE INDEX scratch_promotions_lookup ON scratch_promotions(tenant_id, actor, scope, task_id, key, value_hash);

DROP INDEX IF EXISTS scratch_promotions_concept;
CREATE INDEX scratch_promotions_concept ON scratch_promotions(tenant_id, concept_id);

DROP INDEX IF EXISTS webhook_deliveries_due;
CREATE INDEX webhook_deliveries_due ON webhook_deliveries(tenant_id, status, next_attempt_at, webhook_id, event_seq);

DROP INDEX IF EXISTS webhook_deliveries_webhook_seq;
CREATE INDEX webhook_deliveries_webhook_seq ON webhook_deliveries(tenant_id, webhook_id, event_seq);

DROP INDEX IF EXISTS events_at;
CREATE INDEX events_at ON events(tenant_id, at);

DROP INDEX IF EXISTS changes_at;
CREATE INDEX changes_at ON changes(tenant_id, at);

-- Step F: Enable and force Row-Level Security with fail-closed tenant_isolation policy on all 25 tables.
ALTER TABLE actors ENABLE ROW LEVEL SECURITY;
ALTER TABLE actors FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON actors FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE concepts ENABLE ROW LEVEL SECURITY;
ALTER TABLE concepts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON concepts FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE changes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON changes FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE concept_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE concept_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON concept_revisions FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE tags ENABLE ROW LEVEL SECURITY;
ALTER TABLE tags FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tags FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE links ENABLE ROW LEVEL SECURITY;
ALTER TABLE links FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON links FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE concept_search ENABLE ROW LEVEL SECURITY;
ALTER TABLE concept_search FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON concept_search FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON projects FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tasks FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON events FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE blobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE blobs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON blobs FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE concept_fts ENABLE ROW LEVEL SECURITY;
ALTER TABLE concept_fts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON concept_fts FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE task_deps ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_deps FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON task_deps FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE scratch ENABLE ROW LEVEL SECURITY;
ALTER TABLE scratch FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON scratch FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE concept_stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE concept_stats FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON concept_stats FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE sections ENABLE ROW LEVEL SECURITY;
ALTER TABLE sections FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sections FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE link_meta ENABLE ROW LEVEL SECURITY;
ALTER TABLE link_meta FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON link_meta FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE sleeps ENABLE ROW LEVEL SECURITY;
ALTER TABLE sleeps FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sleeps FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE actor_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE actor_roles FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON actor_roles FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE change_meta ENABLE ROW LEVEL SECURITY;
ALTER TABLE change_meta FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON change_meta FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE desk_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE desk_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON desk_settings FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE scratch_promotions ENABLE ROW LEVEL SECURITY;
ALTER TABLE scratch_promotions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON scratch_promotions FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE webhooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON webhooks FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE webhook_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON webhook_deliveries FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE acl ENABLE ROW LEVEL SECURITY;
ALTER TABLE acl FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON acl FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));
