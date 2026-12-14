# Accounts and Wallet module

**Responsibility:** users/accounts/roles, verification levels, wallets, ledger-derived balances, top-ups, holds/capture/release, refunds of holds, audit helper.

**Owns tables:** `app_user`, `account`, `customer`, `wallet`, `ledger_entry`, `wallet_top_up`.

**Public interface:** see `docs/architecture/contracts.md` §2 (accounts block). Transactional wallet functions accept a pg `client` and join the caller’s transaction.

**Key rules:** balances are ledger sums, never stored columns; `holdFunds` row-locks the wallet and must never let available go negative; every money movement writes ledger + audit in the same transaction.

**API:** `/auth/*`, `/accounts/*`, `/wallets/*`, plus Admin Console `GET /admin/wallets/{accountId}/transactions` (see `docs/openapi.yaml`).

**Internal structure (one file per responsibility):**
`auth/password.js` (scrypt hashing) · `auth/token.js` (HMAC tokens) ·
`auth/auth.service.js` (register/login) · `users/users.repository.js` +
`users/users.service.js` (accounts, verification, block/unblock) ·
`wallets/wallets.repository.js` + `wallets/wallets.service.js` (balances,
top-ups, hold/capture/release) · `dto.js` · `errors.js` · `transaction.js` ·
`audit.js` · `routes.js` · `index.js` (public exports used by other modules).

**Tests:** unit (balance derivation), integration (register/verify/top-up/block flows), hard cases #4 (with payments).
