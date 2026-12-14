# Fraud Checks module

**Responsibility:** builds the fraud context from the database (account status/blocked-until, verification level, today’s paid bill-amount total, payments in the velocity window, active limit policy) and delegates the decision to the pure `src/domain/fraud.js` **Chain of Responsibility**.

**Owns tables:** none — read-only over accounts/payments/policy data. Persisting a velocity block (`blocked_until` + audit) is done by the payments transaction when the domain result says `VELOCITY_LIMIT_EXCEEDED`.

**Public interface:** `evaluateFraud({ account, billAmountEGP, limitPolicy, now })` (contracts §2).

**Key rules:** order is blocked → min/max single payment → daily limit (bill amount only, fee excluded) → velocity (>5 in 60s → 10-min block); first failure wins with a clear customer-facing reason; all thresholds come from the active `payment_limit_policy` row.

**Tests:** domain chain already unit-tested (`tests/unit/fraud.test.js`); integration tests for context loading (daily totals, velocity counting).
