-- Loredesk schema v0.8, part 1: Telegram, ntfy, email notification channels and reply correlation/dedup tables.
-- Never edit a migration after release; add a new numbered file instead.

CREATE TABLE webhooks_new (
  id                   TEXT PRIMARY KEY,
  url                  TEXT NOT NULL,
  secret               TEXT NOT NULL,
  kinds                TEXT NOT NULL DEFAULT '["*"]',
  created_by           TEXT NOT NULL REFERENCES actors(id),
  created_at           TEXT NOT NULL,
  disabled             INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
  disabled_at          TEXT,
  disabled_reason      TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error           TEXT,
  last_delivered_seq   INTEGER NOT NULL DEFAULT 0,
  channel              TEXT NOT NULL DEFAULT 'generic'
                       CHECK (channel IN ('generic', 'slack', 'discord', 'telegram', 'ntfy', 'email')),
  filter_mode          TEXT NOT NULL DEFAULT 'all'
                       CHECK (filter_mode IN ('all', 'blocking_human'))
);

INSERT INTO webhooks_new (
  id, url, secret, kinds, created_by, created_at,
  disabled, disabled_at, disabled_reason, consecutive_failures,
  last_error, last_delivered_seq, channel, filter_mode
)
SELECT
  id, url, secret, kinds, created_by, created_at,
  disabled, disabled_at, disabled_reason, consecutive_failures,
  last_error, last_delivered_seq, channel, filter_mode
FROM webhooks;

CREATE TABLE webhook_deliveries_new (
  id              TEXT PRIMARY KEY,
  webhook_id      TEXT NOT NULL REFERENCES webhooks_new(id) ON DELETE CASCADE,
  event_seq       INTEGER NOT NULL REFERENCES events(seq),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'delivering', 'delivered', 'failed')),
  claimed_at      TEXT,
  last_error      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (webhook_id, event_seq)
);

INSERT INTO webhook_deliveries_new (
  id, webhook_id, event_seq, attempts, next_attempt_at,
  status, claimed_at, last_error, created_at, updated_at
)
SELECT
  id, webhook_id, event_seq, attempts, next_attempt_at,
  status, claimed_at, last_error, created_at, updated_at
FROM webhook_deliveries;

DROP TABLE webhook_deliveries;
DROP TABLE webhooks;

ALTER TABLE webhooks_new RENAME TO webhooks;
ALTER TABLE webhook_deliveries_new RENAME TO webhook_deliveries;

CREATE INDEX webhook_deliveries_due
  ON webhook_deliveries(status, next_attempt_at, webhook_id, event_seq);
CREATE INDEX webhook_deliveries_webhook_seq
  ON webhook_deliveries(webhook_id, event_seq);

CREATE TABLE webhook_reply_links (
  id          TEXT PRIMARY KEY,
  webhook_id  TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  task_id     TEXT NOT NULL,
  external_id TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  UNIQUE (webhook_id, external_id)
);
CREATE INDEX idx_webhook_reply_links_lookup
  ON webhook_reply_links(webhook_id, external_id);

CREATE TABLE webhook_reply_dedup (
  webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  reply_key  TEXT NOT NULL,
  task_id    TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (webhook_id, reply_key)
);
