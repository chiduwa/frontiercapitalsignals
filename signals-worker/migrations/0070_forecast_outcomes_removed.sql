-- Scores taken out of forecast_outcomes because their prices were not the
-- coin's own (scripts/outcome-audit.mjs, 2026-12-21). The whole row is kept as
-- JSON under its old id, so a removal can be undone (docs/ARCHIVE_AUDIT.md).
CREATE TABLE IF NOT EXISTS forecast_outcomes_removed (
  id INTEGER PRIMARY KEY,
  removed_at TEXT NOT NULL,
  reason TEXT NOT NULL,
  row_json TEXT NOT NULL CHECK (json_valid(row_json))
);
