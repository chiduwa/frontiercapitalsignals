-- One row per watcher: when it last looked at the data feeds and what it found
-- (scripts/data-watch.mjs, every ten minutes on the trading host). The hourly
-- build publishes it and the site's health check pages when it stops moving.
CREATE TABLE IF NOT EXISTS data_health (
  source TEXT PRIMARY KEY,
  checked_at TEXT NOT NULL,
  status TEXT NOT NULL,
  detail_json TEXT NOT NULL CHECK (json_valid(detail_json))
);
