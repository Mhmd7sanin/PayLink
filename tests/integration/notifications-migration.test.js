// Load .env first (DB credentials), then point at paylink_test — both
// before any src/** import creates the pool (same pattern as accounts.test.js).
const fs = require("node:fs");
try {
    if (fs.existsSync(".env")) {
        process.loadEnvFile(".env");
    }
} catch {
    // CI injects env vars directly; no local .env needed there.
}
process.env.DB_NAME = "paylink_test";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

const appPool = require("../../src/db/pool");
const { createTestPool } = require("../support/testDb");

let testPool;

before(async () => {
    testPool = await createTestPool();
});

after(async () => {
    await appPool.end();
    if (testPool) await testPool.end();
});

test("migration 005 adds the notification idempotency unique index", async () => {
    const { rows } = await testPool.query(
        "SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'notification' AND indexname = 'one_notification_per_payment_channel_event'"
    );

    assert.equal(rows.length, 1);
    assert.match(rows[0].indexdef, /UNIQUE INDEX/);
    assert.match(rows[0].indexdef, /\(payment_id, channel, event_type\)/);
});

test("migration 005 adds worker claim columns", async () => {
    const { rows } = await testPool.query(
        `SELECT column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'notification'
           AND column_name IN ('claimed_at', 'claim_token')
         ORDER BY column_name`
    );

    assert.deepEqual(rows, [
        { column_name: "claim_token", data_type: "text" },
        { column_name: "claimed_at", data_type: "timestamp with time zone" }
    ]);
});
