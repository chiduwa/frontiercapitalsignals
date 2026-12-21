-- After Codex's review of the quote relay (2026-12-21).
-- push_outbox.dedupe_key: one queued copy per alert, however often the Worker
-- fails to note that it was sent. NULL keys never collide.
-- day_low_alerts.outbox_id: the queued copy of a Buy watch alert the phone
-- service refused from the Worker; the record leaves it out unless the host
-- delivered it. ADD COLUMN only edits the schema: no table rewrite.
ALTER TABLE push_outbox ADD COLUMN dedupe_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_push_outbox_dedupe ON push_outbox(dedupe_key);
ALTER TABLE day_low_alerts ADD COLUMN outbox_id INTEGER;
