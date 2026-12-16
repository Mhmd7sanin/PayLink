const pool = require("../../../db/pool");

// Returns the given transaction client, or the shared pool when none is given.
function db(client) {
    return client || pool;
}

const FEE_RULE_COLUMNS =
    "rule_id, service_id, calculation_type, fixed_amount, percentage, minimum_fee, effective_from, effective_to, is_active";

// Finds the fee rule effective for a service at a moment in time: active rows
// whose [effective_from, effective_to] window contains `at` (NULL bounds are
// open-ended), preferring the latest effective_from (NULLS LAST so undated
// rules rank below dated ones), with rule_id ASC as the deterministic
// tie-breaker. Returns the raw row, or null when no rule is valid at `at`.
async function findEffectiveFeeRuleByServiceId(serviceId, at, client) {
    const result = await db(client).query(
        `SELECT ${FEE_RULE_COLUMNS}
         FROM fee_rule
         WHERE service_id = $1
           AND is_active = TRUE
           AND (effective_from IS NULL OR effective_from <= $2)
           AND (effective_to IS NULL OR effective_to >= $2)
         ORDER BY effective_from DESC NULLS LAST, rule_id ASC
         LIMIT 1`,
        [serviceId, at]
    );
    return result.rows[0] || null;
}

module.exports = { findEffectiveFeeRuleByServiceId };
