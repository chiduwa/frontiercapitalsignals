-- The strength grade on exhaustion alerts (2026-12-11, owner decision L42, lab
-- E054 and E056). futures_gap_hourly: one row an hour, written by the bot host
-- (scripts/futures-gap.mjs) because Binance's futures API refuses GitHub's
-- runners; gaps_json maps each coin to its premium index at that hour's close
-- and rows older than 14 days are deleted. The three columns keep what each cast
-- was graded on, so the grade's forward record can be read from the log.
-- ADD COLUMN only edits the schema: no table rewrite, no extra billed writes.
CREATE TABLE IF NOT EXISTS futures_gap_hourly (
  hour TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  gaps_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
ALTER TABLE surge_signal_log ADD COLUMN strength INTEGER;
ALTER TABLE surge_signal_log ADD COLUMN futures_gap REAL;
ALTER TABLE surge_signal_log ADD COLUMN market_median24 REAL;
