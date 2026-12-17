// Load .env first (DB credentials), then point the shared pool at
// paylink_test — both before any src/** import creates the pool.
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
const request = require("supertest");

const { createApp } = require("../../src/app");
const appPool = require("../../src/db/pool");
const { createTestPool, resetTestDb } = require("../support/testDb");

const ELECTROCO = {
    billerId: "10000000-0000-4000-8000-000000000001",
    serviceId: "20000000-0000-4000-8000-000000000001"
};

let app;
let testPool;
let sequence = 0;

before(async () => {
    testPool = await createTestPool();
    app = createApp();
});

after(async () => {
    await appPool.end();
    if (testPool) await testPool.end();
});

beforeEach(async () => {
    await resetTestDb(testPool);
});

async function registerUser(role = "CUSTOMER") {
    sequence += 1;
    const response = await request(app)
        .post("/auth/register")
        .send({
            fullName: `Hard Case 7 User ${sequence}`,
            phone: `0130000${String(sequence).padStart(4, "0")}`,
            password: "password123",
            role
        })
        .expect(201);
    return response.body;
}

function authHeader(body) {
    return { Authorization: `Bearer ${body.accessToken}` };
}

// Brief §2.7 Hard Case #7: the settlement file lists a payment that PayLink
// has FAILED. It must be flagged (PAID_AT_BILLER_MARKED_FAILED) for support
// and persisted — never auto-fixed: no payment-state rewrite, no refund,
// capture, ledger or wallet movement.
test("Hard Case #7: settlement reporting PAID for a FAILED payment flags PAID_AT_BILLER_MARKED_FAILED, persists it, and changes no money or payment state", async () => {
    const support = await registerUser("SUPPORT_EMPLOYEE");
    const customer = await registerUser("CUSTOMER");

    const wallet = await testPool.query(
        "SELECT wallet_id FROM wallet WHERE account_id = $1",
        [customer.account.accountId]
    );
    const inquiry = await testPool.query(
        `INSERT INTO bill_inquiry (customer_account_id, service_id, bill_amount, service_fee, total_amount)
         VALUES ($1, $2, 350.00, 2.50, 352.50) RETURNING inquiry_id`,
        [customer.account.accountId, ELECTROCO.serviceId]
    );
    const payment = await testPool.query(
        `INSERT INTO payment
             (inquiry_id, customer_account_id, wallet_id, service_id, payment_reference,
              biller_reference, bill_amount, service_fee, total_amount, status, failure_reason, created_at)
         VALUES ($1, $2, $3, $4, 'PAY-20261210-700001', 'EC-700001', 350.00, 2.50, 352.50,
                 'FAILED', 'Biller refused', '2026-12-10T10:00:00Z')
         RETURNING payment_id, status, failure_reason, updated_at`,
        [inquiry.rows[0].inquiry_id, customer.account.accountId, wallet.rows[0].wallet_id, ELECTROCO.serviceId]
    );
    const paymentId = payment.rows[0].payment_id;
    const before = payment.rows[0];

    const ledgerBefore = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM ledger_entry WHERE payment_id = $1",
        [paymentId]
    );
    const eventsBefore = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM payment_event WHERE payment_id = $1",
        [paymentId]
    );

    const response = await request(app)
        .post("/reconciliation/settlements")
        .set(authHeader(support))
        .send({
            billerId: ELECTROCO.billerId,
            settlementDate: "2026-12-10",
            entries: [
                {
                    paymentReference: "PAY-20261210-700001",
                    billerReference: "EC-700001",
                    amountEGP: "350.00",
                    paymentResult: "PAID"
                }
            ]
        })
        .expect(201);

    assert.equal(response.body.discrepancies.length, 1);
    const discrepancy = response.body.discrepancies[0];
    assert.equal(discrepancy.discrepancyType, "PAID_AT_BILLER_MARKED_FAILED");
    assert.equal(discrepancy.paymentId, paymentId);
    assert.equal(discrepancy.expectedAmountEGP, "350.00");
    assert.equal(discrepancy.actualAmountEGP, "350.00");
    assert.equal(discrepancy.status, "OPEN");
    assert.match(discrepancy.reason, /FAILED/);

    // The discrepancy is persisted with its settlement entry and payment links.
    const persisted = await testPool.query(
        `SELECT d.discrepancy_type, d.payment_id, d.settlement_entry_id, d.status,
                se.match_status, se.payment_reference, se.payment_result
         FROM reconciliation_discrepancy d
         JOIN settlement_entry se ON se.settlement_entry_id = d.settlement_entry_id
         WHERE d.report_id = $1`,
        [response.body.reportId]
    );
    assert.equal(persisted.rows.length, 1);
    assert.equal(persisted.rows[0].discrepancy_type, "PAID_AT_BILLER_MARKED_FAILED");
    assert.equal(persisted.rows[0].payment_id, paymentId);
    assert.equal(persisted.rows[0].status, "OPEN");
    assert.equal(persisted.rows[0].match_status, "DIFFERENCE");
    assert.equal(persisted.rows[0].payment_reference, "PAY-20261210-700001");
    assert.equal(persisted.rows[0].payment_result, "PAID");

    // Support can re-open the report and see the same flagged difference.
    const fetched = await request(app)
        .get(`/reconciliation/reports/${response.body.reportId}`)
        .set(authHeader(support))
        .expect(200);
    assert.equal(fetched.body.discrepancies.length, 1);
    assert.equal(fetched.body.discrepancies[0].discrepancyType, "PAID_AT_BILLER_MARKED_FAILED");
    assert.equal(fetched.body.discrepancies[0].discrepancyId, discrepancy.discrepancyId);

    // Nothing was auto-fixed: payment state/reason/timestamp and money are untouched.
    const afterPayment = await testPool.query(
        "SELECT status, failure_reason, updated_at FROM payment WHERE payment_id = $1",
        [paymentId]
    );
    assert.equal(afterPayment.rows[0].status, "FAILED");
    assert.equal(afterPayment.rows[0].status, before.status);
    assert.equal(afterPayment.rows[0].failure_reason, before.failure_reason);
    assert.equal(new Date(afterPayment.rows[0].updated_at).getTime(), new Date(before.updated_at).getTime());

    const ledgerAfter = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM ledger_entry WHERE payment_id = $1",
        [paymentId]
    );
    assert.equal(ledgerAfter.rows[0].count, ledgerBefore.rows[0].count);
    assert.equal(ledgerAfter.rows[0].count, 0);

    const eventsAfter = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM payment_event WHERE payment_id = $1",
        [paymentId]
    );
    assert.equal(eventsAfter.rows[0].count, eventsBefore.rows[0].count);

    const commissions = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM commission WHERE payment_id = $1",
        [paymentId]
    );
    assert.equal(commissions.rows[0].count, 0);
});
