const pool = require("../../../db/pool");

// Returns the given transaction client, or the shared pool when none is given.
function db(client) {
    return client || pool;
}

const PAYMENT_LIMIT_POLICY_COLUMNS =
    "limit_policy_id, min_single_payment, max_single_payment, basic_daily_limit, verified_daily_limit, max_payments_in_window, velocity_window_seconds, block_duration_minutes, is_active, updated_by_account_id, updated_at";

// Stable advisory-lock key dedicated to serializing payment-limit updates
// (distinct from the migration lock 987654321 used by tests/support/testDb).
// As a transaction-level lock it is held until COMMIT/ROLLBACK, which also
// serializes updates when no active policy row exists to lock.
const PAYMENT_LIMIT_POLICY_UPDATE_LOCK_KEY = 987654322;

// Acquires the transaction-level advisory lock for payment-limit updates on
// the given transaction client. Must be called inside a transaction.
async function acquirePaymentLimitPolicyUpdateLock(client) {
    await db(client).query("SELECT pg_advisory_xact_lock($1)", [
        PAYMENT_LIMIT_POLICY_UPDATE_LOCK_KEY
    ]);
}

// Finds the single active payment limit policy, or null when none is active.
// With lock=true the row is locked FOR UPDATE (call inside a transaction,
// after acquiring the advisory lock).
async function findActivePaymentLimitPolicy(client, { lock = false } = {}) {
    const result = await db(client).query(
        `SELECT ${PAYMENT_LIMIT_POLICY_COLUMNS}
         FROM payment_limit_policy
         WHERE is_active = TRUE
         ORDER BY updated_at DESC, limit_policy_id ASC
         LIMIT 1${lock ? " FOR UPDATE" : ""}`,
        []
    );
    return result.rows[0] || null;
}

// Inserts a new active payment limit policy version and returns its row.
// Historical versions are never overwritten: callers deactivate the previous
// active row in the same transaction first.
async function insertPaymentLimitPolicy(client, policy) {
    const result = await db(client).query(
        `INSERT INTO payment_limit_policy
            (min_single_payment, max_single_payment, basic_daily_limit, verified_daily_limit,
             max_payments_in_window, velocity_window_seconds, block_duration_minutes,
             is_active, updated_by_account_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, $8)
         RETURNING ${PAYMENT_LIMIT_POLICY_COLUMNS}`,
        [
            policy.minSinglePaymentEGP,
            policy.maxSinglePaymentEGP,
            policy.basicDailyLimitEGP,
            policy.verifiedDailyLimitEGP,
            policy.maxPaymentsInWindow,
            policy.velocityWindowSeconds,
            policy.blockDurationMinutes,
            policy.updatedByAccountId || null
        ]
    );
    return result.rows[0];
}

// Marks a policy version inactive (never deletes it: payments may reference
// its id). Returns the updated row, or null when already inactive/missing.
async function deactivatePaymentLimitPolicy(client, policyId) {
    const result = await db(client).query(
        `UPDATE payment_limit_policy
         SET is_active = FALSE, updated_at = now()
         WHERE limit_policy_id = $1 AND is_active = TRUE
         RETURNING ${PAYMENT_LIMIT_POLICY_COLUMNS}`,
        [policyId]
    );
    return result.rows[0] || null;
}

module.exports = {
    PAYMENT_LIMIT_POLICY_UPDATE_LOCK_KEY,
    acquirePaymentLimitPolicyUpdateLock,
    findActivePaymentLimitPolicy,
    insertPaymentLimitPolicy,
    deactivatePaymentLimitPolicy
};
