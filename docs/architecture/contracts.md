# PayLink — Module Contracts (Phase 2 contract freeze)

This document freezes the interfaces modules are built against in
parallel. Implementations may change internally; these signatures,
event payloads, and ownership rules may not change without updating
this file and `docs/openapi.yaml` in the same PR.

## 1. Layout and dependency rules

```text
src/
  domain/        Pure logic, NO imports from db/http/modules: money, paymentState, fees, fraud
  db/            pool.js (pg), migrate.js (migration runner)
  modules/
    accounts/    Users, roles, verification, wallet balances, ledger, top-ups, holds
    catalog/     Billers, services, input fields (admin-managed)
    payments/    Payment lifecycle orchestration, idempotency, callback + retry handling
    integrations/ electroco/ aquaco/ topupnet/ netco/ adapters + factory (the only biller-aware code)
    fees/        Loads fee rules/promotions, delegates math to domain/fees
    fraud/       Builds fraud context from DB, delegates decision to domain/fraud
    notifications/ Event publishing contracts + templates (sending lives in the worker)
    reconciliation/ Settlement comparison + discrepancy reports
  app.js         Express factory (routes mounted here as modules land)
  server.js      Migrations, then listen
services/
  notifications-worker/    Consumes RabbitMQ events, sends SMS/push/email with retries
  reconciliation-worker/   Settlement processing executions (also triggerable via API)
mocks/           electroco/ aquaco/ topupnet/  (one small Node server per biller, failure-mode knob)
public/          Simple vanilla HTML/CSS/JS pages served by Express
tests/
  unit/          Pure domain tests (no DB)
  integration/   API + database tests against a test schema/database
  hard-cases/    One test per brief section 2.7 hard case, named by number
db/migrations/   Numbered SQL migrations + seeds (applied by src/db/migrate.js)
```

Rules:

1. Route handlers call only their own module’s service functions.
2. Cross-module calls go through the other module’s **service** exports — never its SQL/repositories.
3. `src/domain/` imports nothing from `db/`, `modules/`, or HTTP. It may import `decimal.js` and sibling domain files.
4. Biller protocol details (REST/XML, field names, piasters, signatures) exist **only** under `modules/integrations/<biller>/` and `mocks/<biller>/`.
5. Money-moving sequences run in one DB transaction (see ADR-002). Services accept an optional pg `client` so the payments coordinator can join wallet/ledger/audit writes into its transaction.

## 2. Public service interfaces (signatures to implement)

Money values are `decimal.js` Decimals inside services (see `src/domain/money.js`); EGP strings (`"352.50"`) at API/DB edges.

```js
// accounts
registerUser({ fullName, phone, password, role })            -> Account
verifyUser(accountId)                                          -> Account (BASIC -> VERIFIED)
blockAccount(actorAccountId, accountId, reason)                -> Account
unblockAccount(actorAccountId, accountId, reason)              -> Account
getWalletByAccountId(accountId)                                -> Wallet
getBalances(walletId)                                          -> { availableEGP, heldEGP }   // from ledger sums
listLedgerEntries(walletId, { limit, offset })                 -> LedgerEntry[]
creditTopUp(client, { walletId, customerAccountId, agentAccountId, amountEGP, method }) -> TopUp (ledger + audit, in tx)
holdFunds(client, { walletId, paymentId, totalEGP })           -> void  // row-locks wallet, throws INSUFFICIENT_FUNDS
captureHold(client, { walletId, paymentId, billAmountEGP, serviceFeeEGP }) -> void // held -> payable + fee income ledger rows
releaseHold(client, { walletId, paymentId, totalEGP })         -> void  // held -> available (refund)

// catalog
listBillers()                                                  -> Biller[] (ACTIVE only)
listServices(billerId)                                         -> Service[] + inputFields (ACTIVE only; unknown/DISABLED biller -> 404 BILLER_NOT_FOUND)
getService(serviceId)                                          -> Service + inputFields (ACTIVE service under ACTIVE biller only)
createBiller(actorAccountId, { billerCode, name })             -> Biller
updateBiller(actorAccountId, billerId, patch)                  -> Biller
disableBiller(actorAccountId, billerId)                        -> Biller
createService(actorAccountId, { billerId, name, category, description, inputFields }) -> Service
updateService(actorAccountId, serviceId, patch)                -> Service
//   Catalog public reads above return ACTIVE, usable records only and take no
//   HTTP role. ADMIN read endpoints additionally see DISABLED records via
//   Catalog-private functions (not exported from catalog/index.js).

// fees (wraps domain/fees with DB-loaded rules)
getFeeQuote({ serviceId, billAmountEGP, at })                  -> { feeRule, promotion, serviceFeeEGP }  // via domain calculateFee
listFeeRules() / updateFeeRule(actorAccountId, ruleId, patch)  -> FeeRule(s)   // admin, no redeploy
createPromotion(actorAccountId, { billerId, name, startDate, endDate, isActive }) -> Promotion

// fraud (wraps domain/fraud with DB-loaded context)
evaluateFraud({ account, billAmountEGP, limitPolicy, now })    -> domain result { allowed, code, reason, blockedUntil }
//   loads: blocked state, today's paid bill-amount total, payments in velocity window

// payments
createInquiry({ customerAccountId, serviceId, input })         -> InquiryResponse // adapter.inquire + fees.getFeeQuote
payBill({ customerAccountId, agentAccountId, inquiryId, idempotencyKey })
  -> Payment   // idempotency check -> create INITIATED -> fraud -> hold (tx) -> FUNDS_HELD
               // -> adapter.pay -> COMPLETED (capture + commission) | FAILED (release -> REFUNDED)
               //                   | UNKNOWN (stays held, retry scheduled 1/5/15 min)
handleBillerResult({ paymentReference, outcome, reason, externalEventId, source })
  -> Payment   // single entry for sync results, retries, callbacks; duplicate externalEventId ignored+logged
queryUnknownPayment(paymentId)                                 -> Payment   // adapter.queryStatus, then handleBillerResult
getPaymentByReference(paymentReference)                        -> Payment | null
getPaymentHistory(paymentReference)                            -> { payment, events }

// integrations — one adapter per biller (Adapter + Factory patterns)
adapter.inquire(input)                                         -> { billAmountEGP, billerReference? }
adapter.pay({ paymentReference, amountEGP, input })            -> { outcome: "SUCCEEDED"|"REFUSED", billerReference?, reason? }
adapter.queryStatus({ paymentReference, billerReference })     -> same outcome shape
getAdapter(billerCode)                                         -> adapter   // Factory; unknown code throws

// notifications (core side: publishing only, after DB commit — ADR-003)
publishPaymentCompleted(payment) / publishPaymentFailed(payment) / publishPaymentUnknown(payment)
// worker side: consume event -> send via channel sender -> notification + attempts rows

// reconciliation
submitSettlement({ billerId, settlementDate, fileName, submissionId, entries }, { actorAccountId } = {})
                                                                 -> ReconciliationReport
getReport(reportId)                                            -> ReconciliationReport + discrepancies
getDailySummary(date)                                          -> per-biller totals from payment/commission (query, no table)
listSettlementBatches()                                        -> SettlementBatchSummary[] (Admin Console, §2 below)
//   Matching — Reconciliation Decision #1, Option B (recovered from the
//   merged Wave-A comparator/README): settlement entries match PayLink
//   payments by paymentReference only (exact string, no trimming,
//   normalization, or fallback to billerReference). amountEGP is validated
//   against the payment bill amount (never the fee-inclusive total) and
//   billerReference exactly when the payment carries one. paymentReference
//   is therefore part of SettlementEntryInput (nullable: omission is a
//   MISSING_PAYMENT_REFERENCE discrepancy, not a 400) and is persisted on
//   settlement_entry.payment_reference (migration 006; renumbered from 005
//   because origin/main already uses 005 for notifications).
//   Idempotency: every submission carries a stable submissionId — explicit
//   when the producer/API caller supplies one (preserved verbatim by the
//   publisher, worker, and service across retries/redelivery), otherwise
//   deterministically derived from the submission content (never random).
//   settlement_batch.submission_id has a partial unique index
//   (one_batch_per_submission, migration 007); submitSettlement claims the
//   id with INSERT ... ON CONFLICT DO NOTHING inside its transaction and,
//   on conflict, returns the existing report unchanged. One logical
//   submission therefore yields exactly one batch/report across the API,
//   the publisher, and broker redelivery. The synchronous API remains the
//   manual trigger (HTTP 201 + report); scripts/publish-settlement.js is
//   the in-repository asynchronous producer. No scheduler is implemented:
//   an external cron/nightly job would invoke that CLI (see §3).
//   Hard Case #7 canonical settlement results: PAID, SUCCESS, SUCCEEDED,
//   COMPLETED (result code case-insensitive; references stay exact). Such a
//   result for a FAILED payment yields PAID_AT_BILLER_MARKED_FAILED —
//   flagged OPEN for support, never auto-fixed (no payment-state rewrite,
//   refund, capture, ledger, or wallet movement).
//   Relevant payments for a batch: the biller's payments created on
//   settlementDate plus any payment explicitly referenced by an entry.
//   Daily summary definitions: paymentCount = payments created that day;
//   totalFeesEGP = service fees of COMPLETED payments only (failed holds
//   are released, never captured); totalCommissionsEGP = commission rows of
//   that day's payments; failureCount = FAILED + REFUNDED that day.

// audit (every module that moves money or performs admin actions)
writeAudit(client, { actorAccountId, paymentId?, action, targetType, targetId, reason, details }) -> void  // same tx
```

### Admin Console read APIs (added to scope 2026-12-14)

Read-only, `SUPPORT_EMPLOYEE`/`ADMIN` only, for the website Admin
Console (frontend lead: team lead; pages in `public/`). The console
renders timelines from stored timestamps — payment steps/durations
from `payment_event`, delivery attempts from `notification_attempt`,
wallet history from `ledger_entry`, audit who/when/why from
`audit_log`, and reconciliation comparison from the recon tables.
The browser never queries PostgreSQL/RabbitMQ/Docker directly and
never receives secrets or raw container logs (see §5).

```text
listWalletTransactionsForAccount(accountId)                  -> LedgerEntry[]        // accounts
listPaymentAudit(paymentReference)                           -> AuditLogEntry[]      // payments
listNotifications({ paymentReference?, status?, customerAccountId? })
                                                             -> NotificationWithAttempts[]  // notifications
listSettlementBatches()                                      -> SettlementBatchSummary[]     // reconciliation
getSystemStatus()                                            -> SystemStatus  // notifications aggregator:
   // DB ping (SELECT 1 latency), RabbitMQ queue depths/consumers via amqplib; no credentials exposed
```

Auth (to be implemented with the accounts module): passwords hashed with
Node `crypto.scrypt`; `POST /auth/login` issues a Bearer token carrying
`accountId + role`. Role gates: catalog/fees/limits/promotions/daily
summary = `ADMIN`; block/unblock, payment history, reconciliation
reports, settlement submission and settlement-batch listing =
`SUPPORT_EMPLOYEE` or `ADMIN`; agent top-up / pay-on-behalf =
`AGENT`; callback = biller-shared-secret/signature check per adapter
contract. Wallet reads/self top-up/payments = `CUSTOMER` (pay-on-behalf
also `AGENT`); support/admin accounts have no wallet. Payment history =
owning customer/agent or `SUPPORT_EMPLOYEE`/`ADMIN`. Until auth lands, routes must still enforce the same role
checks against a development header — modules must not ship ungated.

## 3. Events (RabbitMQ, names are contract)

| Event | Published when | Payload (JSON) |
|---|---|---|
| `PaymentCompleted` | Payment reaches COMPLETED (in DB tx committed) | `{ paymentId, paymentReference, customerAccountId, agentAccountId, billerCode, billAmountEGP, serviceFeeEGP, totalAmountEGP, completedAt }` |
| `PaymentFailed` | Payment reaches FAILED/REFUNDED with hold released | `{ paymentId, paymentReference, customerAccountId, reason, refundedTotalEGP, failedAt }` |
| `PaymentUnknown` | Payment enters UNKNOWN | `{ paymentId, paymentReference, customerAccountId,totalAmountEGP, unknownAt }` |
| `SettlementSubmitted` | An asynchronous producer hands a daily settlement batch to reconciliation (ADR-003; added with the reconciliation worker — no settlement event existed before). In-repository producer: `scripts/publish-settlement.js <settlement.json>` (manual CLI; a future external scheduler/cron/biller gateway invokes that command — no scheduler is implemented) | Envelope `{ name: "SettlementSubmitted", payload: { billerId, settlementDate, fileName, submissionId, entries } }` on exchange `paylink.events`, routing key `SettlementSubmitted`, queue `reconciliation.settlements`. `submissionId` is stamped by the publisher (explicit value preserved, otherwise deterministic content hash) and deduplicates in the service via `one_batch_per_submission`, so redelivery after commit-before-ACK returns the existing report instead of duplicating. `POST /reconciliation/settlements` remains the synchronous manual trigger into the same `submitSettlement` service (HTTP 201 + report) and does not publish this event; the API and CLI paths are mutually exclusive per submission. The worker ACKs after the atomic commit, drops poison (invalid JSON/shape, 4xx validation, integrity violations), and NACK-requeues transient failures. |

Money fields in events are EGP strings with two decimals. Consumers must be idempotent per `paymentId + event` (duplicate deliveries are counted in `notification_attempt`, never double-sent silently — log them).

## 4. Table ownership (primary writer; others read via owner service)

| Tables | Owner module |
|---|---|
| `app_user`, `account`, `customer` | accounts |
| `wallet`, `ledger_entry`, `wallet_top_up` | accounts |
| `biller`, `service`, `service_input_field` | catalog |
| `payment`, `payment_event`, `bill_inquiry`, `bill_inquiry_input` | payments |
| `fee_rule`, `promotion` | fees |
| `payment_limit_policy` | fees (admin) — consumed by fraud/payments |
| `commission` | payments (created on completion; credited via accounts ledger call) |
| `notification`, `notification_attempt` | notifications worker |
| `settlement_batch`, `settlement_entry`, `reconciliation_report`, `reconciliation_discrepancy` | reconciliation |
| `audit_log` | writer of the underlying action, via accounts’ `writeAudit` helper |

## 5. Cross-cutting contracts

- **Errors:** API errors are `{ "error": { "code": "...", "message": "..." } }` with codes like `INSUFFICIENT_FUNDS`, `IDEMPOTENCY_REPLAY`, `FRAUD_REJECTED`, `BILLER_REFUSED`, `PAYMENT_UNKNOWN`. Domain throws stay typed (`TypeError`/`RangeError`/`Error` with messages) and are mapped at the route layer.
- **Money:** EGP strings/decimals only outside integrations; ElectroCo v2 piasters + HMAC signing exist only inside `integrations/electroco/` (and its mock). This is the change-request boundary.
- **Config:** all limits/fees/timeouts (10s biller timeout, retry delays 1/5/15 min, velocity values) come from DB config (`payment_limit_policy`, `fee_rule`, env for timeouts) — never hardcoded in services. Seeded defaults match brief §2.6.
- **Determinism for tests:** services accept an injectable `now` where time matters (fraud, promotion, retries) and adapters are injectable into payments, so hard-case tests never sleep real minutes.
- **IDs:** internal UUIDs in paths; payments also carry unique human `paymentReference` (`PAY-...`) used by support search and biller calls.
- **Admin Console boundary:** web admin pages are read-only observability plus the already-contracted business controls (block/unblock, biller disable, fee/limit/promotion edits, settlement submission). They must not expose env values, credentials, raw Docker/container logs, or host control; system health is the aggregated `GET /admin/system/status` only. Deep debugging (psql, RabbitMQ UI, container logs, automated tests) remains a developer activity — the console is the demo/support surface, not a replacement for tests.

## 6. Team allocation (suggested; lead confirms names)

| Member | Primary module(s) | Pattern owned | Hard cases primarily owned |
|---|---|---|---|
| Lead | accounts/wallet + payments core, integration, ElectroCo v2, **Frontend Lead (`public/` incl. Admin Console pages, built with AI assistance)** | State, Command | #1, #4 |
| Member B | integrations + mocks | Adapter, Factory | #2, #3, #6, #8 |
| Member C | catalog + fees + fraud services | Strategy, Chain of Responsibility | fee/limit/velocity tests |
| Member D | notifications worker + reconciliation + admin read APIs (`/admin/notifications`, `/admin/reconciliation/batches`, `/admin/system/status`) | Observer (events) | #5, #7 |

Every member: unit tests for their domain/service logic (≥70% domain
coverage overall), OpenAPI accuracy for their endpoints, integration
tests for their routes, 3+ prompt-log entries under their real name,
and a teach-back of their module before the freeze.
