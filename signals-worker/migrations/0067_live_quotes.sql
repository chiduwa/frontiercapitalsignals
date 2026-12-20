-- Latest exchange prices as the trading host saw them (scripts/quote-relay.mjs,
-- every minute). The Worker reads them here because Binance answers HTTP 403 to
-- Cloudflare's network. One row per feed, overwritten; no history is kept.
CREATE TABLE IF NOT EXISTS live_quotes (
  name TEXT PRIMARY KEY,
  observed_at TEXT NOT NULL,
  body TEXT NOT NULL CHECK (json_valid(body))
);
