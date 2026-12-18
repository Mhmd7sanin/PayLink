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

// Lists every fee rule (active and inactive) in deterministic order:
// service_id ASC, effective_from DESC NULLS LAST, rule_id ASC.
async function findAllFeeRules(client) {
    const result = await db(client).query(
        `SELECT ${FEE_RULE_COLUMNS}
         FROM fee_rule
         ORDER BY service_id ASC, effective_from DESC NULLS LAST, rule_id ASC`
    );
    return result.rows;
}

// Finds a fee rule row by id (any status), or null when it does not exist.
// With lock=true the row is locked FOR UPDATE (call inside a transaction).
async function findFeeRuleById(ruleId, client, { lock = false } = {}) {
    const result = await db(client).query(
        `SELECT ${FEE_RULE_COLUMNS} FROM fee_rule WHERE rule_id = $1${lock ? " FOR UPDATE" : ""}`,
        [ruleId]
    );
    return result.rows[0] || null;
}

// Inserts one fee rule and returns the row (API-named input fields).
async function insertFeeRule(client, {
    serviceId,
    calculationType,
    fixedAmountEGP = null,
    percentage = null,
    minimumFeeEGP = null,
    effectiveFrom = null,
    isActive = true
}) {
    const result = await db(client).query(
        `INSERT INTO fee_rule
             (service_id, calculation_type, fixed_amount, percentage, minimum_fee, effective_from, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING ${FEE_RULE_COLUMNS}`,
        [serviceId, calculationType, fixedAmountEGP, percentage, minimumFeeEGP, effectiveFrom, isActive]
    );
    return result.rows[0];
}

// Updates only the provided fee-rule fields and returns the row. Patch keys
// use API naming (fixedAmountEGP, percentage, minimumFeeEGP, isActive);
// null values clear the column.
async function updateFeeRule(client, ruleId, patch) {
    const assignments = [];
    const values = [];

    if (patch.fixedAmountEGP !== undefined) {
        values.push(patch.fixedAmountEGP);
        assignments.push(`fixed_amount = $${values.length}`);
    }
    if (patch.percentage !== undefined) {
        values.push(patch.percentage);
        assignments.push(`percentage = $${values.length}`);
    }
    if (patch.minimumFeeEGP !== undefined) {
        values.push(patch.minimumFeeEGP);
        assignments.push(`minimum_fee = $${values.length}`);
    }
    if (patch.isActive !== undefined) {
        values.push(patch.isActive);
        assignments.push(`is_active = $${values.length}`);
    }

    values.push(ruleId);
    const result = await db(client).query(
        `UPDATE fee_rule SET ${assignments.join(", ")} WHERE rule_id = $${values.length} RETURNING ${FEE_RULE_COLUMNS}`,
        values
    );
    return result.rows[0] || null;
}

module.exports = {
    findEffectiveFeeRuleByServiceId,
    findAllFeeRules,
    findFeeRuleById,
    insertFeeRule,
    updateFeeRule
};
