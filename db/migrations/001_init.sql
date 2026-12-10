-- PayLink initial schema (PostgreSQL)
-- Derived from docs/design/ERD.mmd. Money is always NUMERIC(19,2), never float.
-- Wallet balances are NOT stored: they are computed from ledger_entry rows.
-- NetCo / internet billing and FR-27 (refund of a completed payment) are out of scope.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Identity and wallet -------------------------------------------------------

CREATE TABLE IF NOT EXISTS app_user (
    user_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    full_name  TEXT NOT NULL,
    phone      TEXT NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS account (
    account_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id        UUID NOT NULL UNIQUE REFERENCES app_user (user_id) ON DELETE CASCADE,
    role           TEXT NOT NULL CHECK (role IN ('CUSTOMER', 'AGENT', 'SUPPORT_EMPLOYEE', 'ADMIN')),
    account_status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (account_status IN ('ACTIVE', 'BLOCKED')),
    blocked_until  TIMESTAMPTZ,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS customer (
    account_id         UUID PRIMARY KEY REFERENCES account (account_id) ON DELETE CASCADE,
    verification_level TEXT NOT NULL DEFAULT 'BASIC' CHECK (verification_level IN ('BASIC', 'VERIFIED'))
);

CREATE TABLE IF NOT EXISTS wallet (
    wallet_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id UUID NOT NULL UNIQUE REFERENCES account (account_id) ON DELETE CASCADE,
    currency   VARCHAR(3) NOT NULL DEFAULT 'EGP' CHECK (currency = 'EGP'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS payment_limit_policy (
    limit_policy_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    min_single_payment      NUMERIC(19, 2) NOT NULL CHECK (min_single_payment >= 0),
    max_single_payment      NUMERIC(19, 2) NOT NULL CHECK (max_single_payment >= min_single_payment),
    basic_daily_limit       NUMERIC(19, 2) NOT NULL CHECK (basic_daily_limit >= 0),
    verified_daily_limit    NUMERIC(19, 2) NOT NULL CHECK (verified_daily_limit >= 0),
    max_payments_in_window  INTEGER NOT NULL CHECK (max_payments_in_window > 0),
    velocity_window_seconds INTEGER NOT NULL CHECK (velocity_window_seconds > 0),
    block_duration_minutes  INTEGER NOT NULL CHECK (block_duration_minutes > 0),
    is_active               BOOLEAN NOT NULL DEFAULT FALSE,
    updated_by_account_id   UUID REFERENCES account (account_id) ON DELETE SET NULL,
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- At most one active limit policy at a time.
CREATE UNIQUE INDEX IF NOT EXISTS one_active_limit_policy
    ON payment_limit_policy ((is_active)) WHERE is_active;

-- 2. Biller catalog ------------------------------------------------------------

CREATE TABLE IF NOT EXISTS biller (
    biller_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    biller_code TEXT NOT NULL UNIQUE,
    name        TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS service (
    service_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    biller_id   UUID NOT NULL REFERENCES biller (biller_id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    category    TEXT NOT NULL CHECK (category IN ('ELECTRICITY', 'WATER', 'MOBILE_TOP_UP')),
    status      TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
    description TEXT,
    UNIQUE (biller_id, name)
);

CREATE TABLE IF NOT EXISTS service_input_field (
    field_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    service_id     UUID NOT NULL REFERENCES service (service_id) ON DELETE CASCADE,
    field_key      TEXT NOT NULL,
    field_name     TEXT NOT NULL,
    data_type      TEXT NOT NULL,
    is_required    BOOLEAN NOT NULL DEFAULT TRUE,
    validation_rule TEXT,
    display_order  INTEGER NOT NULL DEFAULT 0,
    UNIQUE (service_id, field_key)
);

CREATE TABLE IF NOT EXISTS fee_rule (
    rule_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    service_id        UUID NOT NULL REFERENCES service (service_id) ON DELETE CASCADE,
    calculation_type  TEXT NOT NULL CHECK (calculation_type IN ('FIXED', 'PERCENTAGE')),
    fixed_amount      NUMERIC(19, 2) CHECK (fixed_amount IS NULL OR fixed_amount >= 0),
    percentage        NUMERIC(9, 4) CHECK (percentage IS NULL OR percentage >= 0),
    minimum_fee       NUMERIC(19, 2) CHECK (minimum_fee IS NULL OR minimum_fee >= 0),
    effective_from    TIMESTAMPTZ,
    effective_to      TIMESTAMPTZ,
    is_active         BOOLEAN NOT NULL DEFAULT TRUE,
    CHECK (effective_to IS NULL OR effective_from IS NULL OR effective_to > effective_from)
);

CREATE TABLE IF NOT EXISTS promotion (
    promotion_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    biller_id    UUID NOT NULL REFERENCES biller (biller_id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    start_date   TIMESTAMPTZ NOT NULL,
    end_date     TIMESTAMPTZ NOT NULL,
    is_active    BOOLEAN NOT NULL DEFAULT FALSE,
    CHECK (end_date > start_date)
);

-- 3. Wallet top-ups, inquiries, payments ---------------------------------------

CREATE TABLE IF NOT EXISTS wallet_top_up (
    top_up_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_account_id UUID NOT NULL REFERENCES account (account_id) ON DELETE CASCADE,
    agent_account_id    UUID REFERENCES account (account_id) ON DELETE SET NULL,
    wallet_id           UUID NOT NULL REFERENCES wallet (wallet_id) ON DELETE CASCADE,
    amount              NUMERIC(19, 2) NOT NULL CHECK (amount > 0),
    method              TEXT NOT NULL CHECK (method IN ('CARD', 'AGENT_CASH')),
    status              TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'COMPLETED', 'FAILED')),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS bill_inquiry (
    inquiry_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_account_id UUID NOT NULL REFERENCES account (account_id) ON DELETE CASCADE,
    service_id          UUID NOT NULL REFERENCES service (service_id) ON DELETE CASCADE,
    bill_amount         NUMERIC(19, 2) NOT NULL CHECK (bill_amount >= 0),
    service_fee         NUMERIC(19, 2) NOT NULL CHECK (service_fee >= 0),
    total_amount        NUMERIC(19, 2) NOT NULL CHECK (total_amount >= 0),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS bill_inquiry_input (
    input_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    inquiry_id UUID NOT NULL REFERENCES bill_inquiry (inquiry_id) ON DELETE CASCADE,
    field_id   UUID NOT NULL REFERENCES service_input_field (field_id) ON DELETE CASCADE,
    input_value TEXT NOT NULL,
    UNIQUE (inquiry_id, field_id)
);

CREATE TABLE IF NOT EXISTS payment (
    payment_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    inquiry_id          UUID UNIQUE REFERENCES bill_inquiry (inquiry_id) ON DELETE SET NULL,
    customer_account_id UUID NOT NULL REFERENCES account (account_id) ON DELETE CASCADE,
    agent_account_id    UUID REFERENCES account (account_id) ON DELETE SET NULL,
    wallet_id           UUID NOT NULL REFERENCES wallet (wallet_id) ON DELETE CASCADE,
    service_id          UUID NOT NULL REFERENCES service (service_id) ON DELETE CASCADE,
    fee_rule_id         UUID REFERENCES fee_rule (rule_id) ON DELETE SET NULL,
    promotion_id        UUID REFERENCES promotion (promotion_id) ON DELETE SET NULL,
    limit_policy_id     UUID REFERENCES payment_limit_policy (limit_policy_id) ON DELETE SET NULL,
    payment_reference   TEXT NOT NULL UNIQUE,
    biller_reference    TEXT,
    idempotency_key     TEXT,
    bill_amount         NUMERIC(19, 2) NOT NULL CHECK (bill_amount >= 0),
    service_fee         NUMERIC(19, 2) NOT NULL CHECK (service_fee >= 0),
    total_amount        NUMERIC(19, 2) NOT NULL CHECK (total_amount >= 0),
    status              TEXT NOT NULL CHECK (status IN (
                            'INITIATED', 'FUNDS_HELD', 'SENT_TO_BILLER', 'COMPLETED',
                            'FAILED', 'UNKNOWN', 'REJECTED', 'REFUNDED')),
    failure_reason      TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- One payment per customer per idempotency key (NULL keys never collide).
    UNIQUE (customer_account_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS payment_event (
    event_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    payment_id        UUID NOT NULL REFERENCES payment (payment_id) ON DELETE CASCADE,
    event_type        TEXT NOT NULL,
    previous_status   TEXT,
    new_status        TEXT NOT NULL,
    external_event_id TEXT,
    occurred_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    details           TEXT
);

-- A biller callback (e.g. TopUpNet) can be applied only once.
CREATE UNIQUE INDEX IF NOT EXISTS one_payment_event_per_external_id
    ON payment_event (external_event_id) WHERE external_event_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS commission (
    commission_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    payment_id       UUID NOT NULL UNIQUE REFERENCES payment (payment_id) ON DELETE CASCADE,
    agent_account_id UUID NOT NULL REFERENCES account (account_id) ON DELETE CASCADE,
    rate             NUMERIC(9, 4) NOT NULL CHECK (rate >= 0),
    amount           NUMERIC(19, 2) NOT NULL CHECK (amount >= 0),
    status           TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'CREDITED', 'FAILED')),
    credited_at      TIMESTAMPTZ
);

-- Every money movement. Amounts are signed: credits positive, debits negative.
-- TOP_UP / COMMISSION_CREDIT raise available funds; HOLD moves available -> held;
-- CAPTURE consumes held funds; RELEASE moves held -> available.
CREATE TABLE IF NOT EXISTS ledger_entry (
    entry_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    wallet_id     UUID NOT NULL REFERENCES wallet (wallet_id) ON DELETE CASCADE,
    payment_id    UUID REFERENCES payment (payment_id) ON DELETE SET NULL,
    top_up_id     UUID REFERENCES wallet_top_up (top_up_id) ON DELETE SET NULL,
    commission_id UUID UNIQUE REFERENCES commission (commission_id) ON DELETE SET NULL,
    amount        NUMERIC(19, 2) NOT NULL,
    entry_type    TEXT NOT NULL CHECK (entry_type IN (
                      'TOP_UP', 'HOLD', 'CAPTURE', 'RELEASE', 'COMMISSION_CREDIT')),
    description   TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 4. Notifications and audit ----------------------------------------------------

CREATE TABLE IF NOT EXISTS notification (
    notification_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    payment_id           UUID REFERENCES payment (payment_id) ON DELETE SET NULL,
    recipient_account_id UUID NOT NULL REFERENCES account (account_id) ON DELETE CASCADE,
    event_type           TEXT NOT NULL,
    channel              TEXT NOT NULL CHECK (channel IN ('SMS', 'PUSH', 'EMAIL')),
    status               TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENT', 'FAILED', 'UNDELIVERED')),
    message              TEXT NOT NULL,
    retry_count          INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    sent_at              TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS notification_attempt (
    attempt_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    notification_id    UUID NOT NULL REFERENCES notification (notification_id) ON DELETE CASCADE,
    attempt_number     INTEGER NOT NULL CHECK (attempt_number > 0),
    result             TEXT NOT NULL CHECK (result IN ('SUCCESS', 'FAILED')),
    provider_message_id TEXT,
    failure_reason     TEXT,
    attempted_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (notification_id, attempt_number)
);

CREATE TABLE IF NOT EXISTS audit_log (
    log_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_account_id  UUID REFERENCES account (account_id) ON DELETE SET NULL,
    payment_id        UUID REFERENCES payment (payment_id) ON DELETE SET NULL,
    action            TEXT NOT NULL,
    target_type       TEXT,
    target_id         TEXT,
    external_event_id TEXT,
    occurred_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    reason            TEXT,
    details           TEXT
);

-- 5. Reconciliation --------------------------------------------------------------

CREATE TABLE IF NOT EXISTS settlement_batch (
    batch_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    biller_id      UUID NOT NULL REFERENCES biller (biller_id) ON DELETE CASCADE,
    file_name      TEXT,
    file_checksum  TEXT,
    settlement_date DATE NOT NULL,
    status         TEXT NOT NULL DEFAULT 'RECEIVED' CHECK (status IN ('RECEIVED', 'PROCESSED', 'FAILED')),
    received_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS settlement_entry (
    settlement_entry_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    batch_id            UUID NOT NULL REFERENCES settlement_batch (batch_id) ON DELETE CASCADE,
    matched_payment_id  UUID REFERENCES payment (payment_id) ON DELETE SET NULL,
    biller_reference    TEXT NOT NULL,
    amount              NUMERIC(19, 2) NOT NULL CHECK (amount >= 0),
    payment_result      TEXT,
    match_status        TEXT NOT NULL DEFAULT 'UNMATCHED' CHECK (match_status IN ('UNMATCHED', 'MATCHED', 'DIFFERENCE'))
);

-- One settlement entry can match a given payment at most once.
CREATE UNIQUE INDEX IF NOT EXISTS one_settlement_entry_per_payment
    ON settlement_entry (matched_payment_id) WHERE matched_payment_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS reconciliation_report (
    report_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    batch_id               UUID NOT NULL UNIQUE REFERENCES settlement_batch (batch_id) ON DELETE CASCADE,
    generated_by_account_id UUID REFERENCES account (account_id) ON DELETE SET NULL,
    report_date            DATE NOT NULL,
    status                 TEXT NOT NULL DEFAULT 'GENERATED',
    generated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS reconciliation_discrepancy (
    discrepancy_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    report_id           UUID NOT NULL REFERENCES reconciliation_report (report_id) ON DELETE CASCADE,
    payment_id          UUID REFERENCES payment (payment_id) ON DELETE SET NULL,
    settlement_entry_id UUID REFERENCES settlement_entry (settlement_entry_id) ON DELETE SET NULL,
    discrepancy_type    TEXT NOT NULL,
    expected_amount     NUMERIC(19, 2),
    actual_amount       NUMERIC(19, 2),
    reason              TEXT,
    status              TEXT NOT NULL DEFAULT 'OPEN'
);

-- 6. Helpful indexes --------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_payment_customer_created ON payment (customer_account_id, created_at);
CREATE INDEX IF NOT EXISTS idx_payment_status ON payment (status);
CREATE INDEX IF NOT EXISTS idx_payment_event_payment ON payment_event (payment_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_ledger_wallet_created ON ledger_entry (wallet_id, created_at);
CREATE INDEX IF NOT EXISTS idx_ledger_payment ON ledger_entry (payment_id);
CREATE INDEX IF NOT EXISTS idx_wallet_top_up_wallet ON wallet_top_up (wallet_id, created_at);
CREATE INDEX IF NOT EXISTS idx_notification_payment ON notification (payment_id);
CREATE INDEX IF NOT EXISTS idx_audit_payment ON audit_log (payment_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_settlement_entry_batch ON settlement_entry (batch_id);
CREATE INDEX IF NOT EXISTS idx_service_biller ON service (biller_id);
