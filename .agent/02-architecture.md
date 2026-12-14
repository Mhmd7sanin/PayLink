# 02 — Architecture

Evolution path (ADR-001/003): **modular monolith** (`src/modules/*` over a
pure domain core) → Notifications/Reconciliation evolve to event-driven
workers via RabbitMQ. One deployable Express app first; module interfaces
are already service-shaped so extraction stays possible.

## Layers (inside-out)

```text
public/ (frontend, vanilla JS)  ──fetch JSON + Bearer token──►  src/app.js
  routes.js (HTTP parsing, role guards)        src/modules/*/routes.js
  service.js (use-cases, transactions)         src/modules/*/…/*.service.js
  repository.js (SQL only)                     src/modules/*/…/*.repository.js
  domain/ (pure rules, no I/O)                 src/domain/{money,paymentState,fees,fraud}.js
  db/ (pool + migration runner)                src/db/{pool,migrate}.js
External: integrations/<biller> adapters → mocks/<biller> servers
Async: domain events → RabbitMQ → services/notifications-worker
```

## Dependency rules (enforced by review)

1. `src/domain/` imports **nothing** from `db/`, `modules/`, or HTTP.
2. Routes call only their own module’s services.
3. Cross-module access only via the other module’s public exports
   (`src/modules/<m>/index.js`) — never its repository/SQL internals.
4. Biller protocol details (REST/XML, field names, piasters, signing)
   exist **only** in `modules/integrations/<biller>/` + `mocks/<biller>/`.
5. Money-moving sequences (fraud decision, hold, state change, ledger,
   audit) run in **one DB transaction** coordinated by Payments, using
   wallet functions that accept a pg `client` (ADR-002).
6. Events publish **after** DB commit (ADR-003). Notification failure
   can never roll back a payment.

## Patterns — where each lives (for the pattern catalogue)

| Pattern | Location | Status |
|---|---|---|
| State | `src/domain/paymentState.js` (transition table) | ✅ Implemented+tested |
| Strategy | `src/domain/fees.js` (FIXED/PERCENTAGE/promo) | ✅ Implemented+tested |
| Chain of Responsibility | `src/domain/fraud.js` (`fraudChecks` array) | ✅ Implemented+tested |
| Adapter + Factory | `src/modules/integrations/` (`getAdapter`) | ⬜ Wave 1 (Judy/Roaa/Sama split) |
| Observer (events) | RabbitMQ events → notifications worker | ⬜ Wave 3 (Judy) |
| Command | Unknown-payment retry jobs (payments) | ⬜ Wave 2 (Lead) |

Each pattern needs a note: problem → code before → AI prompt/answer →
critique → final code + folder mapping table (Phase 2 deliverable).

## Data ownership (one writer per table, ADR-002)

`app_user/account/customer/wallet/ledger_entry/wallet_top_up` → accounts ·
`biller/service/service_input_field` → catalog ·
`payment/payment_event/bill_inquiry(+input)/commission` → payments ·
`fee_rule/promotion/payment_limit_policy` → fees ·
`notification(+attempt)` → notifications worker ·
`settlement_*` + `reconciliation_*` → reconciliation ·
`audit_log` → action owner via accounts’ `writeAudit`.
Full signature-level contract: `docs/architecture/contracts.md`.

## Key invariants an agent must never break

- Balance = ledger sum (TOP_UP/COMMISSION_CREDIT/RELEASE +, HOLD/CAPTURE −);
  `wallet` row has **no balance columns**.
- Idempotency: `UNIQUE(customer_account_id, idempotency_key)`; replay returns
  the original payment. Callback dedup: unique `external_event_id`.
- Concurrency: wallet row locked `FOR UPDATE` inside the hold transaction.
- `UNKNOWN` is never auto-refunded; only confirmed-failed releases the hold.
- ElectroCo v1→v2 change touches only `integrations/electroco/` (+mock/config).
- No NetCo, no FR-27 refund-of-completed, no internet tiered fee.
