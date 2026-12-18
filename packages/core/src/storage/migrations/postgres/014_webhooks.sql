-- Loredesk PostgreSQL schema v0.2, part 8: outbound webhooks and durable delivery queue.
-- Never edit a migration after release; add a new numbered file instead.

CREATE TABLE webhooks (
  id                   TEXT COLLATE "C" PRIMARY KEY,
  url                  TEXT COLLATE "C" NOT NULL,
  secret               TEXT COLLATE "C" NOT NULL,
  kinds                TEXT COLLATE "C" NOT NULL DEFAULT '["*"]',
  created_by           TEXT COLLATE "C" NOT NULL REFERENCES actors(id),
  created_at           TEXT COLLATE "C" NOT NULL,
  disabled             BIGINT NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
  disabled_at          TEXT COLLATE "C",
  disabled_reason      TEXT COLLATE "C",
  consecutive_failures BIGINT NOT NULL DEFAULT 0,
  last_error           TEXT COLLATE "C",
  last_delivered_seq   BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE webhook_deliveries (
  id              TEXT COLLATE "C" PRIMARY KEY,
  webhook_id      TEXT COLLATE "C" NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  event_seq       BIGINT NOT NULL REFERENCES events(seq),
  attempts        BIGINT NOT NULL DEFAULT 0,
  next_attempt_at TEXT COLLATE "C" NOT NULL,
  status          TEXT COLLATE "C" NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'delivering', 'delivered', 'failed')),
  claimed_at      TEXT COLLATE "C",
  last_error      TEXT COLLATE "C",
  created_at      TEXT COLLATE "C" NOT NULL,
  updated_at      TEXT COLLATE "C" NOT NULL,
  UNIQUE (webhook_id, event_seq)
);
CREATE INDEX webhook_deliveries_due
  ON webhook_deliveries(status, next_attempt_at, webhook_id, event_seq);
CREATE INDEX webhook_deliveries_webhook_seq
  ON webhook_deliveries(webhook_id, event_seq);
