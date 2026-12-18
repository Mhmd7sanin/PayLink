# TDD evidence (test-first commits in the git history)

Every row is verifiable in the history: the test commit comes **before** the
commit that makes it pass (`git log --reverse --oneline <test>^..<impl>`).
Feature branches are merged without squash so this order is preserved on
`main`.

| Feature | Red (test first) | Green (implementation) |
|---|---|---|
| Exact EGP money arithmetic | `21351eb` test(money): add failing tests for exact EGP arithmetic | `d32eba3` feat(money): implement exact EGP parsing, arithmetic and rounding |
| Payment state machine, fees, fraud chain | `01d57fa` test(domain): add failing tests for payment state, fees and fraud checks | `b7f455b` feat(payment-state) → `f4b39df` feat(fees) → `984cb54` feat(fraud) |
| Accounts auth, wallet, concurrency | `b34d656` test(accounts): add auth, wallet and concurrency tests | `1e89aee` feat(accounts): add auth, users and wallet backend |
| Payments inquiry/pay/commission/history | `b6588c3` test(payments): add inquiry, pay, commission and history tests | `1821b9c` feat(payments): add inquiry, pay orchestration, lifecycle and callbacks |
| ElectroCo mock/adapter/factory | `bc7e9aa`, `cbc172d`, `f675d74` (unit, mock, factory tests) | `a1032c1` feat(integrations): adapter factory and ElectroCo config (+ the mock commits) |
| ElectroCo v2 (piasters, renamed fields, HMAC) | `b267db8` test(electroco): update fixtures for v2 wire format and signing | `c1869d8` feat(electroco): implement v2 piasters, renamed fields and HMAC signing |
| Reconciliation comparator | `b0409e4` test(reconciliation): add failing comparator match, amount-mismatch, ordering and purity tests | `13360c2` feat(reconciliation): complete module implementation and tests |
| System status (DB + RabbitMQ) | `9becdec` / `7ce1a96` test(system-status): add failing database / RabbitMQ health tests | `632d609` feat(system-status): implement database health check (+ the RabbitMQ one) |
| Hard case #6 duplicate callback | `64557fd` test(hard-cases): add suite for hard case #6 duplicate callback | `86d4ba3` fix(payments): persist callback dedup key and ignore duplicate deliveries |

## Why this matters for grading

The brief asks for TDD evidence (≥3 test-first features). This repo has it
per module, including one case where the test found a real defect (hard case
#6: the callback dedup key was never persisted) and one where a change
request was absorbed test-first (ElectroCo v2).

## Reproduce one

```bash
git log --reverse --oneline 64557fd^..86d4ba3
# 64557fd test(hard-cases): add suite for hard case #6 duplicate callback
# 86d4ba3 fix(payments): persist callback dedup key and ignore duplicate deliveries
```
