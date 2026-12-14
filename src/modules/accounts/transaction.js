const pool = require("../../db/pool");

// Runs work(client) in one transaction: COMMIT on success, ROLLBACK on error.
async function withTransaction(work) {
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        const result = await work(client);
        await client.query("COMMIT");
        return result;
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
}

module.exports = { withTransaction };
