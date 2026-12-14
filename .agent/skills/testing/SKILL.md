---
name: testing
description: Run and write PayLink tests — node:test unit/integration/hard-case suites, test DB harness, coverage, CI notes.
---

# Skill: Testing

Read first: `.agent/06-testing.md`.

## Commands

```powershell
npm test                                   # full suite (serial, needs Docker DB)
node --test tests/unit/fees.test.js        # single file
node --test --test-reporter=spec <file>    # readable output
npx c8 --reporter=text npm test            # coverage
```

## Writing tests

- New logic: test file/commit first (TDD evidence), then implementation.
- DB tests: copy the harness pattern — load `.env` **before** importing src
  modules, set `DB_NAME=paylink_test`, use `tests/support/testDb.js`
  (`createTestPool` + `resetTestDb`), close pools in `after()` with guards.
- Never parallelize DB tests sharing `paylink_test` (script already serializes).
- Assert persisted rows (ledger/audit/events/attempts), not just HTTP codes,
  for money flows. Inject clocks/fake senders; never sleep real minutes.
- Hard cases live in `tests/hard-cases/NN-*.test.js` — see status map in
  `.agent/06-testing.md` before claiming coverage.

## CI note

GitHub CI is still the Phase 1 skeleton (lint/test/build app). It does **not**
yet provide Postgres/coverage — upgrading it is a required step before
Accounts tests are merged via PR (see `.agent/10-status-and-next.md`).
