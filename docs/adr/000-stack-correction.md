# ADR-000: Technology stack correction before Phase 2 implementation

- **Status:** Accepted (2026-12-10)
- **Deciders:** Team lead, with AI assistance reviewed by the team

## Context

Phase 1 declared Node.js with Microsoft SQL Server and shipped only a
skeleton: a raw `node:http` server, an empty test, and Docker/CI files.
No database code, migrations, or SQL existed yet when Phase 2 started,
so the database and framework choices could still be corrected at
near-zero cost. The brief fixes the language/framework choice made in
Phase 1, so Node.js itself is kept; only the unbuilt parts change.

## Options considered

### Database

| Option | Pros | Cons |
|---|---|---|
| Microsoft SQL Server 2022 (Phase 1) | Already in `compose.yaml`; relational | ~2 GB image, slow cold start, strict password policy, awkward healthcheck, painful `sqlcmd` in CI |
| **PostgreSQL 16** | Small Alpine image, starts in seconds, `pg_isready` healthcheck, plain-SQL migrations, excellent `NUMERIC` money and row-lock support | Team must learn psql (minor) |
| SQLite | Zero setup | File-based: weak concurrency story for the wallet row-lock hard case; a file in a volume looks like a shortcut to graders |
| MongoDB | Flexible documents | Wrong shape: ledger/payments are relational with strict constraints |

### Backend framework / data access

| Option | Pros | Cons |
|---|---|---|
| Raw `node:http` (Phase 1 skeleton) | No dependency | Hand-rolled routing/body parsing for 20+ endpoints is error-prone |
| **Express + plain JavaScript** | Transparent route→service→SQL flow; every line explainable in the discussion; no DI/decorator magic | Less structure than NestJS; team must keep discipline (module folders + contracts compensate) |
| NestJS + TypeScript | Listed in the brief; strong structure | Decorators, DI containers and TS deepen the learning curve exactly when a live-change discussion is coming |
| Prisma/Kysely ORM | Fast CRUD | Hides SQL and transaction/locking details the TA will ask about |

## Decision

- **Keep Node.js**, replace raw HTTP with **Express** (plain JavaScript, CommonJS).
- **Replace SQL Server with PostgreSQL 16** (Alpine) in Docker.
- Access data with the **`pg`** driver and plain numbered SQL migrations in `db/migrations/` — no ORM.
- Money: `NUMERIC(19,2)` in PostgreSQL, `decimal.js` in JavaScript (see ADR-002).
- Frontend: simple HTML/CSS/JavaScript pages served by Express. **No React** in Phase 2: the brief states a simple page is enough and marks are for the backend; a React build would consume days and add a second deployment unit for zero extra credit. Revisit only if the backend is finished early.

## Consequences

- Phase 1's logical ERD is unchanged; only SQL dialect details were mapped (UUID defaults, `TIMESTAMPTZ`, `SELECT … FOR UPDATE`).
- The correction is recorded here and in the final report instead of being silent drift from the Phase 1 declaration.
- The live-change discussion is easier: adding a biller/fee/channel is “add one explicit file + register it”, with no framework magic to explain.
