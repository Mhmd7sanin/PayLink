# ADR-002: Shared PostgreSQL, module-owned tables, ledger-derived balances

- **Status:** Accepted (2026-12-10)

## Context

PayLink holds customer money. The correctness-critical properties are:
zero double charges (idempotency), never-negative wallets under
concurrency, and a complete audit trail. Balances are defined by the
brief as sums of ledger entries — never overwritten columns.

## Options considered

| Option | Pros | Cons |
|---|---|---|
| **One PostgreSQL database, module-owned tables** | Real cross-module transactions; simple local/CI setup; constraints enforce invariants | Modules share a DB — ownership must be documented and respected |
| Database per module | True service isolation | Cross-module transactions (hold + payment state) become distributed-transaction problems; far too heavy here |
| Stored balance columns updated in place | Easy reads | Violates the ledger rule; drift between balance and history is guaranteed eventually |

## Decision

- One PostgreSQL database (`db/migrations/`, 24 tables from the Phase 1 ERD).
- Each table has exactly one **writing module** (ownership table in
  `docs/architecture/contracts.md`); other modules read through the
  owner’s service functions.
- **Balances are computed from `ledger_entry`** (TOP_UP/COMMISSION_CREDIT
  credit available; HOLD moves available→held; CAPTURE consumes held;
  RELEASE returns held→available). The `wallet` table holds identity only.
- Money columns are `NUMERIC(19,2)`; JavaScript uses `decimal.js`
  (`src/domain/money.js`). Floats are forbidden anywhere in money paths.
- Concurrency/idempotency are enforced by the database, not by hope:
  `UNIQUE(payment_reference)`, `UNIQUE(customer_account_id, idempotency_key)`,
  `UNIQUE(external_event_id)` on payment events, partial-unique
  settlement matching, and `SELECT … FOR UPDATE` wallet row locks
  inside the hold transaction.
- Every payment state change writes a `payment_event`; every money
  movement and admin action writes an `audit_log` row in the **same
  transaction**.

## Consequences

- Hard cases #1 (duplicate request) and #4 (concurrent payments) become
  database-guaranteed rather than code-hopeful — and demonstrable in tests.
- Reads of balance require a `SUM` over ledger entries; at coursework scale this is fine and can be indexed/materialised later without changing semantics.
- The shared DB is the main coupling risk; mitigated by the ownership table and service-only cross-module access (ADR-001).
