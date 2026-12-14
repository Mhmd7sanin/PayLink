# 10 — Status & next steps (snapshot 2026-12-14)

## Committed on GitHub (`main`)

| Commit | Contents |
|---|---|
| `74b4255` (tag `phase-1`) | Phase 1 docs/design/Docker-CI skeleton (historical) |
| `6d74417` | PostgreSQL pool, migrations 001–002, seed, startup migrate |
| `984cb54` + parents | Domain core: money → paymentState → fees → fraud (TDD commits) |
| `994821a` | Step 8: ADRs 000–003, contracts, OpenAPI (31 ops at push time), module skeleton |
| `274e29a` | Frontend only: multi-page site, role-based themed UI, `.github` lint config, frontend tests |

## Local, uncommitted (this stage — push only on lead’s say-so)

- **Accounts/Wallet backend** (complete, tested): `src/modules/accounts/`
  (auth/users/wallets split files), migration `004_accounts_auth.sql`
  (applied to local Docker DB), `src/config.js` auth settings,
  `.env.example` AUTH_SECRET, `src/app.js` accounts mount
- **Admin Console contract additions:** 5 read endpoints in
  `docs/openapi.yaml` + `contracts.md` (now 36 operations) — endpoints
  themselves not yet implemented
- **Tests:** accounts unit (4) + integration (10) + frontend (8) +
  hard case #04 + `tests/support/testDb.js`; `package.json` serial test script
- **This `.agent/` pack**

## Verification at snapshot

`npm run lint` clean · `npm test` **53/53** · Docker stack healthy ·
browser-verified: guest home (no nav/search), customer/agent/support
role navs+homes, login/register pages, dark+light themes.

## Remaining work (in dependency order)

1. **Repo setup:** branch protection verify/set · GitHub collaborators ·
   PR/issue templates (optional) · CI upgrade (**Postgres service + env,
   coverage report, build all images**) — CI must be fixed *before*
   Accounts tests are pushed via PR or it will fail on DB tests.
2. **Push Accounts stage via PR** (test-first commits, buddy review) — pilot PR.
3. **Wave A:** Catalog (Sama, decision D1 first) · Fees service (Judy) ·
   Fraud service (Sama) · ElectroCo v1 (Roaa) · AquaCo (Sama) · TopUpNet
   (Judy) + 3 mocks + compose services · Notifications worker skeleton (Judy,
   decision D2 unique index) · Reconciliation comparator (Roaa).
4. **Wave B:** Payments orchestration (Lead) incl. callback/retry/commission/
   event publishing; hard cases #1 #2 #3 #6.
5. **Wave C:** RabbitMQ real flow (#5), Reconciliation API+reports (#7),
   admin read endpoints, ElectroCo v2 (Roaa), admin-config UI (Lead),
   hard case #8 proof, CI deploy/health/rollback, deployment comparison.
6. **Finish:** pattern notes (5), prompt-log entries **by members**,
   final report (≤15 pp), README two-command check, 8-min demo video,
   discussion rehearsals, tag `final`. Freeze 16 Dec eve, tag 17 Dec.

## Open decisions (flag before implementing — lead decides)

- **D1:** per-service min/max columns (Catalog §3.1) vs global policy only — Sama before catalog migration.
- **D2:** notification idempotency unique index `(payment_id, channel, event_type)` — Judy before worker schema work.
- **D3 (decided/built):** auth = Node crypto scrypt + HMAC tokens, no new dependency.
- NetCo + FR-27: **out of scope** (Phase 1 decision; do not re-add without lead approval).
