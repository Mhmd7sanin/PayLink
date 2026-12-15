const pool = require("../../../db/pool");

// Returns the given transaction client, or the shared pool when none is given.
function db(client) {
    return client || pool;
}

const BILLER_COLUMNS = "biller_id, biller_code, name, status, created_at";

// Lists billers ordered by code, optionally restricted to ACTIVE rows.
async function findBillers({ activeOnly = false } = {}, client) {
    const result = await db(client).query(
        `SELECT ${BILLER_COLUMNS} FROM biller${activeOnly ? " WHERE status = 'ACTIVE'" : ""} ORDER BY biller_code ASC`
    );
    return result.rows;
}

// Finds a biller row by id (any status), or null when it does not exist.
async function findBillerById(billerId, client) {
    const result = await db(client).query(
        `SELECT ${BILLER_COLUMNS} FROM biller WHERE biller_id = $1`,
        [billerId]
    );
    return result.rows[0] || null;
}

// Inserts a biller row (status defaults to ACTIVE) and returns it.
async function insertBiller(client, { billerCode, name }) {
    const result = await db(client).query(
        `INSERT INTO biller (biller_code, name)
         VALUES ($1, $2)
         RETURNING ${BILLER_COLUMNS}`,
        [billerCode, name]
    );
    return result.rows[0];
}

// Updates only the provided name/status fields of a biller and returns the row.
async function updateBiller(client, billerId, patch) {
    const assignments = [];
    const values = [];

    if (patch.name !== undefined) {
        values.push(patch.name);
        assignments.push(`name = $${values.length}`);
    }
    if (patch.status !== undefined) {
        values.push(patch.status);
        assignments.push(`status = $${values.length}`);
    }

    values.push(billerId);
    const result = await db(client).query(
        `UPDATE biller SET ${assignments.join(", ")} WHERE biller_id = $${values.length} RETURNING ${BILLER_COLUMNS}`,
        values
    );
    return result.rows[0] || null;
}

module.exports = { findBillers, findBillerById, insertBiller, updateBiller };
