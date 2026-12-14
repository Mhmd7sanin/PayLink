const fs = require("node:fs");
const { Pool } = require("pg");

// Load local .env values (DB host/user/password) without overriding
// variables already set by the test file or CI. Existing values win,
// so DB_NAME=paylink_test set by the test file is preserved.
try {
    if (fs.existsSync(".env")) {
        process.loadEnvFile(".env");
    }
} catch {
    // No local .env file (e.g. in CI where env vars are injected directly).
}

const { runMigrations } = require("../../src/db/migrate");

// Shared test-database harness for integration / hard-case tests.
// Uses a dedicated paylink_test database and the same migrations as
// production, so tests exercise the real schema and constraints.
function baseConnection(overrides = {}) {
    return {
        host: process.env.DB_HOST || "localhost",
        port: Number(process.env.DB_PORT) || 5432,
        user: process.env.DB_USER || "paylink",
        password: process.env.DB_PASSWORD || "",
        ...overrides
    };
}

async function createTestPool() {
    const admin = new Pool(baseConnection({ database: "postgres" }));
    try {
        const existing = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'paylink_test'");
        if (existing.rows.length === 0) {
            await admin.query('CREATE DATABASE "paylink_test"');
        }
    } finally {
        await admin.end();
    }

    const pool = new Pool(baseConnection({ database: "paylink_test" }));

    // Serialize migration across test processes sharing this database.
    const lockClient = await pool.connect();
    try {
        await lockClient.query("SELECT pg_advisory_lock(987654321)");
        await runMigrations(pool);
    } finally {
        await lockClient.query("SELECT pg_advisory_unlock(987654321)");
        lockClient.release();
    }

    return pool;
}

// Clears mutable rows between tests while keeping catalog/fee seeds.
async function resetTestDb(pool) {
    await pool.query(`
        TRUNCATE TABLE
            audit_log,
            notification_attempt,
            notification,
            reconciliation_discrepancy,
            reconciliation_report,
            settlement_entry,
            settlement_batch,
            ledger_entry,
            commission,
            payment_event,
            payment,
            bill_inquiry_input,
            bill_inquiry,
            wallet_top_up,
            wallet,
            customer,
            account,
            app_user
        RESTART IDENTITY CASCADE
    `);
}

module.exports = { createTestPool, resetTestDb };
