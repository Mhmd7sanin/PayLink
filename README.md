# PayLink

PayLink is a bill-payment and digital-wallet system (Fawry-like, Egypt) built as an Advanced Software Engineering year-work project. Customers pay utility bills from a wallet — electricity (ElectroCo), water (AquaCo), and mobile top-up (TopUpNet) — through a web UI or via agents (small shops), while every money movement is recorded in a ledger and an audit log.

The core promise: **zero double charges, zero negative balances** — correct under retries, timeouts, duplicate callbacks, and concurrent payments.

## Table of contents

- [Quick start (Docker)](#quick-start-docker)
- [Demo / testing accounts](#demo--testing-accounts)
- [Using the UI](#using-the-ui)
- [Services and ports](#services-and-ports)
- [API overview](#api-overview)
- [How a payment works](#how-a-payment-works)
- [Business rules](#business-rules)
- [Architecture](#architecture)
- [Configuration](#configuration)
- [Running locally without Docker](#running-locally-without-docker)
- [Tests and the 8 hard cases](#tests-and-the-8-hard-cases)
- [Project structure](#project-structure)
- [Troubleshooting](#troubleshooting)
- [Documentation](#documentation)

## Quick start (Docker)

Prerequisites: Docker with Compose v2.

```powershell
cp .env.example .env
# edit .env and set the required secrets: DB_PASSWORD, RABBITMQ_PASSWORD,
# AUTH_SECRET, TOPUPNET_SECRET (compose refuses to start without them)

docker compose up --build
```

Then open:

| URL | What |
|---|---|
| http://localhost:3000 | Web UI (home, login, wallet, pay, history, admin) |
| http://localhost:3000/health | Health check |
| http://localhost:3000/api-docs | Swagger UI (OpenAPI) |
| http://localhost:15672 | RabbitMQ management (`paylink` / your `RABBITMQ_PASSWORD`) |

On startup the app runs the SQL migrations and seeds the demo accounts automatically (disable with `SEED_DEMO=false`). You can log in with a demo account from the table below **immediately** — no registration needed.

Stop with `docker compose down`. Add `-v` **only** when you deliberately want to wipe all data (registered accounts, wallets, payments) and start from a clean database.

## Demo / testing accounts

> Local testing/demo only — every demo account uses the same password: **`DemoPass123!`**

| Phone (login) | Password | Name | Role / type | Good for testing |
|---|---|---|---|---|
| `01000000001` | `DemoPass123!` | Sara Ahmed | CUSTOMER — **BASIC** | Funded wallet (demo top-up + one completed ElectroCo payment `PAY-DEMO-0001`), pay/history/wallet screens |
| `01000000002` | `DemoPass123!` | Omar Khalil | CUSTOMER — **VERIFIED** | Higher daily limit (30,000 EGP); wallet starts empty — top up first |
| `01000000003` | `DemoPass123!` | Mina Agent | AGENT | Agent-assisted payments + commission (40% of fee, already has 1.00 EGP commission) |
| `01000000004` | `DemoPass123!` | Mona Support | SUPPORT_EMPLOYEE | Payment history/timeline, audit trail, reconciliation screens |
| `01000000005` | `DemoPass123!` | Adam Admin | ADMIN | Admin console: accounts, fees, billers/services, reconciliation, system status |

Notes:

- Log in on the **Login page** with the phone number + password above (there is no username).
- The seed is **idempotent**: restarting the app or running `npm run db:seed` never duplicates or deletes accounts or settlement batches — it only adds what is missing.
- The seed also creates **two settlement batches** for Reconciliation (both dated 2026-12-18): one clean file and one with two real problems to solve (an amount mismatch and an unknown reference).
- Accounts you register yourself are stored in PostgreSQL and survive restarts. They disappear only if the database volume is wiped (`docker compose down -v`) — after that, just re-register or re-seed.
- Biller mock modes are environment-driven (`ELECTROCO_MOCK_MODE`, `AQUACO_MOCK_MODE`, `TOPUPNET_MOCK_MODE`), so you can demo refusals, delays and duplicate callbacks without code changes.

## Using the UI

Plain HTML/CSS/JavaScript served by the backend (no build step, no React):

- **Home / Login / Register** — register a CUSTOMER (starts BASIC; agents and staff accounts are created by support/admin), log in by phone. A **blocked** account sees a dialog telling it to contact customer support (all roles).
- **Wallet** — balance (available vs held), transactions, top up, and a verification toggle (BASIC ↔ VERIFIED, each with its daily limit).
- **Pay** — lists only services that are **fully configured** (deployed biller adapter + active fee rule); tap a card, then a demo meter/phone chip to fill the inquiry form, see bill + fee + total, and pay. Agents first resolve the customer by **phone number** (not a UUID) and see the customer's details before paying.
- **History** — your payments; tracing one opens the full details + state timeline in a **dialog**. Agents also get a read-only settlement-checks panel.
- **Admin Console** (ADMIN / SUPPORT_EMPLOYEE) — one section per account type (Customers, Agents, Support, Admins) with a table and a full account panel: profile, payments, ledger (agents), payment dossier by reference, block/unblock, and verification level. Plus **Fees** (per-service fee editor), **Billers**/**Services** (separate panels, enable/disable billers), **Reconciliation** (batches → report → resolve each flag with a note) and **System status**.

Role-based navigation: customers see Home/Wallet/Pay/History, agents additionally pay on behalf of a customer, support/admin get the console screens.

## Services and ports

`docker compose up` starts the full stack:

| Service | Port(s) | Purpose |
|---|---|---|
| `app` | 3000 | Express API + static UI |
| `db` | 5432 | PostgreSQL 16 (data in the `postgres_data` volume) |
| `rabbitmq` | 5672, 15672 | Event broker (management UI on 15672) |
| `electroco-mock` | 9101 | ElectroCo mock biller (REST/JSON v2, HMAC-signed, amounts in piasters) |
| `aquaco-mock` | 3102 (host port configurable via `AQUACO_MOCK_HOST_PORT`) | AquaCo mock biller (SOAP-style XML over HTTP, exact-amount-only) |
| `topupnet-mock` | 4010 | TopUpNet mock biller (async: replies *accepted*, later calls back success/failed) |
| `notifications-worker` | — | Consumes payment events from RabbitMQ, sends SMS/PUSH (simulated log senders), retries failed sends |
| `reconciliation-worker` | — | Consumes settlement submissions, runs reconciliation against payments |

Mock failure modes (set in `.env`, then restart that service):

- The mocks can also **send settlement files by themselves**: every `SETTLEMENT_EVERY_N` (3) settled payments they publish the real `SettlementSubmitted` event built from the payments they recorded (`SETTLEMENT_MODE=mixed` adds one bad entry every second file), so Reconciliation runs end to end without Swagger. Config: `SETTLEMENT_*` in `.env.example`.

- ElectroCo: `normal | delay | refuse | http500 | malformed`
- AquaCo: `normal | refuse | delay | malformed | http500 | pending`
- TopUpNet: `accepted-success | accepted-failed | refused-immediately | delayed-callback | duplicate-callback`

## API overview

Base URL: `http://localhost:3000` · Auth: `Authorization: Bearer <accessToken>` from `POST /auth/login` · Full contract: [docs/openapi.yaml](docs/openapi.yaml) (41 paths / 46 operations, also at `/api-docs`). Errors use one shape: `{ "error": { "code": "...", "message": "..." } }`.

| Area | Endpoints |
|---|---|
| Auth & accounts | `POST /auth/register`, `POST /auth/login`, `GET /accounts/me`, `POST /accounts/me/verify`, `POST /accounts/me/verification-level` (customer toggles BASIC ↔ VERIFIED), `POST /accounts/{id}/block`, `POST /accounts/{id}/unblock`, `GET /customers/by-phone/{phone}` (agent), `POST /admin/customers/{id}/verification-level` (support/admin), `POST /admin/accounts` (staff onboarding) |
| Wallet | `GET /wallets/me/balance`, `GET /wallets/me/transactions`, `POST /wallets/me/topups`, `POST /wallets/{customerAccountId}/topups` (agent cash top-up) |
| Catalog | `GET/POST /billers`, `PATCH /billers/{id}`, `POST /billers/{id}/disable`, `GET /billers/{id}/services`, `POST/GET/PATCH /services[/{id}]` |
| Inquiries & payments | `GET /payable-services` (adapter + fee rule ready), `POST /inquiries`, `POST /payments` (requires `Idempotency-Key` header), `GET /payments` (my payments), `GET /payments/{paymentReference}`, `GET /payments/{paymentReference}/history` |
| Biller callback | `POST /callbacks/top-up-net` (header `X-TopUpNet-Secret`) |
| Fees & limits (admin) | `GET/POST/PATCH /admin/fee-rules`, `GET/PUT /admin/payment-limits`, `POST /admin/promotions`, `GET /admin/reports/daily-summary` (with net fee income) |
| Admin reads | `GET /admin/customers` (role filter), `GET /admin/customers/{accountId}/profile`, `GET /admin/customers/{accountId}/payments`, `GET /admin/wallets/{accountId}/transactions`, `GET /admin/payments/{paymentReference}/audit`, `GET /admin/notifications`, `GET /admin/reconciliation/batches`, `GET /admin/system/status` |
| Reconciliation | `POST /reconciliation/settlements`, `GET /reconciliation/reports/{reportId}`, `PATCH /reconciliation/discrepancies/{discrepancyId}` (close/reopen with a note) |

## How a payment works

```
login + limits → bill inquiry (amount + fee quote) → fraud checks →
hold money → SENT_TO_BILLER → call biller →
  ├─ confirmed  → capture hold (+ fee income, + agent commission) → COMPLETED
  ├─ refused    → release hold → FAILED → REFUNDED (reason kept for the SMS)
  └─ no answer  → UNKNOWN (money stays held) → re-query at 1 / 5 / 15 min
→ SMS/PUSH receipt (RabbitMQ → notifications worker)
→ night-time reconciliation vs the biller settlement file
```

Payment states: `INITIATED → FUNDS_HELD → SENT_TO_BILLER → COMPLETED | FAILED → REFUNDED | UNKNOWN`, plus `REJECTED` for limit/fraud blocks before any hold. Balances are always derived from the append-only ledger — no mutable balance column to drift.

## Business rules

Fixed numbers from the brief (stored as DB configuration, never hardcoded in services):

- Daily limits (bill amount only, fee excluded): **5,000 EGP BASIC / 30,000 EGP VERIFIED**; single payment **5–10,000 EGP**.
- Fees: electricity/water **2.50 EGP fixed**; mobile **1.5% (min 1 EGP, round half-up)**; active promotion ⇒ **0 fee** for that biller in its window.
- Agent commission: **40% of the service fee** on completion.
- Fraud/velocity: more than **5 payments in 60s** ⇒ temporary block (10 min); blocked/min/max/daily-limit rejections are persisted as `REJECTED` payments.
- Biller timeout **10s** ⇒ `UNKNOWN`; re-query ×3 at **1/5/15 min**. Notification send: 1 attempt + **3 retries** ⇒ `UNDELIVERED`.
- All money is exact decimal (`decimal.js`) — never floats.

## Architecture

Modular monolith (Node.js 22 + Express, plain JavaScript, no ORM — plain SQL migrations with the `pg` driver):

| Module (`src/modules/`) | Responsibility |
|---|---|
| `accounts` | Auth (scrypt + HMAC tokens), users, wallets, ledger-derived balances, audit log |
| `catalog` | Billers, services, input fields (admin CRUD) |
| `payments` | Inquiry + pay orchestration (idempotency, hold/capture/release, UNKNOWN retries, TopUpNet callbacks, event publishing) |
| `integrations` | One adapter per biller behind a factory (`getAdapter(code)`); ElectroCo v2 changes were absorbed here + mock/config only |
| `fees` | Fee rules, promotions, payment-limit policies, fee quotes, commissions |
| `fraud` | Blocked/min/max/daily/velocity checks from the active limit policy |
| `notifications` | Event/message templates, system-status, admin notification reads (sending lives in the worker) |
| `reconciliation` | Settlement ingestion, pure comparator, discrepancy persistence (e.g. `PAID_AT_BILLER_MARKED_FAILED` — flagged, never auto-fixed) |

Outside the app process: `services/notifications-worker` and `services/reconciliation-worker` consume RabbitMQ events after the DB transaction commits, so a broker or worker outage can delay a notification/report but never lose or roll back a payment. Pure domain rules live in `src/domain/` (`money`, `paymentState`, `fees`, `fraud`).

Design patterns used: Adapter + Factory (billers), Repository (SQL per module), Facade (module `index.js` + split payment services), Command (UNKNOWN retry worker / publisher), and event-driven notifications (ADR-003).

## Configuration

Copy `.env.example` to `.env`. Required secrets (compose/tests fail fast without them): `DB_PASSWORD`, `RABBITMQ_PASSWORD`, `AUTH_SECRET`, `TOPUPNET_SECRET`. Everything else has safe defaults (ports, biller base URLs/timeouts, mock modes, worker tuning, `AGENT_COMMISSION_RATE=40`, `SYSTEM_STATUS_TIMEOUT_MS`).

## Running locally without Docker

You still need PostgreSQL + RabbitMQ + the three mock billers reachable:

```powershell
docker compose up -d db rabbitmq electroco-mock aquaco-mock topupnet-mock  # infra only
copy .env.example .env        # set DB_HOST=localhost and the secrets
npm ci
npm run db:migrate            # apply SQL migrations (also runs automatically on app startup)
npm run db:seed               # optional: create demo accounts (startup seeds them too, unless SEED_DEMO=false)
npm start                     # http://localhost:3000
```

## Tests and the 8 hard cases

```powershell
npm run lint
npm test                      # node:test, serial; needs the Docker DB (and RabbitMQ) up:
docker compose up -d db rabbitmq
```

All eight brief §2.7 hard cases have automated proof:

| # | Hard case | Proven by |
|---|---|---|
| 1 | Same payment sent twice → one charge, second returns first result | `tests/integration/payments.test.js` (idempotent replay), `tests/integration/electroco-mock.test.js` (adapter executes once) |
| 2 | ElectroCo slow (12s) → `UNKNOWN`, held, “being processed” | `tests/integration/electroco-mock.test.js` (delay mode: timeout → PROCESSING → SUCCEEDED) |
| 3 | AquaCo refusal → `FAILED`, hold released, SMS with clear reason | `tests/integration/aquaco-adapter.test.js`, `tests/integration/aquaco-mock.test.js` |
| 4 | Two concurrent payments, balance covers one → one succeeds, other rejected | `tests/hard-cases/04-concurrent-wallet-holds.test.js` |
| 5 | SMS provider down → payment completes, notification retried → undelivered | `tests/integration/notifications-worker.test.js` (4 failed attempts → `UNDELIVERED`, `retry_count=3`) |
| 6 | TopUpNet callback duplicated → completes once, duplicate ignored + logged | `tests/integration/topupnet-mock.test.js` (duplicate-callback mode), `tests/integration/topupnet-adapter.test.js` |
| 7 | Settlement lists a payment we marked `FAILED` → flagged, not auto-fixed | `tests/hard-cases/07-settlement-paid-at-biller-marked-failed.test.js`, reconciliation suites |
| 8 | New biller added → only integration + config touched | `tests/unit/electroco-factory.test.js` (factory contract, unknown-code rejection) |

## Project structure

```text
PayLink/
├── src/
│   ├── server.js            # startup: migrate → seed demo (unless SEED_DEMO=false) → listen
│   ├── app.js               # Express app factory + router mounts + error shape
│   ├── config.js            # central env configuration (fail-fast validation)
│   ├── domain/              # money, paymentState, fees, fraud (pure, unit-tested)
│   ├── db/                  # pg pool + migration runner
│   └── modules/             # accounts, catalog, payments, integrations,
│                            # fees, fraud, notifications, reconciliation
├── services/
│   ├── notifications-worker/   # RabbitMQ consumer: SMS/PUSH send + retries
│   └── reconciliation-worker/  # RabbitMQ consumer: settlement → report
├── mocks/                   # electroco (REST v2), aquaco (SOAP/XML), topupnet (async callback)
├── db/migrations/           # 001_init … 007_reconciliation_submission_id (+ 002_seed catalog/fees)
├── scripts/                 # migrate, seed demo accounts, publish settlement example
├── public/                  # vanilla HTML/CSS/JS UI (index, login, register, wallet, pay, history, admin)
├── tests/                   # unit/ · integration/ · hard-cases/ · support/testDb.js
├── docs/                    # openapi.yaml, architecture/, adr/, design/, requirments/ (Phase 1), prompt-log.md
├── compose.yaml             # app + db + rabbitmq + 3 biller mocks + 2 workers
├── Dockerfile
└── .github/workflows/ci.yml # lint → test (Postgres + RabbitMQ services) → build app image
```

## Troubleshooting

- **Login fails / account “not found”** — use a demo account from the table above, or register a new one. Accounts live in the `postgres_data` volume; `docker compose down -v` wipes them (then the app re-seeds the demo accounts on next start, or run `npm run db:seed`).
- **Compose refuses to start** — a required secret is missing in `.env` (`DB_PASSWORD`, `RABBITMQ_PASSWORD`, `AUTH_SECRET`, `TOPUPNET_SECRET`).
- **Port already in use** — change the host port in `.env` where supported (e.g. `AQUACO_MOCK_HOST_PORT`) or free the port (3000/5432/5672/15672/9101/3102/4010).
- **Browser shows the old UI after edits** — rebuild with `docker compose up --build -d app` and hard-refresh (Ctrl+Shift+R).
- **Tests fail to connect** — start the infra first (`docker compose up -d db rabbitmq`); tests use the `paylink_test` database, run serially, and must not be parallelized.

## Documentation

- Final report: [docs/final-report.md](docs/final-report.md) · [docs/final-report.pdf](docs/final-report.pdf)
- API contract: [docs/openapi.yaml](docs/openapi.yaml) / http://localhost:3000/api-docs
- Architecture & module contracts: [docs/architecture/contracts.md](docs/architecture/contracts.md)
- Decision records: [docs/adr/](docs/adr/)
- Design patterns (with before/after + AI critique): [docs/patterns.md](docs/patterns.md)
- Quality analysis: [docs/quality-analysis.md](docs/quality-analysis.md)
- Deployment comparison: [docs/deployment-comparison.md](docs/deployment-comparison.md)
- TDD evidence: [docs/tdd-evidence.md](docs/tdd-evidence.md) · ElectroCo v2 change evidence: [docs/electroco-v2-diff.md](docs/electroco-v2-diff.md)
- Design diagrams (Mermaid): [docs/design/](docs/design/)
- Phase 1 requirements pack (historical): [docs/requirments/](docs/requirments/)
- AI prompt log: [docs/prompt-log.md](docs/prompt-log.md)
- Module READMEs under `src/modules/*/README.md`, mock READMEs under `mocks/*/README.md`

## Tech stack

Node.js 22 · Express 5 (plain JavaScript, CommonJS) · PostgreSQL 16 (`pg`, plain SQL migrations, no ORM) · RabbitMQ (`amqplib`) · `decimal.js` for money · vanilla HTML/CSS/JS frontend · Docker Compose · GitHub Actions · `node:test` + `supertest` + ESLint.
