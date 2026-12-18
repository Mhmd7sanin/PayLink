# Accounts and Wallet module

**Responsibility:** users/accounts/roles, verification levels, wallets, ledger-derived balances, top-ups, holds/capture/release, refunds of holds, audit helper.

**Owns tables:** `app_user`, `account`, `customer`, `wallet`, `ledger_entry`, `wallet_top_up`.

**Public interface:** see `docs/architecture/contracts.md` §2 (accounts block). Transactional wallet functions accept a pg `client` and join the caller’s transaction.

**Key rules:** balances are ledger sums, never stored columns; `holdFunds` row-locks the wallet and must never let available go negative; every money movement writes ledger + audit in the same transaction; a **blocked** account is refused at login (`ACCOUNT_BLOCKED`) and on **every authenticated request** (`requireAuth` re-checks the account, so deactivating an agent/support takes effect immediately), and verification levels are BASIC (5,000 EGP/day) or VERIFIED (30,000) switched by the customer or by support/admin.

**API:** `/auth/*`, `/accounts/*` (incl. `POST /accounts/me/verification-level` for the customer's own BASIC/VERIFIED toggle), `/wallets/*`, `GET /customers/by-phone/{phone}` (agent), and Admin Console reads/writes `GET /admin/customers`, `GET /admin/customers/{id}/profile`, `POST /admin/customers/{id}/verification-level`, `POST /admin/accounts` (staff onboarding) and `GET /admin/wallets/{accountId}/transactions` (see `docs/openapi.yaml`).

**Internal structure (one file per responsibility):**
`auth/password.js` (scrypt hashing) · `auth/token.js` (HMAC tokens) ·
`auth/auth.service.js` (register/login) · `users/users.repository.js` +
`users/users.service.js` (accounts, verification, block/unblock, staff onboarding, phone lookup) ·
`wallets/wallets.repository.js` + `wallets/wallets.service.js` (balances,
top-ups, hold/capture/release) · `dto.js` · `errors.js` · `transaction.js` ·
`audit.js` · `routes.js` · `index.js` (public exports used by other modules).

**Tests:** unit (balance derivation), integration (register/verify/top-up/block flows, blocked login for every role, staff onboarding by role, verification-level switches, agent phone lookup), hard cases #4 (with payments).
