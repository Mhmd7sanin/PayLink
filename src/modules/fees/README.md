# Fees and Commissions module

**Purpose:** pricing configuration and calculation for PayLink — fee rules,
promotions and payment-limit policies loaded from PostgreSQL, fee quotes
computed by delegating to the pure `src/domain/fees.js` (Strategy pattern:
FIXED / PERCENTAGE / promotion-zero), and agent commission calculation.
No fee or limit value is hardcoded in services: change the row and the
next calculation uses it (FR-24). Electricity and water services accept
FIXED fee rules only (the brief fixes them at 2.50); mobile top-up keeps
percentage + minimum. A fee rule can be created per service
(`POST /admin/fee-rules`) - a newly added service has none until then, and
the Pay page hides it until it does.

## Directory structure and file responsibilities

```
src/modules/fees/
├── index.js                                Public surface only (see below)
├── routes.js                               HTTP layer: 6 ADMIN endpoints, route() wrapper
├── dto.js                                  Row → DTO mappers (FeeRule, Promotion, PaymentLimitPolicy)
├── commissions/
│   └── commissions.service.js              M1: pure commission calculation (no DB)
├── fee-rules/
│   ├── fee-rules.service.js                M3: list / create / update / hasEffectiveFeeRule (validation, tx, audit)
│   └── fee-rules.repository.js             SQL only: effective-rule selection, list, locked find, insert, update
├── quotes/
│   └── fee-quotes.service.js               M2: getFeeQuote orchestration (Catalog → rows → domain)
├── promotions/
│   ├── promotions.service.js               M5: createPromotion (validation, tx, audit)
│   └── promotions.repository.js            SQL only: active-promotion selection (M2), insert (M5)
└── payment-limits/
    ├── payment-limits.service.js           M4: get/update active policy (validation, versioning, tx, audit)
    └── payment-limits.repository.js        SQL only: advisory lock, active find, insert, deactivate
```

Conventions (mirroring Catalog): repositories contain SQL only and return
raw rows; services orchestrate and validate; routes contain no logic;
cross-module access goes through public `index.js` files only; errors are
Accounts' `HttpError`; writes run in `withTransaction` with `writeAudit`
in the same transaction.

## Public interface (`src/modules/fees/index.js` — the only entry point)

| Function | Signature | Returns | Consumer |
|---|---|---|---|
| `calculateCommission` | `({ serviceFeeEGP, agentAccountId?, commissionRatePercent? })` — **sync** | `{ commissionRatePercent: Decimal, commissionAmountEGP: Decimal, isEligible: boolean }` | Payments (future) |
| `getFeeQuote` | `({ serviceId, billAmountEGP, at? })` async | `{ feeRule: FeeRuleDto\|null, promotion: PromotionDto\|null, serviceFeeEGP: Decimal }` | Payments (future) |
| `listFeeRules` | `()` async | `FeeRuleDto[]` (incl. inactive) | Fees admin routes |
| `updateFeeRule` | `(actorAccountId, ruleId, patch)` async | `FeeRuleDto` | Fees admin routes |
| `createPromotion` | `(actorAccountId, { billerId, name, startDate, endDate, isActive? })` async | `PromotionDto` | Fees admin routes |
| `getActivePaymentLimitPolicy` | `()` async | `PaymentLimitPolicyDto` (incl. `limitPolicyId`) | Fraud + Payments (future) |
| `updatePaymentLimitPolicy` | `(actorAccountId, policy)` async | `PaymentLimitPolicyDto` (new version) | Fees admin routes |

Also exported: `createFeesRouter` (mounted once in `src/app.js`).
Repositories and internal services are **not** exported.

**DTO shapes** (money = formatted EGP strings; `percentage` = raw
`NUMERIC(9,4)` string like `"1.5000"`; dates = ISO strings or `null`):

- `FeeRuleDto { ruleId, serviceId, calculationType, fixedAmountEGP,
  percentage, minimumFeeEGP, effectiveFrom, effectiveTo, isActive }`
- `PromotionDto { promotionId, billerId, name, startDate, endDate, isActive }`
- `PaymentLimitPolicyDto { limitPolicyId, minSinglePaymentEGP,
  maxSinglePaymentEGP, basicDailyLimitEGP, verifiedDailyLimitEGP,
  maxPaymentsInWindow, velocityWindowSeconds, blockDurationMinutes, isActive }`

**Money representation note:** representations differ by boundary and must
not be conflated — `getFeeQuote.serviceFeeEGP` and both
`calculateCommission` results are **Decimal.js Decimals** (internal
service results), while admin DTOs return **formatted EGP strings**.
All arithmetic is Decimal.js; floats never touch money.

## Database table ownership

Fees owns (sole writer): `fee_rule`, `promotion`, `payment_limit_policy`.
Payments owns `commission` (created on payment completion); Accounts owns
wallets/ledger/balances. Fees never reads or writes other modules'
tables — biller/service data comes through Catalog's public `getService`,
audit rows through Accounts' `writeAudit` helper. Seed defaults
(`002_seed.sql`): electricity/water FIXED 2.50; mobile PERCENTAGE 1.5%
min 1.00; limits 5 / 10,000 / 5,000-BASIC / 30,000-VERIFIED, velocity
5-per-60s block 10min; one inactive seed promotion.

## Commission calculation rules (M1)

- Rate = **percentage points, not a fraction**: `AGENT_COMMISSION_RATE`
  (config string, default `"40"` = 40%, later stored as `40.0000` in
  `commission.rate`, never `0.4000`). Validated with Decimal.js at
  startup (0–100 inclusive, ≤4 decimal places, fail-fast); env-only —
  changing it requires an application restart.
- `commission = roundEGP(serviceFee × rate / 100)` — exactly one
  ROUND_HALF_UP rounding to 2dp.
- Missing/null/empty/whitespace-only `agentAccountId` → `isEligible:
  false`, zero amount. Non-string non-null agent ids throw `TypeError`.
- Invalid fee (>2dp, negative) or rate (negative, >100, >4dp, non-numeric)
  throws typed `TypeError`/`RangeError` (internal caller territory, not
  `HttpError`).
- **Fees calculates only.** Recording the commission on completion
  (Payments) and crediting the agent wallet (Accounts) are future
  integrations, not implemented here.

## Fee calculation and promotion behavior (M2 + M5)

`getFeeQuote` resolves the biller via `catalog.getService(serviceId)`
(public interface; unknown/DISABLED service or DISABLED biller →
propagated `404 SERVICE_NOT_FOUND`), then selects:

- **Fee rule:** active, service matches, `effective_from ≤ at ≤
  effective_to` (NULL bounds open-ended); latest `effective_from` wins
  (`DESC NULLS LAST`), `rule_id ASC` tie-break.
- **Promotion:** by biller, active, `start_date ≤ at ≤ end_date`
  (**inclusive boundaries**); latest `start_date` wins, `promotion_id ASC`
  tie-break.

Rows are mapped privately into the exact `domain/fees.calculateFee`
shapes and all math is the domain's (FIXED; PERCENTAGE with half-up
rounding then minimum fee). An active promotion zeroes the fee — including
when **no fee rule exists** (`feeRule: null`, zero fee; preserved domain
behavior). With neither, there is no hardcoded fallback:
`500 FEE_RULE_NOT_FOUND`. Invalid/negative amounts → `400 INVALID_AMOUNT`;
invalid `at` → `400 VALIDATION_ERROR`. `at` is injectable for
deterministic tests.

Promotions are **creation only** (`POST /admin/promotions`): no update,
delete or list endpoint exists. Validation: UUID syntax on `billerId`,
non-empty trimmed `name`, valid dates with `endDate > startDate`,
boolean `isActive` (defaults `true` only when omitted). Biller existence
is enforced by the `promotion_biller_id_fkey` foreign key only — a
nonexistent biller is `404 BILLER_NOT_FOUND`, an existing DISABLED biller
is accepted (promotion dormant until reactivation). No Catalog `getBiller`
was added.

## Payment policy versioning (M4)

Policies are **versioned, never overwritten or deleted** (payments may
reference historical ids). `PUT` runs under a transaction-level advisory
lock (key `987654322`, serializing concurrent updates even when no active
row exists): read+lock the active policy, deactivate it, insert a new
active version, audit — one transaction. Exactly one active policy
remains after every successful PUT (`isActive: false` is rejected);
PUT also recovers a missing configuration. `GET` with none active →
`500 PAYMENT_LIMIT_POLICY_NOT_FOUND`. Validation: complete object only
(no missing/unexpected fields), exact-decimal money strings ≥0 ≤2dp,
`min ≤ max`, daily limits > 0, `verified ≥ basic`, positive-integer
window/block fields (no coercion).

## Admin endpoints

All five require `requireAuth("ADMIN")` (anonymous `401`, other roles
`403`); actor = `req.auth.accountId`.

| Endpoint | Behavior |
|---|---|
| `GET /admin/fee-rules` | All rules incl. inactive, deterministic order |
| `PATCH /admin/fee-rules/{ruleId}` | Patch `fixedAmountEGP`/`percentage`/`minimumFeeEGP`/`isActive` only; type-specific validation (FIXED vs PERCENTAGE irrelevance rejected, resulting config must stay valid, `minimumFeeEGP: null` clears); `FOR UPDATE` lock; malformed UUID → 400, unknown → `404 FEE_RULE_NOT_FOUND` |
| `GET /admin/payment-limits` | Single active policy incl. `limitPolicyId`; none active → 500 |
| `PUT /admin/payment-limits` | Creates a new active version (see above) |
| `POST /admin/promotions` | `201` + Promotion DTO; see creation rules above |

## Authentication and audit

Routes use Accounts' `requireAuth("ADMIN")`. Every successful admin write
creates an audit row via Accounts' `writeAudit` with the same transaction
client, so business change and audit commit or roll back together
(audit failure — e.g. bogus actor — rolls the change back; covered by
tests): `FEE_RULE_UPDATED` (target `FeeRule`, reason carries before→after
values), `PAYMENT_LIMIT_POLICY_UPDATED` (target `PaymentLimitPolicy`,
reason + `details` JSON with previous policy id and before/after DTOs),
`PROMOTION_CREATED` (target `Promotion`, reason + details with the
promotion fields).

## Dependencies

- **Catalog (implemented):** public `getService(serviceId)` only, for
  quote biller resolution. No other Catalog table/function is touched.
- **Accounts (implemented):** public `requireAuth`, `HttpError`,
  `withTransaction`, `writeAudit` via `accounts/index.js`.
- **Domain:** `fees.js` (all fee math), `money.js` (parse/format/round).
- **Config:** `agentCommissionRate` only.
- **Future integrations (not implemented):** Payments will consume
  `getFeeQuote`/`calculateCommission`, record `commission` rows on
  completion and store `payment.fee_rule_id`/`promotion_id`/
  `limit_policy_id`; Accounts will credit agent wallets
  (`COMMISSION_CREDIT` ledger); Fraud will consume
  `getActivePaymentLimitPolicy()` and map the DTO into
  `domain/fraud`'s limit-policy shape. Fees imports neither Payments nor
  Fraud.

## Tests

```powershell
docker compose up -d db        # integration tests need PostgreSQL
node --test tests/unit/fees.test.js            # domain fees (no DB)
node --test tests/unit/fees-commission.test.js # M1 commission + config
node --test tests/integration/fees.test.js     # M2 quotes + M3/M4/M5 admin (serial)
npm run lint
```

Integration tests use `tests/support/testDb.js` (`paylink_test`; run
serially). Note: `resetTestDb`'s `TRUNCATE … CASCADE` also wipes
`payment_limit_policy` (its `updated_by_account_id` FK references the
truncated `account` table), so the fees test file re-upserts the exact
seed policy around each test; created fee rules/promotions/policy
versions are tracked by id and deleted in cleanup, and modified fee-rule
seeds are restored — the seed promotion/rule/policy rows are never
permanently altered.

## Error summary

| Code | Status | Where |
|---|---|---|
| `VALIDATION_ERROR` | 400 | malformed UUIDs, invalid dates/patches/policies/promotions, non-boolean flags |
| `INVALID_AMOUNT` | 400 | `getFeeQuote` invalid/negative amount |
| `SERVICE_NOT_FOUND` | 404 | propagated from Catalog in `getFeeQuote` |
| `FEE_RULE_NOT_FOUND` | 404 / 500 | unknown rule on update / no rule-or-promotion in quote |
| `FEE_RULE_INVALID` | 500 | stored rule with unsupported `calculationType` |
| `PAYMENT_LIMIT_POLICY_NOT_FOUND` | 500 | no active policy on GET |
| `BILLER_NOT_FOUND` | 404 | promotion for a nonexistent biller |
| `UNAUTHORIZED` / `FORBIDDEN` | 401 / 403 | admin routes for anonymous / non-ADMIN |
