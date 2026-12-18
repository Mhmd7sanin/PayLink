# Design patterns (5) with before / after and AI-critique notes

Each note follows the same shape: **intent**, **before** (the naive shape the code
started from), **after** (what the codebase does now, with its location), and
**AI critique** (what an assistant first proposed and why we changed it).

## At a glance

| # | Pattern | Folder(s) | The seam it protects |
|---|---|---|---|
| 1 | Adapter + Factory | `src/modules/integrations/` (+ `mocks/`) | a new biller touches only the edge (hard case #8) |
| 2 | Repository | `src/modules/*/**/*.repository.js` (e.g. `accounts/users`, `accounts/wallets`, `payments/payments.repository.js`, `reconciliation/reconciliation.repository.js`) | SQL stays owned by one module; services stay testable |
| 3 | Facade | `src/modules/*/index.js` (e.g. `payments/index.js`, `payments/payments.service.js`) | other modules see a small, stable surface |
| 4 | Command | `src/modules/payments/lifecycle/results.js` (`retryUnknownPayments`), `payments/retry/retry-scheduler.js`, `payments/publisher.js` | retries are durable, state-driven and restart-safe |
| 5 | Observer (event-driven) | `payments/publisher.js` → RabbitMQ → `services/notifications-worker/`, `services/reconciliation-worker/` | receipts and reports never block or fail money |

---

## 1. Adapter + Factory (biller integrations)

**Intent.** Talk to three billers with completely different protocols
(REST/JSON, SOAP/XML, asynchronous callbacks) behind one interface, and add a
fourth without touching payments.

**Before.** Payments code knew each biller: `if (billerCode === "ELECTROCO") …`
with ElectroCo-specific request building inline.

**After.** `src/modules/integrations/` gives every biller the same contract
(`inquire`, `pay`, `queryStatus`) and one factory Map registers the codes
(`integrations/index.js`). Payments only ever calls `getAdapter(code)`. This is
what hard case #8 proves: a new biller is one adapter folder plus one Map entry
(plus catalog/config rows).

**AI critique.** The first suggestion was an `if/else` chain inside
`pay.service.js`. We rejected it: it would make every new biller touch the
payments module, exactly what the brief's hard case #8 forbids. A `switch`
inside a `factory.js` was better but still centralised; the `Map` registry keeps
the factory closed for modification and safely rejects `constructor`/
`toString`-style codes.

---

## 2. Repository (per-module SQL ownership)

**Intent.** Keep SQL in one layer per module so services stay testable and each
module owns its tables.

**Before.** A shared data-access file queried every table; any module could
join into another module's schema.

**After.** Each module has its repositories (`accounts/users`,
`accounts/wallets`, `payments/payments.repository.js`, `reconciliation/
reconciliation.repository.js`, …) and services only call their own module's
repository through the module's public API. Transactions are passed in as a
`client`, never created inside a repository.

**AI critique.** The assistant suggested pulling in an ORM (Sequelize) for the
models. Rejected: the brief fixes the stack to `pg` + plain SQL migrations, and
an ORM would hide the row-locks and unique indexes the money correctness
depends on. Keeping explicit SQL made the `FOR UPDATE` hold, the advisory locks
and the idempotency indexes visible in review.

---

## 3. Facade (module surfaces)

**Intent.** A module exposes a small public interface; everything else is
internal.

**Before.** Routes reached into other modules' internal files (e.g. importing
`users.repository` from payments).

**After.** Every module has an `index.js` that re-exports only its public API
(`payments/index.js` exposes `payBill`, `handleBillerResult`,
`retryUnknownPayments`, the router, …). Internals are split by concern
(`payments/inquiry`, `payments/pay`, `payments/lifecycle`, `payments/queries`)
but callers never see that split. `payments.service.js` is a thin facade kept
for backwards compatibility.

**AI critique.** The assistant kept adding exports "just in case". We pruned
them: an export is a contract with other modules, and a wide surface makes the
module boundaries untestable. The review rule is that a new export needs a
caller outside the module.

---

## 4. Command (UNKNOWN-payment retries)

**Intent.** A timed-out payment is not a failure: it is held and re-queried at
1, 5 and 15 minutes. Each retry is a command decided from persisted state.

**Before.** The first draft used `setTimeout` per payment inside the request
handler. A restart lost every pending retry, and timers kept the process alive.

**After.** `retryUnknownPayments()` reads `UNKNOWN` rows from the database,
checks which retry is due (`UNKNOWN_RETRY_DELAYS_MINUTES = [1, 5, 15]`), and
executes `queryUnknownPayment(paymentId)` as a command. Nothing lives only in
memory: a crash loses no retry. `createUnknownRetryScheduler`
(`payments/retry/retry-scheduler.js`) triggers the sweep on an interval from
`server.js` (0 disables it), one sweep at a time, with an unref'd timer.

**AI critique.** The assistant proposed an in-memory queue with `setTimeout`.
We rejected it: retries must survive restarts and multiple instances, so the
database is the queue. It also proposed retrying every payment forever; we kept
the brief's three delays and let reconciliation own the long tail.

---

## 5. Observer / event-driven notifications (ADR-003)

**Intent.** A payment's receipt (SMS/push) must never block or fail the
payment, and a failed provider must be retried independently.

**Before.** The payment service called the SMS sender inside the money
transaction. A dead SMS provider failed the payment.

**After.** Payments publish `PaymentCompleted`/`PaymentFailed`/
`PaymentUnknown` to RabbitMQ **after** the DB commit (`payments/publisher.js`);
`services/notifications-worker` consumes them, creates notification rows
(idempotent by `(payment_id, channel, event_type)`), sends, records attempts and
retries 3 times before `UNDELIVERED`. `services/reconciliation-worker`
observes settlement events the same way. A broker outage delays a receipt but
never loses or rolls back a payment (publisher failures are logged and
swallowed).

**AI critique.** The assistant first mirrored the notification into the payment
transaction for "consistency". We rejected it: the brief requires the payment
to complete while SMS is down (hard case #5). Publishing after commit plus an
at-least-once consumer with idempotent persistence is the documented trade-off:
the worker may resend at most once on a crash, which the stable
`idempotencyKey` (the notification id) covers.
