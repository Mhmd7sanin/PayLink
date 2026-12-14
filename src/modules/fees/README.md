# Fees and Commissions module

**Responsibility:** loads the active `fee_rule`/`promotion`/`payment_limit_policy` rows and delegates the math to the pure `src/domain/fees.js` (Strategy pattern inside the domain: FIXED / PERCENTAGE / promotion-zero).

**Owns tables:** `fee_rule`, `promotion` (writes, ADMIN only + audit); `payment_limit_policy` (admin writes; fraud/payments read the active row).

**Public interface:** `getFeeQuote`, `listFeeRules`, `updateFeeRule`, `createPromotion` (contracts §2). Seed defaults: electricity/water fixed 2.50; mobile 1.5% min 1; limits 5 / 10,000 / 5,000 / 30,000.

**Key rules:** no fee or limit value is hardcoded in services — change the row, next calculation uses it (FR-24); commission (40% of fee) is *calculated* here but *credited* by payments/accounts on completion.

**API:** `/admin/fee-rules*`, `/admin/payment-limits`, `/admin/promotions`.

**Tests:** integration for admin endpoints + quote paths; domain fee rules already unit-tested in `tests/unit/fees.test.js`.
