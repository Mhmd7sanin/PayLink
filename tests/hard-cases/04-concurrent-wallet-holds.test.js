// Hard case #4 (brief §2.7): two payments from the same wallet at the same
// moment, balance covers only one -> one succeeds, the other is rejected,
// and the balance never goes negative. Tested at the wallet-service level
// (holdFunds is what the payments module will call inside its transaction);
// the full HTTP payment version lands with the payments module.
const fs = require("node:fs");
try {
    if (fs.existsSync(".env")) {
        process.loadEnvFile(".env");
    }
} catch {
    // CI injects env vars directly; no local .env needed there.
}
process.env.DB_NAME = "paylink_test";

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const pool = require("../../src/db/pool");
const accounts = require("../../src/modules/accounts");
const { createTestPool, resetTestDb } = require("../support/testDb");

let testPool;

before(async () => {
    testPool = await createTestPool();
});

after(async () => {
    await pool.end();
    if (testPool) await testPool.end();
});

beforeEach(async () => {
    await resetTestDb(testPool);
});

test("concurrent holds: exactly one succeeds and balances stay consistent", async () => {
    const registered = await accounts.registerUser({
        fullName: "Concurrent Caller",
        phone: "01000000777",
        password: "password123",
        role: "CUSTOMER"
    });

    await accounts.topUpMyWallet(registered.account.accountId, {
        amountEGP: "100.00",
        method: "CARD"
    });

    const wallet = await accounts.getWalletByAccountId(registered.account.accountId);
    const walletId = wallet.wallet_id;

    const electroServiceId = "20000000-0000-4000-8000-000000000001";

    async function attemptHold() {
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            // Ledger entries reference a real payment row (FK), exactly as
            // the payments module will create it inside its transaction.
            const paymentResult = await client.query(
                `INSERT INTO payment
                    (customer_account_id, wallet_id, service_id, payment_reference,
                     bill_amount, service_fee, total_amount, status)
                 VALUES ($1, $2, $3, $4, 80.00, 0.00, 80.00, 'INITIATED')
                 RETURNING payment_id`,
                [
                    registered.account.accountId,
                    walletId,
                    electroServiceId,
                    `PAY-TEST-${crypto.randomUUID()}`
                ]
            );
            await accounts.holdFunds(client, {
                walletId,
                paymentId: paymentResult.rows[0].payment_id,
                totalEGP: "80.00"
            });
            await client.query("COMMIT");
            return "held";
        } catch (error) {
            await client.query("ROLLBACK");
            throw error;
        } finally {
            client.release();
        }
    }

    const results = await Promise.allSettled([attemptHold(), attemptHold()]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    assert.equal(fulfilled.length, 1, "exactly one concurrent hold must succeed");
    assert.equal(rejected.length, 1, "exactly one concurrent hold must be rejected");
    assert.equal(rejected[0].reason.code, "INSUFFICIENT_FUNDS");

    const balances = await accounts.getBalances(registered.account.accountId);
    assert.equal(balances.availableEGP, "20.00");
    assert.equal(balances.heldEGP, "80.00");
});
