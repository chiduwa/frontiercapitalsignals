-- After Codex's review of the quote relay (2026-12-21).
-- push_outbox.dedupe_key: one queued copy per alert, however often the Worker
-- fails to note that it was sent. NULL keys never collide.
-- day_low_alerts.outbox_id: the queued copy of a Buy watch alert the phone
-- service refused from the Worker; the record leaves it out unless the host
-- delivered it. ADD COLUMN only edits the schema: no table rewrite.
ALTER TABLE push_outbox ADD COLUMN dedupe_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_push_outbox_dedupe ON push_outbox(dedupe_key);
ALTER TABLE day_low_alerts ADD COLUMN outbox_id INTEGER;
-- day_low_alerts.delivered_at: when the alert reached the phone service, so the
-- record counts only delivered alerts and times them from delivery, not queue.
-- Rows logged before this column were queued, then sent by the host. Their
-- queued copy carries the alert's exact time (both written by one dispatch) and
-- names the coin; the three live rows matched the host journal on 2026-12-21.
ALTER TABLE day_low_alerts ADD COLUMN delivered_at TEXT;
UPDATE day_low_alerts SET delivered_at = (SELECT MIN(p.sent_at) FROM push_outbox p WHERE p.queued_at = day_low_alerts.sent_at
  AND p.sent_at IS NOT NULL AND instr(p.body, day_low_alerts.symbol) > 0) WHERE delivered_at IS NULL;
