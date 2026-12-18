-- Loredesk PostgreSQL schema: Cloud plans, accounts, desks, and billing control-plane tables (issue #68).
-- Never edit a migration after release; add a new numbered file instead.

CREATE TABLE cloud_accounts (
  id TEXT COLLATE "C" PRIMARY KEY,
  email TEXT COLLATE "C" NOT NULL UNIQUE,
  external_user_id TEXT COLLATE "C" UNIQUE,
  display_name TEXT,
  created_at TEXT COLLATE "C" NOT NULL,
  updated_at TEXT COLLATE "C" NOT NULL
);

CREATE TABLE cloud_subscriptions (
  id TEXT COLLATE "C" PRIMARY KEY,
  account_id TEXT COLLATE "C" NOT NULL UNIQUE REFERENCES cloud_accounts(id) ON DELETE CASCADE,
  plan TEXT COLLATE "C" NOT NULL DEFAULT 'starter' CHECK (plan IN ('starter', 'premium', 'team', 'enterprise')),
  status TEXT COLLATE "C" NOT NULL DEFAULT 'active' CHECK (status IN ('trialing', 'active', 'past_due', 'canceled', 'suspended')),
  seat_limit INTEGER CHECK (seat_limit IS NULL OR seat_limit >= 1),
  trial_ends_at TEXT COLLATE "C",
  current_period_end TEXT COLLATE "C",
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0 CHECK (cancel_at_period_end IN (0, 1)),
  billing_provider TEXT COLLATE "C",
  provider_customer_id TEXT COLLATE "C" UNIQUE,
  provider_subscription_id TEXT COLLATE "C" UNIQUE,
  created_at TEXT COLLATE "C" NOT NULL,
  updated_at TEXT COLLATE "C" NOT NULL
);

CREATE TABLE cloud_desks (
  id TEXT COLLATE "C" PRIMARY KEY,
  account_id TEXT COLLATE "C" NOT NULL REFERENCES cloud_accounts(id) ON DELETE CASCADE,
  desk_slug TEXT COLLATE "C" NOT NULL UNIQUE,
  tenant_id TEXT COLLATE "C" NOT NULL UNIQUE,
  display_name TEXT,
  status TEXT COLLATE "C" NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'archived')),
  created_at TEXT COLLATE "C" NOT NULL,
  updated_at TEXT COLLATE "C" NOT NULL
);

CREATE INDEX idx_cloud_desks_account_id ON cloud_desks(account_id);

CREATE TABLE cloud_billing_events (
  provider TEXT COLLATE "C" NOT NULL,
  event_id TEXT COLLATE "C" NOT NULL,
  event_type TEXT COLLATE "C" NOT NULL,
  account_id TEXT COLLATE "C" REFERENCES cloud_accounts(id) ON DELETE SET NULL,
  payload_sha256 TEXT COLLATE "C" NOT NULL,
  processed_at TEXT COLLATE "C" NOT NULL,
  PRIMARY KEY (provider, event_id)
);

CREATE INDEX idx_cloud_billing_events_account_id ON cloud_billing_events(account_id);

ALTER TABLE cloud_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY cloud_control_plane_isolation ON cloud_accounts FOR ALL
  USING (
    current_setting('app.control_plane', true) = '1'
    AND NULLIF(current_setting('app.tenant_id', true), '') IS NULL
  )
  WITH CHECK (
    current_setting('app.control_plane', true) = '1'
    AND NULLIF(current_setting('app.tenant_id', true), '') IS NULL
  );

ALTER TABLE cloud_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY cloud_control_plane_isolation ON cloud_subscriptions FOR ALL
  USING (
    current_setting('app.control_plane', true) = '1'
    AND NULLIF(current_setting('app.tenant_id', true), '') IS NULL
  )
  WITH CHECK (
    current_setting('app.control_plane', true) = '1'
    AND NULLIF(current_setting('app.tenant_id', true), '') IS NULL
  );

ALTER TABLE cloud_desks ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_desks FORCE ROW LEVEL SECURITY;
CREATE POLICY cloud_control_plane_isolation ON cloud_desks FOR ALL
  USING (
    current_setting('app.control_plane', true) = '1'
    AND NULLIF(current_setting('app.tenant_id', true), '') IS NULL
  )
  WITH CHECK (
    current_setting('app.control_plane', true) = '1'
    AND NULLIF(current_setting('app.tenant_id', true), '') IS NULL
  );

ALTER TABLE cloud_billing_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_billing_events FORCE ROW LEVEL SECURITY;
CREATE POLICY cloud_control_plane_isolation ON cloud_billing_events FOR ALL
  USING (
    current_setting('app.control_plane', true) = '1'
    AND NULLIF(current_setting('app.tenant_id', true), '') IS NULL
  )
  WITH CHECK (
    current_setting('app.control_plane', true) = '1'
    AND NULLIF(current_setting('app.tenant_id', true), '') IS NULL
  );
