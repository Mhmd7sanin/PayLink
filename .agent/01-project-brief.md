# 01 — Project brief (what we are building)

## The product

**PayLink** (Egypt, Fawry-like): customers pay utility bills — electricity
(ElectroCo), water (AquaCo), mobile top-up (TopUpNet) — from a digital
wallet, via web pages or through agents (small shops). PayLink earns a
per-payment service fee and pays agents 40% of it as commission. It holds
customer money, so correctness under failure/retries/concurrency is the
whole point: **zero double charges, zero negative balances**.

One payment: login+limits → bill inquiry (amount) → fee+total → fraud
checks → **hold money** → call biller → confirm (capture, fee income,
commission) or fail (release hold) or timeout (`UNKNOWN`, stays held,
re-query 1/5/15 min) → SMS/push receipt → night reconciliation vs
settlement file.

## Billers (mock servers we build to contract)

| Biller | Protocol | Behaviour to handle |
|---|---|---|
| ElectroCo | REST/JSON, fast | Inquiry by meter no.; instant confirm. **Phase 2 change:** v2 = renamed fields, amounts in **piasters**, every request **HMAC-signed** — must be absorbed changing only the ElectroCo integration (+mock/config) |
| AquaCo | SOAP-style XML/HTTP, 2–4s | Different fields/error codes; rejects payment > bill amount |
| TopUpNet | REST, async | Replies `accepted`, later **callback** with success/failed; duplicate callbacks ignored+logged |
| NetCo | Batch CSV | **OPTIONAL — excluded by team decision (ADR in Phase 1 docs). Do not implement.** |

## Fixed business numbers (configuration, not code)

Daily limits 5,000 BASIC / 30,000 VERIFIED EGP (bill amount only, fee
excluded — locked Phase 1 decision) · single payment 5–10,000 EGP ·
electricity/water fee 2.50 fixed · mobile fee 1.5% min 1 EGP (round
half-up) · promotion fee 0 for one biller in a date window · agent
commission 40% of fee on completion · velocity >5 payments/60s → block
10 min · biller timeout 10s → `UNKNOWN` · Unknown re-query ×3 (1/5/15m) ·
notification retry ×3 then undelivered · all money exact decimal.

## Hard cases (each = at least one automated test, §2.7)

1. Same payment sent twice → one charge, second returns first result
2. ElectroCo answers in 12s → `UNKNOWN`, held, “being processed”
3. AquaCo refusal → `FAILED`, hold released, SMS with clear reason
4. Two concurrent payments, balance covers one → one succeeds, other `REJECTED`
5. SMS provider down → payment still completes, notification retried → undelivered
6. TopUpNet callback duplicated → completes once, duplicate ignored+logged
7. Settlement file lists a payment we have `FAILED` → flagged discrepancy, not auto-fixed
8. New biller added → only new integration + config touched

## Functional requirements (FR-1…FR-28, priorities in brief)

Musts include: register BASIC, wallet balance/history, wallet top-up,
ledger-derived balances, admin biller/service CRUD, customer biller list,
inquiry with fee/total, pay from wallet, idempotency, exact lifecycle,
hold/release, timeout→Unknown+retries, TopUpNet callbacks+dedup,
3 billers, fee rules+promotion, limit rejections, support search+history,
SMS+push on completion/failure, audit log. Shoulds: VERIFIED upgrade,
agent pay+commission, velocity block, support block/unblock, fee/limit
admin edits, notification retries, reconciliation report. Coulds
(FR-27 refund-completed, FR-28 daily totals): FR-27 **excluded** by
Phase 1 decision; FR-28 contracted as a summary endpoint.

Full FR/NFR/user-story detail: `docs/requirments/PayLink_Requirements.md`
(Phase 1, historical — do not edit) and `docs/openapi.yaml`.

## The 8 modules (minimum 6 required)

Accounts/Wallet · Biller Catalog · Payment Processing · Biller
Integration · Fees & Commissions · Notifications · Fraud Checks ·
Reconciliation. Each: own folder under `src/modules/`, own tests, public
interface via `index.js`. Ownership table: `docs/architecture/contracts.md` §4.

## Stack (locked)

Node.js 22 + Express (plain JS) · PostgreSQL 16 (Docker) · `pg` driver +
plain SQL migrations (no ORM) · `decimal.js` money · RabbitMQ (evolution
target) · vanilla HTML/CSS/JS frontend (no React — brief grades backend) ·
Docker Compose · GitHub Actions · `node:test` + `c8`. Rationale: ADR-000.

## Grading shape (Phase 2, 70 pts + 10 discussion)

Working system + all 8 hard cases (10) · TDD evidence + >70% domain
coverage (10) · 5 design patterns with before/AI-critique notes (10) ·
ADRs + quality analysis + event evolution (10) · ElectroCo v2 absorbed
in integration only (5) · pipeline/local deploy/health/rollback +
deployment comparison (10) · report/README/demo (5) · individual
discussion: live small change + commit Q&A (10).
