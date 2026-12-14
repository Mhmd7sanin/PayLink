# PayLink — Agent Onboarding Pack

Start here. This folder is the fastest complete briefing for any AI agent
or new teammate joining the project. It summarizes — and points to — the
canonical sources already in the repo. If anything here disagrees with a
canonical source, the canonical source wins and this pack should be fixed.

## Read in this order

1. `01-project-brief.md` — what we are building, grading, hard rules
2. `02-architecture.md` — layers, modules, dependency & transaction rules
3. `03-frontend.md` — pages, roles, design system, theme, header behaviour
4. `04-backend-accounts.md` — the implemented Accounts/Wallet slice, file by file
5. `05-domain-and-database.md` — pure domain modules + schema + migrations
6. `06-testing.md` — how to run/extend tests, harness quirks, hard-case map
7. `07-workflow-git.md` — branches, PRs, reviews, commits, prompt log
8. `08-runbook.md` — Docker/.env setup, DB & RabbitMQ inspection, troubleshooting
9. `09-work-division.md` — who owns what, order of work, review buddies
10. `10-status-and-next.md` — committed vs local state, remaining work, next steps

Skills (short task checklists with pointers): `skills/*/SKILL.md`.

## Canonical sources (do not duplicate — link to them)

- Brief: the course PDF (requirements summary in `01-project-brief.md`)
- Contract freeze: `docs/architecture/contracts.md`
- API contract: `docs/openapi.yaml` (served at `/api-docs`)
- Frontend plan: `docs/architecture/frontend.md`
- Decisions: `docs/adr/000`–`003`
- Phase 1 pack (historical, **do not edit**): `docs/requirments/`, `docs/design/`
- Diagrams: `docs/design/*.mmd` (UseCase, DomainClass, sequences, StateMachine, ERD)

## Golden rules (non-negotiable)

1. **Layered modular monolith.** Routes → module services → repositories/domain.
   `src/domain/` imports nothing from db/http/modules. Cross-module calls go
   through the owning module’s public `index.js` exports only.
2. **Money:** exact decimals only (`decimal.js` + `NUMERIC(19,2)`), never floats.
   Balances are ledger sums; never overwrite a balance. Every money movement
   writes ledger + audit in the same transaction.
3. **Payment lifecycle** is exactly `src/domain/paymentState.js`. `UNKNOWN`
   is never auto-refunded. Funds are held before any biller call.
4. **Locked Phase 1 decisions:** limits checked on bill amount only (fee
   excluded) · percentage fees round half-up · TopUpNet `accepted` ≠ success ·
   registration open to all roles · **NetCo and FR-27 are out of scope**.
5. **Roles:** only CUSTOMER/AGENT have wallets. Support/Admin have none.
   UI hiding is never the security boundary — backend routes enforce roles.
6. **Local-first workflow (team lead’s instruction):** build locally, verify
   with tests/Docker, and commit/push only when the lead says so. No direct
   pushes to `main` once protection is on — branch → PR → 1 teammate approval
   → green CI → merge.
7. **Prompt log:** team members write their own entries in
   `docs/prompt-log.md` under real names. Assistants do not invent entries.
   Name the AI tool in a commit message when AI wrote >50% of a change.
8. **Flag rule conflicts before implementing.** If a request conflicts with
   the brief, contracts, or these rules, surface it first — don’t build blindly.
9. **NetCo is out.** Only ElectroCo, AquaCo, TopUpNet (FR-15 minimum = 3).

## Current snapshot (see `10-status-and-next.md` for detail)

- Pushed: Phase 1 (`phase-1` tag) → domain core → DB/migrations → step-8
  architecture/docs → frontend (multi-page, role-based, themed)
- Local, uncommitted: Accounts/Wallet backend + its tests + `.agent/` pack
- Tests: 53 passing (`npm test`), lint clean
- Deadline: Phase 2 final **18 Dec 2026**, discussion from 19 Dec
