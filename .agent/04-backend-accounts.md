# 04 — Backend: Accounts & Wallet (implemented, local)

Status: **implemented + tested locally, not yet committed/pushed.**
Layered as routes → services → repositories, one file per responsibility.
Every function carries a one-line comment.

```text
src/modules/accounts/
  index.js                  Public exports (other modules import from here)
  routes.js                 HTTP + role guards (requireAuth)
  errors.js                 HttpError(status, code, message)
  transaction.js            withTransaction(work) — BEGIN/COMMIT/ROLLBACK
  dto.js                    toAccountDto / toLedgerDto / toTopUpDto
  audit.js                  writeAudit(client, {...}) — use caller's tx client
  auth/
    password.js             scrypt hash/verify (salt:hash format)
    token.js                HMAC sign/verify (exp checked, timingSafeEqual)
    auth.service.js         registerUser / login
  users/
    users.repository.js     app_user/account/customer SQL only
    users.service.js        getAccountById, verifyUser, block/unblock
  wallets/
    wallets.repository.js   wallet/ledger/top_up SQL + ledger-derived balances
    wallets.service.js      balances, transactions, top-ups, hold/capture/release
```

## Behaviour (verified by integration tests)

- **Register:** validates name/phone/password ≥8/role; scrypt hash; in ONE tx:
  user → account → customer profile (CUSTOMER only, BASIC) → wallet
  (CUSTOMER/AGENT only) → audit `ACCOUNT_REGISTERED`. Duplicate phone → 409.
  Returns `{ accessToken, tokenType, account }`.
- **Login:** phone+password; wrong credentials → generic 401 (no user-enumeration
  hint). Blocked accounts can still log in; fraud checks reject their payments.
- **Verify:** CUSTOMER BASIC→VERIFIED only; repeat → 409. Audit written.
- **Block/unblock:** SUPPORT/ADMIN only; status + audit in one tx.
- **Balances:** derived from ledger (see `05-domain-and-database.md` signs).
  Routes `GET /wallets/me/balance|transactions` are CUSTOMER/AGENT only →
  support/admin get 403 (they have no wallet row by design).
- **Top-ups:** customer self-service = simulated CARD only; agent cash =
  AGENT-only endpoint with AGENT_CASH method. Both write `wallet_top_up`
  (COMPLETED) + TOP_UP ledger entry + audit in one tx. Amounts ≤0/invalid → 400.
- **Hold/capture/release (for Payments module):** require an open tx client.
  `holdFunds` locks wallet `FOR UPDATE`, checks available ≥ total
  (else 422 INSUFFICIENT_FUNDS), writes HOLD −total with `payment_id`.
  `captureHold` writes CAPTURE −(bill+fee). `releaseHold` writes RELEASE +total.
  Payments must create the `payment` row first (ledger FK) in the same tx.
- **Admin wallet view:** `GET /admin/wallets/{accountId}/transactions`
  (SUPPORT/ADMIN) — reuses `listTransactions`.
- **Tokens:** `config.authSecret` (`AUTH_SECRET` env; dev fallback documented
  in `src/config.js` — always set it outside local dev). TTL 7 days default.

## Routes (all under `routes.js`, errors as `{error:{code,message}}`)

`POST /auth/register|login` (public) · `GET /accounts/me` · `POST /accounts/me/verify`
(CUSTOMER) · `POST /accounts/:id/block|unblock` (SUPPORT/ADMIN) ·
`GET /wallets/me/balance|transactions` (CUSTOMER/AGENT) ·
`POST /wallets/me/topups` (CUSTOMER) ·
`POST /wallets/:customerAccountId/topups` (AGENT) ·
`GET /admin/wallets/:accountId/transactions` (SUPPORT/ADMIN)

## Tests for this slice

`tests/unit/accounts.test.js` (hash/token) ·
`tests/integration/accounts.test.js` (10 API flows incl. 403-for-support-wallet) ·
`tests/hard-cases/04-concurrent-wallet-holds.test.js` (service-level race).
Full-HTTP hard case #4 lands with Payments.
