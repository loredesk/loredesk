-- Loredesk PostgreSQL schema v0.8, part 1: Telegram, ntfy, email notification channels and reply correlation/dedup tables.
-- Never edit a migration after release; add a new numbered file instead.

ALTER TABLE webhooks DROP CONSTRAINT IF EXISTS webhooks_channel_check;
ALTER TABLE webhooks ADD CONSTRAINT webhooks_channel_check
  CHECK (channel IN ('generic', 'slack', 'discord', 'telegram', 'ntfy', 'email'));

CREATE TABLE webhook_reply_links (
  id          TEXT COLLATE "C" PRIMARY KEY,
  webhook_id  TEXT COLLATE "C" NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  task_id     TEXT COLLATE "C" NOT NULL,
  external_id TEXT COLLATE "C" NOT NULL,
  created_at  TEXT COLLATE "C" NOT NULL,
  UNIQUE (webhook_id, external_id)
);
CREATE INDEX idx_webhook_reply_links_lookup
  ON webhook_reply_links(webhook_id, external_id);

CREATE TABLE webhook_reply_dedup (
  webhook_id TEXT COLLATE "C" NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  reply_key  TEXT COLLATE "C" NOT NULL,
  task_id    TEXT COLLATE "C" NOT NULL,
  created_at TEXT COLLATE "C" NOT NULL,
  PRIMARY KEY (webhook_id, reply_key)
);
