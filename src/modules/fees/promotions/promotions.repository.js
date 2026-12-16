const pool = require("../../../db/pool");

// Returns the given transaction client, or the shared pool when none is given.
function db(client) {
    return client || pool;
}

const PROMOTION_COLUMNS =
    "promotion_id, biller_id, name, start_date, end_date, is_active";

// Finds the active promotion applicable to a biller at a moment in time:
// start_date <= at <= end_date (both bounds inclusive), preferring the most
// recent start_date, with promotion_id ASC as the deterministic
// tie-breaker. Returns the raw row, or null when none applies.
async function findActivePromotionByBillerId(billerId, at, client) {
    const result = await db(client).query(
        `SELECT ${PROMOTION_COLUMNS}
         FROM promotion
         WHERE biller_id = $1
           AND is_active = TRUE
           AND start_date <= $2
           AND end_date >= $2
         ORDER BY start_date DESC, promotion_id ASC
         LIMIT 1`,
        [billerId, at]
    );
    return result.rows[0] || null;
}

// Inserts a new promotion row and returns it. Callers run this inside their
// transaction so the audit record commits or rolls back with the insert.
async function insertPromotion(client, promotion) {
    const result = await db(client).query(
        `INSERT INTO promotion (biller_id, name, start_date, end_date, is_active)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING ${PROMOTION_COLUMNS}`,
        [
            promotion.billerId,
            promotion.name,
            promotion.startDate,
            promotion.endDate,
            promotion.isActive
        ]
    );
    return result.rows[0];
}

module.exports = { findActivePromotionByBillerId, insertPromotion };
