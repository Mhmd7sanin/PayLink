# ADR-001: Modular monolith with explicit module contracts

- **Status:** Accepted (2026-12-10)

## Context

The brief requires a layered or hexagonal modular monolith first, then
evolution of Notifications and Reconciliation toward event-driven style.
The system has six-plus modules (Accounts/Wallet, Biller Catalog,
Payments, Biller Integration, Fees, Fraud, Notifications,
Reconciliation) built in parallel by a small student team, with a live
individual discussion on the code.

## Options considered

| Option | Pros | Cons |
|---|---|---|
| **Modular monolith** (one deployable, strict module folders) | One transaction across wallet+payment; one Docker app service; easy local debugging; modules can still be extracted later | Discipline required to avoid cross-module coupling |
| Microservices from day one | Independent deploys/scales | Network failures inside payment flow, distributed transactions for holds, huge ops surface for a 3-week coursework build |
| Layered monolith without module boundaries | Simple folders | Modules rot into a big ball of mud; parallel team work collides |

## Decision

One Express application, organised as modules under `src/modules/`,
over a pure domain core (`src/domain/`: money, paymentState, fees,
fraud — no database or HTTP imports allowed there).

Communication rules (the “contract freeze”, see
`docs/architecture/contracts.md`):

1. HTTP route → that module’s **service** functions only.
2. A module may import another module’s **service** (public interface)
   and the domain core — never another module’s repository/SQL internals.
3. Cross-module side effects that must not fail the user request
   (notifications) go through events, evolved in ADR-003.
4. Money-moving steps inside one payment (fraud decision, hold,
   state change, ledger, audit) run in **one database transaction**
   coordinated by the payments service using the wallet module’s
   transactional functions (ADR-002).

## Consequences

- **Performance:** in-process calls, single connection pool — the 100 payments/sec target is about DB/locking discipline, not network hops.
- **Availability:** one process to run; a biller outage is isolated by adapters/timeouts, not by process boundaries.
- **Modifiability:** adding a biller touches only `src/modules/integrations/` + config (hard case #8); modules remain extractable into services later because their interfaces are already explicit.
- Cost: everybody must respect the import rules — enforced by review and by the contracts document, since no framework enforces them.
