-- Notifications worker foundation (M-N1).
--
-- 1) Idempotency: at most one notification row per (payment, channel, event).
--    Payment-event notifications always carry a payment_id, so the unique
--    index makes duplicate event deliveries collapse onto one row (the
--    worker's INSERT ... ON CONFLICT relies on this exact index). Rows with
--    a NULL payment_id are not deduped by a unique index in PostgreSQL;
--    no such rows are created by the payment-event flow.
--
-- 2) Worker claim columns (lease-based processing, used from M-N2): a
--    consumer claims a PENDING notification by stamping claimed_at and a
--    random claim_token; an expired claim (claimed_at older than the lease)
--    may be reclaimed after a crash, and the token stops a stale worker
--    from overwriting the claim owner's outcome. The unique index alone
--    prevents duplicate rows, not duplicate sends — that is what the
--    claim protocol is for.
--
-- Existing dev databases may already contain duplicate rows if a worker
-- prototype ran; this migration intentionally does not delete data. On a
-- database with duplicates, remove them manually before applying.

CREATE UNIQUE INDEX IF NOT EXISTS one_notification_per_payment_channel_event
    ON notification (payment_id, channel, event_type);

ALTER TABLE notification
    ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;

ALTER TABLE notification
    ADD COLUMN IF NOT EXISTS claim_token TEXT;
