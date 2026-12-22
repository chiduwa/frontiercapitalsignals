-- Paper observations only. Each phase is written once alongside the watch.
CREATE TABLE IF NOT EXISTS watch_entry_observations (
  symbol TEXT NOT NULL,
  setup_ms INTEGER NOT NULL,
  phase TEXT NOT NULL,
  observed_ms INTEGER NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  version INTEGER NOT NULL,
  detail TEXT NOT NULL CHECK (json_valid(detail)),
  PRIMARY KEY (symbol, setup_ms, version, phase),
  CHECK (observed_ms >= setup_ms)
);
