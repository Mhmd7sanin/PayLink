-- Discrepancy resolution: support/admin work a report until every row is
-- closed, so each discrepancy records who closed it, when, and why.
ALTER TABLE reconciliation_discrepancy
    ADD COLUMN IF NOT EXISTS resolved_by UUID REFERENCES account (account_id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS resolution_note TEXT;

CREATE INDEX IF NOT EXISTS idx_discrepancy_status ON reconciliation_discrepancy (status);
