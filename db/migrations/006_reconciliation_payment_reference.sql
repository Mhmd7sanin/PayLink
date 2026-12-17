-- Reconciliation Decision #1 (Option B): settlement entries are matched by
-- paymentReference (exact string, primary key). The 001 schema stored only
-- biller_reference/amount/payment_result, so the submitted paymentReference
-- could not be persisted or audited for unmatched/duplicate/missing cases.
-- Nullable and additive: existing rows and code paths stay valid.

ALTER TABLE settlement_entry
    ADD COLUMN IF NOT EXISTS payment_reference TEXT;

CREATE INDEX IF NOT EXISTS idx_settlement_entry_payment_ref
    ON settlement_entry (payment_reference);
