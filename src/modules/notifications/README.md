# Notifications module (core side)

**Responsibility:** this folder is the *publishing* side only — event contracts and message templates. Actual sending lives in `services/notifications-worker/` (ADR-003), so an SMS outage can never fail a payment.

**Owns tables:** none directly; the worker writes `notification` + `notification_attempt`.

**Public interface:** `publishPaymentCompleted(payment)`, `publishPaymentFailed(payment)`, `publishPaymentUnknown(payment)` (contracts §2–3) — called by payments **after** the DB transaction commits.

**Key rules:** events carry EGP string amounts and the payment reference; consumers are idempotent per payment+event; templates produce the customer SMS/push/email texts for completion, failure-with-reason, and “being processed” (Unknown).

**Admin API (read-only):** `GET /admin/notifications` (with attempts, for the console trace view) and `GET /admin/system/status` (aggregated DB/RabbitMQ health, no secrets/raw logs).

**Tests:** publisher unit tests (payload shape); worker tests cover retry-3-then-undelivered (hard case #5).
