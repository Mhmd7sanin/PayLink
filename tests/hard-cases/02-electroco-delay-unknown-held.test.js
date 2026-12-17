// Hard case #2 (brief §2.7): ElectroCo answering too slowly (the brief's
// 12s answer vs the 10s biller timeout, scaled down here) must leave the
// payment UNKNOWN with the money still held ("being processed") - never
// completed, never released - until the 1/5/15-minute re-query resolves it.
// Uses the real ElectroCo mock in delay mode and the real factory-built
// adapter with a short timeout, so the timeout -> BillerTimeoutError ->
// UNKNOWN mapping is exercised over real HTTP.
const fs = require("node:fs");
try {
    if (fs.existsSync(".env")) {
        process.loadEnvFile(".env");
    }
} catch {
    // CI injects env vars directly.
}
process.env.DB_NAME = "paylink_test";

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const request = require("supertest");
const express = require("express");

const { createElectroCoMock } = require("../../mocks/electroco/server");
const { getAdapter } = require("../../src/modules/integrations");
const { createPaymentsRouter, retryUnknownPayments, UNKNOWN_RETRY_DELAYS_MINUTES } = require("../../src/modules/payments");
const { createAccountsRouter } = require("../../src/modules/accounts");
const { createCatalogRouter } = require("../../src/modules/catalog");
const { createFeesRouter } = require("../../src/modules/fees");
const appPool = require("../../src/db/pool");
const { createTestPool, resetTestDb } = require("../support/testDb");

const ELECTRO_SERVICE_ID = "20000000-0000-4000-8000-000000000001";
const MOCK_DELAY_MS = 600;
const ADAPTER_TIMEOUT_MS = 100;

let app;
let testPool;
let sequence = 0;
let mockServer;
let electroAdapter;

function createHardCaseApp() {
    const testApp = express();
    testApp.use(express.json());
    testApp.use(createAccountsRouter());
    testApp.use(createCatalogRouter());
    testApp.use(createFeesRouter());
    testApp.use(createPaymentsRouter({ adapters: { ELECTROCO: electroAdapter } }));
    testApp.use((req, res) => {
        res.status(404).json({ error: { code: "NOT_FOUND", message: "Not found" } });
    });
    testApp.use((error, req, res, next) => {
        void next;
        if (error && error.statusCode && error.code) {
            return res.status(error.statusCode).json({ error: { code: error.code, message: error.message } });
        }
        console.error("Unhandled error:", error);
        return res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } });
    });
    return testApp;
}

before(async () => {
    testPool = await createTestPool();

    mockServer = createElectroCoMock({ mode: "delay", delayMs: MOCK_DELAY_MS });
    await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const { port } = mockServer.address();

    // The scaled-down biller timeout applies to the payment call (the
    // brief's 10s-vs-12s race). Inquiry/status use a patient adapter so
    // a cold first fetch cannot flake the setup phase of the test.
    const impatient = getAdapter("ELECTROCO", {
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: "paylink-dev",
        signingSecret: "electroco-dev-secret",
        timeoutMs: ADAPTER_TIMEOUT_MS
    });
    const patient = getAdapter("ELECTROCO", {
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: "paylink-dev",
        signingSecret: "electroco-dev-secret",
        timeoutMs: 10000
    });
    electroAdapter = { inquire: patient.inquire, pay: impatient.pay, queryStatus: patient.queryStatus };

    app = createHardCaseApp();
});

after(async () => {
    const { closePublisher } = require("../../src/modules/payments/publisher");
    await closePublisher();
    if (mockServer) {
        mockServer.closeAllConnections?.();
        await new Promise((resolve) => mockServer.close(resolve));
    }
    await appPool.end();
    if (testPool) await testPool.end();
});

beforeEach(async () => {
    await resetTestDb(testPool);
    await testPool.query(
        "INSERT INTO payment_limit_policy " +
        "(limit_policy_id, min_single_payment, max_single_payment, basic_daily_limit, " +
        " verified_daily_limit, max_payments_in_window, velocity_window_seconds, " +
        " block_duration_minutes, is_active) " +
        "VALUES ('90000000-0000-4000-8000-000000000001', 5.00, 10000.00, 5000.00, " +
        "30000.00, 5, 60, 10, TRUE) ON CONFLICT (limit_policy_id) DO NOTHING"
    );
    sequence = 0;
});

function auth(body) {
    return { Authorization: `Bearer ${body.accessToken}` };
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

test("Hard Case #2: slow ElectroCo answer -> UNKNOWN with funds held, then the retry re-query completes it exactly once", async () => {
    assert.deepEqual([...UNKNOWN_RETRY_DELAYS_MINUTES], [1, 5, 15]);

    sequence += 1;
    const registration = await request(app)
        .post("/auth/register")
        .send({
            fullName: `Hard Case 2 Payer ${sequence}`,
            phone: `0100000${String(sequence).padStart(4, "0")}`,
            password: "password123",
            role: "CUSTOMER"
        })
        .expect(201);
    const customer = registration.body;

    await request(app)
        .post("/wallets/me/topups")
        .set(auth(customer))
        .send({ amountEGP: "1000.00", method: "CARD" })
        .expect(201);

    const inquiry = await request(app)
        .post("/inquiries")
        .set(auth(customer))
        .send({ serviceId: ELECTRO_SERVICE_ID, input: { meter_number: "123456789" } })
        .expect(201);
    assert.equal(inquiry.body.billAmountEGP, "350.00");

    // The adapter times out at 100ms while the mock settles at 600ms: the
    // payment must come back 202 UNKNOWN, with the hold still in place.
    const payment = await request(app)
        .post("/payments")
        .set(auth(customer))
        .set("Idempotency-Key", crypto.randomUUID())
        .send({ inquiryId: inquiry.body.inquiryId })
        .expect(202);
    assert.equal(payment.body.status, "UNKNOWN");

    let balance = await request(app).get("/wallets/me/balance").set(auth(customer)).expect(200);
    assert.equal(balance.body.availableEGP, "647.50");
    assert.equal(balance.body.heldEGP, "352.50", "money stays held while UNKNOWN");

    let ledger = await testPool.query(
        "SELECT entry_type FROM ledger_entry WHERE payment_id = $1 ORDER BY entry_id",
        [payment.body.paymentId]
    );
    assert.deepEqual(ledger.rows.map((r) => r.entry_type), ["HOLD"], "no capture/release while UNKNOWN");

    const events = await testPool.query(
        "SELECT new_status FROM payment_event WHERE payment_id = $1 ORDER BY occurred_at, " +
        "CASE new_status WHEN 'INITIATED' THEN 0 WHEN 'FUNDS_HELD' THEN 1 " +
        "WHEN 'SENT_TO_BILLER' THEN 2 WHEN 'UNKNOWN' THEN 3 WHEN 'COMPLETED' THEN 4 " +
        "WHEN 'FAILED' THEN 4 WHEN 'REJECTED' THEN 4 WHEN 'REFUNDED' THEN 5 ELSE 6 END, event_id",
        [payment.body.paymentId]
    );
    assert.deepEqual(
        events.rows.map((r) => r.new_status),
        ["INITIATED", "FUNDS_HELD", "SENT_TO_BILLER", "UNKNOWN"]
    );

    // Wait for the mock to finish processing, then run the first scheduled
    // re-query (1 minute) with an injected clock - never a real sleep.
    await sleep(MOCK_DELAY_MS + 150);
    const retried = await retryUnknownPayments({
        adapters: { ELECTROCO: electroAdapter },
        now: new Date(Date.now() + 61000)
    });
    assert.equal(retried.length, 1);
    assert.equal(retried[0].status, "COMPLETED");
    assert.equal(retried[0].paymentId, payment.body.paymentId);
    assert.equal(retried[0].billerReference, "EC-000001");

    balance = await request(app).get("/wallets/me/balance").set(auth(customer)).expect(200);
    assert.equal(balance.body.availableEGP, "647.50");
    assert.equal(balance.body.heldEGP, "0.00");

    ledger = await testPool.query(
        "SELECT entry_type FROM ledger_entry WHERE payment_id = $1",
        [payment.body.paymentId]
    );
    assert.deepEqual(ledger.rows.map((r) => r.entry_type).sort(), ["CAPTURE", "HOLD"]);
});
