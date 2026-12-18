-- Loredesk schema v0.2, part 8: outbound webhooks and durable delivery queue.
-- Never edit a migration after release; add a new numbered file instead.

CREATE TABLE webhooks (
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
  last_delivered_seq   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE webhook_deliveries (
  id              TEXT PRIMARY KEY,
  webhook_id      TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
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
CREATE INDEX webhook_deliveries_due
  ON webhook_deliveries(status, next_attempt_at, webhook_id, event_seq);
CREATE INDEX webhook_deliveries_webhook_seq
  ON webhook_deliveries(webhook_id, event_seq);
