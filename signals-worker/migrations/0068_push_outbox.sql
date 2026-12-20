-- Phone pushes ntfy.sh would not take from the Worker (it answers 429 to
-- Cloudflare's shared addresses). The trading host sends them within a minute
-- (scripts/quote-relay.mjs). Rows are deleted a week after they were queued.
CREATE TABLE IF NOT EXISTS push_outbox (
  id INTEGER PRIMARY KEY,
  queued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  body TEXT NOT NULL CHECK (json_valid(body)),
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT
);
