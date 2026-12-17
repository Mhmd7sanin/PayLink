# 09 — Work division (cross-shared, fair effort)

Design goal: everyone builds a biller, a service slice, tests, and a piece
of someone else’s original area — so each person can explain the whole
system and handle a live cross-module change in the discussion.

## Clean table (screenshot-ready)

| Person | Backend | Biller + mock | Frontend / infra |
|---|---|---|---|
| Lead | Payments core | ElectroCo v2 verification | Admin config UI · CI/deploy · report |
| Judy | Fees service · Notifications worker/publisher | TopUpNet adapter + mock | — |
| Sama | Catalog · Fraud service | AquaCo adapter + mock | — |
| Roaa | Reconciliation · System-status endpoint | ElectroCo adapter + mock + v2 | — |

Patterns: Lead — State/Command · Judy — Adapter/Observer/Strategy · Sama — Adapter/Chain · Roaa — Adapter.
Hard cases: Lead #1 #4 · Judy #6 #5 · Sama #3 · Roaa #2 #7 · #8 shared (each adapter PR proves it).

## Review buddies (author never merges own PR)

| Author | Reviewer |
|---|---|
| Lead (Payments) | Judy |
| Judy (TopUpNet/Notifications/Fees) | Lead + Roaa (events) |
| Sama (Catalog/AquaCo/Fraud) | Judy |
| Roaa (ElectroCo/Reconciliation) | Lead + Sama |

## Order & dependencies

```text
Wave A (parallel, stubs allowed — contracts frozen)
  Sama: Catalog CRUD ──► blocks real Payments inquiry
  Judy: Fees service (DB loader) ──► blocks real fee quotes
  Sama: Fraud service (caller-supplied context mapper to domain/fraud; Payments loads metrics) ──► blocks real Payments fraud step
  Roaa: ElectroCo v1 adapter+mock ─┐
  Sama: AquaCo adapter+mock ───────┼─► blocks real Payments biller calls
  Judy: TopUpNet adapter+mock ─────┘
  Judy: Notifications worker on fake events (publisher contract frozen)
  Roaa: Reconciliation comparator (pure) — needs only payment-shaped fixtures
        │
Wave B  Lead: Payments orchestration wired to real Wave-A services/adapters
        publishes PaymentCompleted/Failed/Unknown → Judy worker consumes
        │
Wave C  Roaa: ElectroCo v2 cut-over (integration files only, git-diff proof)
        Lead: admin-config UI sections (fees/limits/billers) on real APIs
        All: hard-case tests #1 #2 #3 #5 #6 #7 #8, CI upgrade, report/video
Freeze: 16 Dec evening · tag `final` 17 Dec (deadline 18 Dec)
```

## Discussion prep (each person, before freeze)

- 15-min teach-back of your modules to the team (problem → design → tests)
- 20-min live drill *outside* your area: Judy adds a dummy biller · Sama
  changes a fee rule end-to-end · Roaa traces a reconciliation difference ·
  Lead handles a new payment-state edge — because the TA may assign anyone
  a live change anywhere.
- Know: your PRs’ commits, why patterns were chosen (ADRs), Wallet/limits
  rules, and how to run/debug everything in README/runbook.
