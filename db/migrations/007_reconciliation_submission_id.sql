-- Settlement submission idempotency: every settlement submission carries a
-- stable submission_id (explicit from the producer/API caller, or derived
-- deterministically from the submission content when none is supplied).
-- The partial unique index enforces at most one batch per submission_id at
-- the database level, so RabbitMQ redelivery after commit-before-ACK (or a
-- retried API submission) reuses the existing batch/report instead of
-- creating duplicates. Pre-existing rows keep NULL and stay valid.
--
-- Renumbering note: the payment_reference migration was renumbered from
-- 005 to 006 because origin/main already uses 005 for notifications.
-- Both migrations are additive and IF NOT EXISTS-guarded, so databases
-- that already applied the old 005 filename re-run 006 as a no-op.

ALTER TABLE settlement_batch
    ADD COLUMN IF NOT EXISTS submission_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS one_batch_per_submission
    ON settlement_batch (submission_id) WHERE submission_id IS NOT NULL;
