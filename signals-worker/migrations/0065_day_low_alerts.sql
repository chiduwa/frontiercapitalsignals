-- Buy-side "near the low for the day" pushes (lab decision L46 (a), Kwame
-- 2026-12-19: "deploy what you can/agree on. and basically alert to buy near
-- lows. say low for the day"). One row per coin, UTC day and stage, written by
-- the Worker only after ntfy accepted the push. final_low/day_close are filled
-- after the UTC day ends from the forecast venue's daily candle, so each push's
-- record (within 1% of the day's final low, how much lower the day went) can be
-- quoted in later pushes and read by the lab. A few rows a day.
CREATE TABLE IF NOT EXISTS day_low_alerts (
  alert_date TEXT NOT NULL,
  symbol TEXT NOT NULL,
  stage TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  price REAL NOT NULL,
  day_low_so_far REAL,
  forecast_low REAL,
  day_open REAL,
  source TEXT,
  day_ratio REAL,
  hour_ratio REAL,
  minutes_left INTEGER,
  final_low REAL,
  day_close REAL,
  scored_at TEXT,
  PRIMARY KEY (alert_date, symbol, stage)
);
CREATE INDEX IF NOT EXISTS idx_day_low_alerts_unscored ON day_low_alerts(final_low, alert_date);
