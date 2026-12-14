---
name: backend-accounts
description: Work on the PayLink Accounts/Wallet backend — auth, users, wallets, ledger, top-ups, holds. Use for src/modules/accounts changes.
---

# Skill: Accounts/Wallet backend

Read first: `.agent/04-backend-accounts.md`, `.agent/02-architecture.md`.

## Rules

- Layered only: `routes.js` → `auth|users|wallets/*.service.js` → `*.repository.js` → SQL.
  One responsibility per file; every function gets a one-line comment above it.
- Passwords: scrypt only (`auth/password.js`). Tokens: HMAC (`auth/token.js`).
  Never log/store plain passwords or tokens.
- Wallets exist only for CUSTOMER/AGENT. Support/Admin wallet routes → 403.
- Balances always from ledger sums. Money via `domain/money.js` only;
  invalid amounts become 400 `INVALID_AMOUNT`, never 500.
- Hold/capture/release require a transaction client and lock the wallet row.
  Insert the `payment` row before ledger entries that reference it (FK).
- Every money/admin action writes `audit_log` in the same transaction.

## Verify

```powershell
npm run lint
npm test        # accounts unit + integration + hard case #04 must pass
```

Integration tests need Docker DB up and load `.env` before importing src
modules (see `.agent/06-testing.md` harness notes). Do not commit/push
without the lead’s go-ahead.
