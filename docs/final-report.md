# PayLink — Final Report

*Advanced Software Engineering year-work project · Team PayLink: Lead
(payments core, CI/deploy), Judy (fees, notifications, TopUpNet), Sama
(catalog, fraud, AquaCo), Roaa (reconciliation, ElectroCo, system status).*

## 1. Overview

PayLink is a bill-payment and digital-wallet system for Egypt (Fawry-like).
Customers pay electricity (ElectroCo), water (AquaCo) and mobile top-ups
(TopUpNet) from a wallet through a web app or with an agent's help. PayLink
earns a per-payment service fee and pays agents 40% of it as commission. It
holds customer money, so the design target is not "it works when nothing goes
wrong": it is **zero double charges and zero negative balances** under retries,
timeouts, duplicate callbacks and concurrent payments.

The system is a modular monolith: Node.js 22 + Express (plain JavaScript),
PostgreSQL 16 accessed with plain SQL migrations over `pg`, RabbitMQ for the
asynchronous notification and reconciliation flows, and a vanilla HTML/CSS/JS
frontend served by the same app.

## 2. Scope and requirements coverage

- **FR-1…FR-28**: all Must, Should and Could requirements are implemented,
  including VERIFIED upgrade, agent-assisted payments with commission,
  velocity blocking, support block/unblock, fee/limit administration,
  notification retries and the daily-summary report. **FR-27** (refund of a
  completed payment) and the **NetCo** batch biller are excluded by Phase-1
  decisions and were not re-added.
- **46 API operations** (41 paths) are documented in `docs/openapi.yaml`; a route-to-spec
  parity check confirms every documented operation is implemented and nothing
  implemented is undocumented.
- Three billers are integrated against mock servers we also built, each with
  its own protocol and failure modes.

## 3. Architecture

Eight modules under `src/modules/`, each with its own tables, tests and public
`index.js` (the Facade):

| Module | Responsibility |
|---|---|
| accounts | auth (scrypt + HMAC tokens), users, wallets/ledger, audit log |
| catalog | billers, services, input fields |
| payments | inquiry, pay orchestration, lifecycle, callbacks, retries |
| integrations | one adapter per biller behind a factory |
| fees | fee rules, promotions, limit policy, quotes, commissions |
| fraud | blocked/min/max/daily/velocity checks |
| notifications | event and message contracts, system status |
| reconciliation | settlement ingestion, comparator, discrepancies |

Cross-module calls go through the public interfaces only. `src/domain/` holds
the pure rules (`money`, `paymentState`, `fees`, `fraud`), which is where most
of the unit coverage sits. Four ADRs record the big decisions: stack correction
(PostgreSQL over SQL Server), modular monolith, data ownership and money
transactions, and event-driven notifications/reconciliation.

## 4. Money correctness

- Balances are **derived from the append-only ledger**; there is no mutable
  balance column to drift. Available = sum of entries; held = held minus
  released/captured.
- A payment moves through one domain state machine
  (`INITIATED → FUNDS_HELD → SENT_TO_BILLER → COMPLETED | FAILED → REFUNDED |
  UNKNOWN`, plus `REJECTED`), and every transition writes its event and audit
  row in the same transaction as the money movement.
- Concurrency: a per-customer advisory lock serialises fraud metrics and
  holds; the wallet row is locked `FOR UPDATE` during the hold; unique indexes
  (`(customer, idempotency_key)`, one event per external event id) are the
  last line of defence, and the losing transaction rolls back completely.
- Money is `NUMERIC` in the database and exact decimals (`decimal.js`) in the
  code, never floats.

## 5. Biller integrations and the ElectroCo v2 change

Each biller implements one adapter contract (`inquire`, `pay`, `queryStatus`)
and is registered in one factory Map:

- **ElectroCo** (REST/JSON) was upgraded to **v2**: renamed fields
  (`meterId`, `payRef`, `txRef`), amounts in **piasters**, and HMAC-SHA256
  signed requests. The change was absorbed **only** in
  `integrations/electroco/`, its mock and configuration; payments, fees and
  the frontend did not change.
- **AquaCo** (SOAP-style XML) accepts exact-amount payments only, maps its own
  error codes to clear customer reasons, and distinguishes `PENDING` (never a
  refusal) from a confirmed refusal.
- **TopUpNet** (async REST) replies *accepted* and later calls back; callbacks
  are secret-checked, parsed, deduplicated by external event id and applied
  exactly once.

Typed errors keep the boundary honest: a timeout means "outcome unknown" (the
hold stays), never "refused".

## 6. Asynchronous evolution (ADR-003)

Payments originally sent notifications inline. Now payments publish domain
events **after commit** to RabbitMQ; a notifications worker consumes them,
persists notifications idempotently, sends, records every attempt and retries
three times before `UNDELIVERED`. A reconciliation worker consumes settlement
submissions the same way. The consequence is deliberate: a broker or SMS
outage delays a receipt but can never fail or roll back a payment. Workers
claim with leases and claim tokens, so a crashed worker's work is recovered,
not stolen.

## 7. Fees, fraud and limits

Fees come from database rules (fixed 2.50 for utility bills, 1.5% with a 1 EGP
minimum for mobile, promotions can zero the fee) quoted at inquiry time. Fraud
evaluates the active limit policy: account blocked, single-payment min/max,
per-verification daily limit (bill amount only, fee excluded), and velocity
(> 5 payments in 60 s triggers a 10-minute temporary block). Rejections are
persisted as `REJECTED` payments with their policy id, and the reason is shown
to the customer.

## 8. Notifications and reconciliation

Notifications: SMS and push on completed/failed/unknown payments, one stable
idempotency key per notification across retries, attempt history, and admin
visibility. Reconciliation: settlement files are ingested, compared to
PayLink payments, and discrepancies persisted as open rows:
amount mismatch, payment not found, missing settlement entry, duplicate
settlement entry, and `PAID_AT_BILLER_MARKED_FAILED` (the biller says paid but
PayLink has it FAILED) which is **flagged, never auto-fixed** (hard case #7).

Who may do what lives in one access matrix (`reconciliation/access.js`):
agents can read the reports; support and admin also submit settlements and
close each flag with `RESOLVED`/`IGNORED` (or reopen it), which records who,
when and why plus an audit row (`PATCH /reconciliation/discrepancies/{id}`).
Totals are computed on the **Africa/Cairo business day**, the same boundary
as the fraud daily limit, and each biller's net fee income (fees minus agent
commissions) is reported. The demo seed creates one clean and one problematic
settlement batch so the console can be exercised immediately.

## 9. Security

scrypt password hashing (salt, constant-time compare), HMAC-signed bearer
tokens with expiry, role guards on every route, constant-time shared-secret
check for callbacks, HMAC signing toward ElectroCo, parameterised SQL only,
secrets from the environment, and no password hash ever leaving the accounts
module. A blocked account is refused at login (`ACCOUNT_BLOCKED`, with a
support dialog) and on every authenticated request, so deactivating an agent
or support employee takes effect immediately instead of at token expiry.
Known limits: no token revocation before expiry and no login rate limiting
(both listed in the quality analysis).

## 10. Frontend

A vanilla multi-page app with one visual system: flat neutral grounds, one
emerald accent, sharp fintech radii, one card and table recipe, 44–48 px
controls, hover/press motion and reduced-motion support, light and dark themes
(following the OS preference until the user chooses). Signed-in pages use a
sidebar app shell; the admin console is a hash-routed master–detail console
with a section per account type, day-grouped tables and a full account panel
(profile, payments, ledger, inline payment dossier).

## 11. Testing and the eight hard cases

`npm test` runs 589 tests serially (`node:test`, `supertest`), against the real
schema in a dedicated test database; domain statement coverage is ~96%
(`npx c8`). All eight brief hard cases are automated:

| # | Hard case | Proof |
|---|---|---|
| 1 | Same payment twice → one charge, same result | `hard-cases/01` (sequential + concurrent) |
| 2 | Slow ElectroCo → UNKNOWN, held | `hard-cases/02` (real mock, retry completes) |
| 3 | AquaCo refusal → failed, hold released, SMS reason | `hard-cases/03` |
| 4 | Two concurrent payments, one balance | `hard-cases/04` (service + HTTP) |
| 5 | SMS down → payment completes, retries → undelivered | `hard-cases/05` |
| 6 | Duplicate TopUpNet callback → once | `hard-cases/06` (sequential + concurrent) |
| 7 | Settlement says paid, we have FAILED → flagged | `hard-cases/07` |
| 8 | New biller → integration + config only | `hard-cases/08` |

## 12. Design patterns

Five patterns are documented with before/after and AI-critique notes in
`docs/patterns.md`: Adapter+Factory (billers), Repository (per-module SQL),
Facade (module surfaces), Command (UNKNOWN retries) and Observer (event-driven
notifications).

## 13. CI/CD and deployment

GitHub Actions: lint → tests with coverage (Postgres and RabbitMQ services) →
domain-coverage gate (> 70%) → Docker build; on `main` it also deploys the
full Compose stack (app and both workers), health-checks `/health`, verifies
the workers run, and rolls back (tears down, prints logs, fails) on any
failure. Docker Compose is the chosen deployment; the comparison with
Kubernetes, PaaS and a bare VM (with their risks) is in
`docs/deployment-comparison.md`.

## 14. Quality

`docs/quality-analysis.md` walks the ISO 25010 attributes that matter here
(correctness, concurrency/integrity, reliability, security, maintainability,
testability, performance, usability) with the mechanism, the evidence and the
limitation for each. The honest weak spots: no outbox for broker publishes, no
token revocation, no login rate limiting, no load testing, and single-host
deployment.

## 15. AI-assisted development

AI assistants were used throughout (implementation, tests, review). Every
member records their own prompts, accepted output and rejected suggestions in
`docs/prompt-log.md`, including at least five rejected/fixed suggestions with
the reason. The pattern notes include the AI critique trail (what was proposed
and why it was rejected) so the reasoning survives the code.

## 16. Limitations and future work

- Publish outbox to close the broker-down window.
- Refresh/revoke tokens and login rate limiting.
- External scheduler for reconciliation files (the producer CLI exists).
- Load testing and observability (metrics/tracing).
- Extraction of the workers into independently scaled services (already
  deployable separately).

## 17. Conclusion

PayLink delivers the full required behaviour, the eight hard cases with
automated proof, an absorbed biller change request, an event-driven evolution
with documented trade-offs, five documented patterns, a tested CI pipeline that
proves deployment and rollback, and an honest quality analysis. The system is
correct where it matters most: money moves exactly once, is always traceable,
and never silently disappears.
