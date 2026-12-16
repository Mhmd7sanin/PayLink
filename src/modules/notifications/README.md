# Notifications module (core side)

**Responsibility:** this folder is the *publishing* side only — event contracts and message templates. Actual sending lives in `services/notifications-worker/` (ADR-003), so an SMS outage can never fail a payment.

**Owns tables:** none directly; the worker writes `notification` + `notification_attempt`.

**Public interface:** `publishPaymentCompleted(payment)`, `publishPaymentFailed(payment)`, `publishPaymentUnknown(payment)` (contracts §2–3) — called by payments **after** the DB transaction commits.

**Key rules:** events carry EGP string amounts and the payment reference; consumers are idempotent per payment+event; templates produce the customer SMS/push/email texts for completion, failure-with-reason, and “being processed” (Unknown).

**Admin API (read-only):** `GET /admin/notifications` (with attempts, for the console trace view) and `GET /admin/system/status` (aggregated DB/RabbitMQ health, no secrets/raw logs).

## System Status API

`GET /admin/system/status` (in `routes.js`, backed by `system-status.service.js`) returns the aggregated health of the two infrastructure dependencies for the Admin Console:

- **Allowed roles:** `ADMIN` and `SUPPORT_EMPLOYEE` only. Missing/invalid/expired bearer token → `401`; any other role → `403`. Authentication runs before any dependency check.
- **Database:** `database.status` (`UP`/`DOWN`) from a timed `SELECT 1` on the shared pool, with `latencyMs` (integer when `UP`, `null` when `DOWN`).
- **RabbitMQ:** `rabbitmq.status` plus per-queue `{ name, messagesReady, consumers }` metrics from a passive `checkQueue` (read-only; consumers = 0 is informational, not a failure). A missing queue reports `DOWN` with `queues: []`.
- **Overall:** `status` is `OK` only when both dependencies are `UP`, otherwise `DEGRADED`. Dependency failures still return **HTTP 200** with the `DEGRADED` body (healthy side preserved); only auth failures use 401/403. No credentials, connection strings, or raw errors are exposed.

**Tests:** publisher unit tests (payload shape); worker tests cover retry-3-then-undelivered (hard case #5).
