# 06 — Testing

Runner: Node built-in test runner (`node --test`), assertions via
`node:assert/strict`, HTTP tests via `supertest` against `createApp()`
(no listening port needed). Coverage: `c8` for domain logic (CI wiring pending).

## Run

```powershell
npm test                                             # everything (serial, DB tests included)
npm run lint                                         # ESLint (src + public, browser globals for public/)
node --test tests/unit/fees.test.js                  # one file
node --test --test-reporter=spec tests/unit/fraud.test.js   # readable tree
npx c8 --reporter=text npm test                      # coverage report
```

Requires Docker DB up for integration/hard-case files (`docker compose up -d db`).
Database tests load `.env` themselves (see `tests/support/testDb.js`) and use
`paylink_test`; they run serially (`--test-concurrency=1` in `npm test`)
and migrate under an advisory lock — do not parallelize them.

## Layout & current coverage (53 passing)

| Folder | Contents |
|---|---|
| `tests/unit/` | money (5) · paymentState (8) · fees (7) · fraud (9) · accounts auth/token (4) — pure, no DB |
| `tests/integration/accounts.test.js` | 10 flows: register/duplicate, validation, login, top-up+ledger+audit, invalid amounts, verify, agent cash, block roles, no-wallet roles, admin wallet view |
| `tests/integration/frontend.test.js` | 8 checks: home guest-only script, separate login/register, per-page scripts/ids, shared header (logo/nav/auth/theme, no search), split assets, SVG logo, health/docs, 404 shape |
| `tests/hard-cases/04-…` | Concurrent holds at wallet-service level (full HTTP version with Payments) |
| `tests/server.test.js` | Original skeleton test |

## Hard-case map (brief §2.7) — status & where each lands

| # | Case | Test home | Status |
|---|---|---|---|
| 1 | Duplicate payment/idempotency | payments integration | ⬜ Payments wave |
| 2 | 12s biller delay → UNKNOWN held | payments + ElectroCo mock mode | ⬜ Integrations wave |
| 3 | AquaCo refusal → refund + SMS reason | payments + AquaCo mock | ⬜ Integrations wave |
| 4 | Concurrent wallet payments | `04-concurrent-wallet-holds` (service) + payments HTTP later | ✅ Service level |
| 5 | SMS down → completes, retry×3 → undelivered | notifications worker tests | ⬜ Judy wave |
| 6 | Duplicate TopUpNet callback | payments callback + mock double-send | ⬜ Integrations wave |
| 7 | Settlement vs FAILED payment flagged | reconciliation tests | ⬜ Roaa wave |
| 8 | New biller touches only integration+config | adapter/factory test with dummy 4th biller | ⬜ Judy/Sama/Roaa adapters |

## Rules for new tests

- New logic = test commit first (TDD evidence in git history; ≥3 features
  required by grading — money/fees/fraud/state already have it).
- Name tests by behaviour/requirement; assert DB rows (ledger/audit/events),
  not just HTTP status, for money-affecting flows.
- Inject clocks (`now`) and fake senders/adapters — never sleep real minutes
  for retries/timeouts; mock failure modes are env/knobs on the mock servers.
- Integration tests must clean up via `resetTestDb` (truncate mutable tables,
  keep seeds) and close pools in `after()` (guarded if setup failed).
- Frontend: static-asset tests in `frontend.test.js` + manual/Docker browser
  smoke (light+dark, role nav) — no browser test framework by design.
- CI (`.github/workflows/ci.yml`) currently: checkout → Node 22 → `npm ci` →
  lint → test → build app image. **Known gap:** no Postgres service/coverage/
  other images yet — must be upgraded before Accounts tests are pushed/merged
  via PR, or CI will fail on DB tests. See `10-status-and-next.md`.
