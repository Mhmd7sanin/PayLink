# Fraud Checks module

**Responsibility:** maps caller-supplied inputs into the pure domain context and delegates the decision to the `src/domain/fraud.js` **Chain of Responsibility**. Synchronous, **no database access** — Payments (the `payment`-table owner and transaction coordinator) loads the metrics and passes them in; Fraud never queries accounts/payments/policy tables itself.

**Owns tables:** none. Persisting a velocity block is a future Payments-transaction step (via a future Accounts-owned, transaction-aware operation that keeps `account_status = 'ACTIVE'` and updates `blocked_until` only — never the administrative `blockAccount`). Milestone 1 only returns `blockedUntil` in the result; nothing is persisted here.

**Public interface:** `evaluateFraud({ account, billAmountEGP, limitPolicy, dailyPaidAmountEGP, paymentsLastMinute, now })` -> `{ allowed, code, reason, blockedUntil }` (contracts §2). This is the **only** export from `index.js`; `FRAUD_CODES` stays in the domain.

**Caller obligations (Payments, future milestone):**
- `account`: Accounts DTO from `getAccountById` — `blockedUntil` key always present (`null` or ISO string), `verificationLevel` `BASIC`/`VERIFIED` for customers (`null` for non-customers, which the domain rejects: pass the customer's account, including for agent-on-behalf).
- `limitPolicy`: the Fees `PaymentLimitPolicyDto` from `getActivePaymentLimitPolicy()` (`{ limitPolicyId, minSinglePaymentEGP, maxSinglePaymentEGP, basicDailyLimitEGP, verifiedDailyLimitEGP, maxPaymentsInWindow, velocityWindowSeconds, blockDurationMinutes, isActive }`). Fraud maps the four EGP-suffixed money fields to the domain shape, forwards the integers unchanged, and excludes `limitPolicyId`/`isActive`. The old domain-camelCase and snake_case shapes are not accepted.
- `dailyPaidAmountEGP`: eligible previous bill amounts today, **excluding** the current INITIATED payment (the domain adds `billAmountEGP`).
- `paymentsLastMinute`: attempts within `limitPolicy.velocityWindowSeconds`, **including** the current INITIATED attempt (sixth attempt rejected at max 5).

**Service boundary validation (strict, before the domain):** input and `account` must be objects; `accountStatus` explicitly `ACTIVE`/`BLOCKED`; `account.blockedUntil` property explicitly present (`null` or valid ISO string); both metrics explicitly provided (zero valid) with `dailyPaidAmountEGP` a non-negative EGP amount and `paymentsLastMinute` a non-negative safe integer. Missing/wrong values throw `TypeError`/`RangeError` — never a silent zero/ACTIVE default. All other value validation is delegated unchanged to the domain.

**Key rules:** order is blocked → min/max single payment → daily limit (bill amount only, fee excluded) → velocity (> max in window → block for `blockDurationMinutes`); first failure wins with a clear customer-facing reason; all thresholds come from the injected active limit policy, never hardcoded.

**Tests:** domain chain (`tests/unit/fraud.test.js`, unchanged) + service boundary/mapping (`tests/unit/fraud-service.test.js`). Payment-metric SQL, eligible statuses, and block persistence land with the Payments integration milestone.
