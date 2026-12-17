# Quality analysis

Structured by the ISO/IEC 25010 quality attributes that matter for a wallet
system, each with the mechanism in the codebase, the evidence, and the honest
limitation.

## 1. Functional correctness (the money)

**Mechanisms**
- Balances are always **derived from the append-only ledger**
  (`ledger_entry` sums in `wallets.repository.getBalances`) — there is no
  mutable balance column that can drift.
- Every money movement is one of `TOP_UP`, `HOLD`, `CAPTURE`, `RELEASE`,
  `COMMISSION_CREDIT`, written inside the same transaction as the payment
  state change that caused it.
- Exact decimal arithmetic only (`decimal.js` via `src/domain/money.js`),
  never floats; amounts are stored as `NUMERIC`.
- Payment states follow one domain state machine
  (`src/domain/paymentState.js`) with asserted transitions.

**Evidence** `tests/unit/money.test.js`, `paymentState.test.js`,
`tests/integration/payments.test.js` (ledger rows asserted, not just HTTP
status), hard case #4.

**Limitation** Money is stored as `NUMERIC` and formatted at the boundary;
a full production system would also reconcile the ledger against the bank
settlement daily (we do it against the biller settlement file).

## 2. Concurrency and integrity

**Mechanisms**
- Per-customer advisory transaction lock before fraud metrics and holds
  (`acquireCustomerPaymentLock`), wallet row `FOR UPDATE` in `holdFunds`.
- Unique indexes as the last line of defence: `(customer_account_id,
  idempotency_key)` on `payment`, one event per `external_event_id`, one
  settlement batch per `submission_id`, one notification per
  `(payment_id, channel, event_type)`.
- The losing transaction of a race rolls back **including its capture** and is
  reported as a duplicate, not a 500.

**Evidence** Hard cases #1 (same payment twice, sequential and concurrent),
#4 (balance covers one, HTTP level), #6 (duplicate callbacks, sequential and
concurrent), `payments.test.js` velocity concurrency test.

**Limitation** Tested on a single PostgreSQL instance; distributed-lock
failure modes (advisory lock leaks across pool restarts) rely on transaction
scoping.

## 3. Reliability and recoverability

**Mechanisms**
- Biller timeout → `UNKNOWN`, funds stay held, re-query at 1/5/15 min
  (`retryUnknownPayments` + the scheduler started by `server.js`).
- Notifications retry 3 times → `UNDELIVERED`; claims with leases and claim
  tokens so a crashed worker's work is recovered, never stolen.
- Reconciliation is idempotent by `submissionId`; duplicate settlements are
  flagged, never auto-fixed.
- Publisher is best-effort after commit: a broker outage delays, never loses
  or rolls back money.

**Evidence** Hard cases #2, #5, #7; `notifications-worker.test.js` (20
scenarios incl. crash recovery, stale claims); `reconciliation-rabbitmq.test.js`.

**Limitation** There is no retry for the broker publish itself (the event is
lost if the broker is down at commit time) — a production system would use an
outbox table. Documented in ADR-003.

## 4. Security

**Mechanisms** scrypt password hashes with per-password salt and constant-time
comparison; HMAC-signed bearer tokens with expiry; role guards on every route
(`requireAuth(...roles)`); TopUpNet callbacks authenticated by a constant-time
shared-secret check; all SQL parameterised (no string interpolation of values);
secrets only from environment; the ElectroCo v2 requests HMAC-signed.
Password hashes never leave the accounts module.

**Evidence** `accounts.test.js` (401/403 matrices on every endpoint group),
`topupnet-callback.test.js` secret tests.

**Limitation** Tokens are stateless and cannot be revoked before expiry; no
rate-limiting/lockout on login; callbacks trust the shared secret only (no
per-request signature).

## 5. Maintainability and modifiability

**Mechanisms** eight modules with one public `index.js` each; dependencies point
through module APIs; biller codes registered only in the integrations factory;
hard case #8 demonstrates a new biller with **zero** payments changes.

**Evidence** module READMEs, `docs/architecture/contracts.md`, hard case #8.

**Limitation** The monolith is one deployable; extraction into services would
need the contracts to stay stable (they are already explicit).

## 6. Testability

**Mechanisms** injectable clocks (`now`), adapters and senders in every service
that touches time or the network, so no test sleeps real minutes; a shared
`tests/support/testDb.js` harness migrates a dedicated `paylink_test` database
under an advisory lock and truncates between tests.

**Evidence** ~579 tests (`npm test`), domain statement coverage ~96%
(`npx c8`), all 8 hard cases automated.

**Limitation** Browser behaviour is checked by static-asset tests plus manual
screenshots, by design (no browser test framework in the stack).

## 7. Performance

**Mechanisms** a shared `pg` pool with connection/checkout timeouts, indexed
lookups on every hot path (payment reference, wallet, customer+created),
payments metrics computed in SQL over the window, a 10 s biller timeout so a
slow biller never pins a request forever.

**Limitation** No load testing was performed; the synchronous pay path holds a
request while the biller answers (bounded by the timeout).

## 8. Usability (web frontend)

**Mechanisms** one visual system (flat grounds, one accent, sharp radii,
44–48px controls, visible focus), role-shaped navigation, a master–detail admin
console, day-grouped tables with readable dates, loading/empty/error states
everywhere, light and dark themes.

**Limitation** Not audited with a screen reader end to end; keyboard paths are
covered by the markup rules (labels, focus styles, skip link).
