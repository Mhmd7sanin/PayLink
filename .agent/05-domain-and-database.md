# 05 — Domain core & database

## src/domain/ (pure, tested — do not add I/O here)

| File | Exports | Rules |
|---|---|---|
| `money.js` | `parseEGP` (≤2dp, rejects invalid), `roundEGP` (half-up), `formatEGP` ("350.00"), `addEGP/subtractEGP/sumEGP` | decimal.js only; floats forbidden |
| `paymentState.js` | `PAYMENT_STATUSES`, `ALLOWED_TRANSITIONS`, `canTransition`, `assertTransition`, `isFinalStatus`, `getAllowedTransitions` | Exact §2.5 table; finals = COMPLETED/REJECTED/REFUNDED; UNKNOWN→REFUNDED forbidden |
| `fees.js` | `calculateFee({amountEGP, feeRule, promotion, billerId, at})`, `isPromotionActive` | FIXED (2.50) · PERCENTAGE 1.5% min 1 (round half-up, then min) · active promotion → 0. Values come from DB rows |
| `fraud.js` | `checkFraud(context)`, `fraudChecks` chain, `FRAUD_CODES` | Order: blocked → min/max → daily (bill only) → velocity; first failure wins; velocity returns `blockedUntil` |

Context shapes are documented at the top of each file. Unit tests:
`tests/unit/{money,paymentState,fees,fraud}.test.js` (29 tests).

## Database (PostgreSQL 16, Docker)

- 24 domain tables + `schema_migrations` (runner-owned). Migrations:
  `001_init.sql` (schema/constraints/indexes) · `002_seed.sql` (3 billers,
  services, fields, fees, active limit policy, inactive example promotion) ·
  `004_accounts_auth.sql` (local: `app_user.password_hash`).
  **No 003** — the NetCo migration was reverted by team decision; do not recreate.
- Runner: `src/db/migrate.js` — applies `db/migrations/*.sql` in filename
  order, each in its own transaction, skipping applied files recorded in
  `schema_migrations`. Runs automatically at server startup
  (`src/server.js`) and on demand via `npm run db:migrate`.
- Money columns: `NUMERIC(19,2)`. IDs: UUIDs (`gen_random_uuid()`).
  Money movement tables: `ledger_entry` (signed amounts), `payment_event`
  (status history; unique partial index on `external_event_id`),
  `audit_log` (who/when/why), `notification_attempt`.
- Balances: available = Σ(TOP_UP+COMMISSION_CREDIT+HOLD+RELEASE signed);
  held = −HOLD + CAPTURE − RELEASE magnitudes (see wallets.repository SQL).
- Key constraints: `payment.payment_reference` unique ·
  `UNIQUE(customer_account_id, idempotency_key)` ·
  `commission.payment_id` unique · one active `payment_limit_policy` ·
  settlement-entry→payment partial unique.

## Inspecting the DB (developer activity, not app UI)

```powershell
docker compose exec db psql -U paylink -d paylink
\dt                                   # tables
SELECT * FROM ledger_entry ORDER BY created_at DESC;
SELECT * FROM payment_event WHERE payment_id = '...';
SELECT * FROM audit_log ORDER BY occurred_at DESC;
```
GUI alternative: DBeaver/Azure Data Studio → `localhost:5432`, db/user
`paylink`, password from **your** `.env`. Passwords only apply when the
volume is first created; changing `.env` later needs `docker compose down -v`.

## Test database

Integration/hard-case tests use `paylink_test` (auto-created by
`tests/support/testDb.js`, migrated, truncated between tests — seeds kept).
Tests run **serially** (`--test-concurrency=1`) because they share that DB;
migration uses an advisory lock (`pg_advisory_lock(987654321)`).
Each DB test file must load `.env` **before** importing src modules so the
shared pool picks up credentials, then set `DB_NAME=paylink_test`.
