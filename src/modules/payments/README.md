# Payment Processing module

**Responsibility:** the payment lifecycle (§2.2): inquiry → idempotency →
fraud → hold → biller call → capture/release → commission → events;
Unknown retries (1/5/15 min); TopUpNet callbacks; support lookup/history.

**Owns tables:** `payment`, `payment_event`, `bill_inquiry(+input)`, creates `commission` rows (credited via Accounts `creditCommission`).

**Public interface (`index.js`):** `createInquiry`, `payBill`, `handleBillerResult`, `queryUnknownPayment`, `retryUnknownPayments`, `getPaymentByReference`, `getPaymentHistory`, `createPaymentsRouter`.

**Internal structure (one responsibility per folder):**
`inquiry/inquiry.service.js` (bill inquiry + quote) ·
`pay/pay.service.js` (pay orchestration: idempotency→fraud→hold→biller) ·
`lifecycle/transitions.js` (state moves + events/audit) ·
`lifecycle/complete.js` (capture + commission) ·
`lifecycle/fail.js` (release → REFUNDED) ·
`lifecycle/results.js` (sync/callback/retry outcome handling, UNKNOWN retries) ·
`queries/queries.service.js` (lookup + history) ·
`shared.js` (amount parsing, references, adapter resolution, error mapping) ·
`payments.repository.js` · `dto.js` · `errors.js` · `publisher.js` · `routes.js` ·
`payments.service.js` (thin facade re-exporting the split services).

**Key rules:** only `domain/paymentState` transitions; hold before biller call; `UNKNOWN` never auto-refunded; duplicate idempotency keys and duplicate callback `externalEventId`s return the original result without re-charging; event+audit written in the same transaction as each state change; events publish **after** commit (publisher.js, best-effort); payment reference is generated server-side (`PAY-YYYYMMDD-XXXXXXXX`).

**Fraud boundary (Sama swap point):** `fraud.stub.js` implements the frozen
`evaluateFraud({account, billAmountEGP, dailyPaidAmountEGP?, paymentsLastMinute?, limitPolicy?, now?})`
contract over the pure domain chain + active fee policy (daily/velocity counters
zero-filled until the real service loads them). When `src/modules/fraud`
exports its own `evaluateFraud`, `payments.service.js` prefers it automatically
(`checkFraudWithStub`) — delete/retire the stub then; no Payments logic changes.

**API:** `POST /inquiries` (201) · `POST /payments` (+ `Idempotency-Key`; 200 replay/failed, 201 completed, 202 unknown) · `GET /payments/{ref}` (owner/support) · `GET /payments/{ref}/history` (support/admin) · `POST /callbacks/top-up-net` (`X-TopUpNet-Secret`).

**Tests:** `tests/integration/payments.test.js` (inquiry/pay/idempotency/refusal/commission/roles) · `tests/hard-cases/01-…` (duplicate), `02-…` (timeout→UNKNOWN), `03-…` (AquaCo refusal→refund), `06-…` (double callback). HTTP-level #4 lands when fraud service merges (velocity/daily counters become real).
