# Payment Processing module

**Responsibility:** the payment lifecycle (§2.2): inquiry → idempotency →
fraud → hold → biller call → capture/release → commission → events;
Unknown retries (1/5/15 min); TopUpNet callbacks; support lookup/history.

**Owns tables:** `payment`, `payment_event`, `bill_inquiry(+input)`, creates `commission` rows (credited via Accounts `creditCommission`).

**Public interface (`index.js`):** `createInquiry`, `payBill`, `handleBillerResult`, `queryUnknownPayment`, `retryUnknownPayments`, `getPaymentByReference`, `getPaymentHistory`, `listPayableServices`, `createUnknownRetryScheduler`, `createPaymentsRouter`.

**Internal structure (one responsibility per folder):**
`inquiry/inquiry.service.js` (bill inquiry + quote) ·
`pay/pay.service.js` (pay orchestration: idempotency→fraud→hold→biller) ·
`lifecycle/transitions.js` (state moves + events/audit) ·
`lifecycle/complete.js` (capture + commission) ·
`lifecycle/fail.js` (release → REFUNDED) ·
`lifecycle/results.js` (sync/callback/retry outcome handling, UNKNOWN retries) ·
`queries/queries.service.js` (lookup + history) ·
`queries/payable-services.service.js` (what the Pay page may offer) ·
`retry/retry-scheduler.js` (the UNKNOWN sweep's production trigger) ·
`shared.js` (amount parsing, references, adapter resolution, error mapping) ·
`payments.repository.js` · `dto.js` · `errors.js` · `publisher.js` · `routes.js` ·
`payments.service.js` (thin facade re-exporting the split services).

**Key rules:** only `domain/paymentState` transitions; hold before biller call; `UNKNOWN` never auto-refunded; duplicate idempotency keys and duplicate callback `externalEventId`s return the original result without re-charging; event+audit written in the same transaction as each state change; events publish **after** commit (publisher.js, best-effort); payment reference is generated server-side (`PAY-YYYYMMDD-XXXXXXXX`).

**Fraud boundary:** `fraud.stub.js` is a thin adapter delegating to the real
Fraud service (`src/modules/fraud/index.js` → `evaluateFraud`); it only
supplies the active Fees policy when the caller omits one — policy mapping
and validation live in Fraud. `pay/pay.service.js` evaluates fraud inside
Tx1 after a per-customer advisory lock, with metrics from the payments
repository (daily: eligible previous bill amounts today in Africa/Cairo,
excluding the current payment; velocity: attempts in the policy window
including the current INITIATED attempt) and one captured `now`. A fraud
rejection commits its REJECTED history (and velocity temp block via
Accounts `applyTemporaryBlock`) before the 422 is thrown.

**API:** `GET /payable-services` (customer/agent: active services whose biller has a deployed adapter **and** which have an active fee rule) · `POST /inquiries` (201) · `POST /payments` (+ `Idempotency-Key`; 200 replay/failed, 201 completed, 202 unknown) · `GET /payments` (own payments) · `GET /payments/{ref}` (owner/support) · `GET /payments/{ref}/history` (owner/support/admin) · `POST /callbacks/top-up-net` (`X-TopUpNet-Secret`).

**UNKNOWN retries:** `retryUnknownPayments` re-queries due payments (1/5/15 min); `createUnknownRetryScheduler` runs the sweep every `UNKNOWN_RETRY_INTERVAL_MS` (default 60s, 0 disables) from `server.js`, one sweep at a time with an unref'd timer. A biller with catalog rows but no deployed adapter answers `502 BILLER_NOT_CONFIGURED` (configuration, never a 500).

**Tests:** `tests/integration/payments.test.js` (inquiry/pay/idempotency/refusal/commission/roles + real-Fraud scenarios: blocked/min/max/daily/velocity/temp-block/expiry/replay/concurrency + payable-services filtering and the missing-adapter error) · `tests/unit/payments-retry-scheduler.test.js` (sweep interval, no overlap, failure isolation) · `tests/hard-cases/01-…`, `02-…`, `04-…`.
