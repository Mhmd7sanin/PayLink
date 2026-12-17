// Hard case #6 (brief §2.7): a duplicated TopUpNet callback must
// complete the payment exactly once; the duplicate is ignored and
// logged. The dedup key is the callback's externalEventId (unique
// partial index on payment_event): the first delivery stores it on the
// COMPLETED event, a sequential duplicate is recognised by lookup, and
// a concurrent duplicate loses the unique-index race and rolls back
// (including its capture) instead of charging twice.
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

const { createPaymentsRouter } = require("../../src/modules/payments");
const { createAccountsRouter } = require("../../src/modules/accounts");
const { createCatalogRouter } = require("../../src/modules/catalog");
const { createFeesRouter } = require("../../src/modules/fees");
const appPool = require("../../src/db/pool");
const { createTestPool, resetTestDb } = require("../support/testDb");

const TOPUP_SERVICE_ID = "20000000-0000-4000-8000-000000000003";
const CALLBACK_SECRET = "hard-case-6-secret";

let app;
let testPool;
let sequence = 0;

function fakeAdapters() {
    return {
        ELECTROCO: {
            inquire: async () => ({ billAmountEGP: "350.00" }),
            pay: async () => ({ outcome: "SUCCEEDED", billerReference: "EC-FAKE-001" }),
            queryStatus: async () => ({ outcome: "SUCCEEDED", billerReference: "EC-FAKE-001" })
        },
        AQUACO: {
            inquire: async () => ({ billAmountEGP: "350.00" }),
            pay: async () => ({ outcome: "SUCCEEDED", billerReference: "AQ-FAKE-001" }),
            queryStatus: async () => ({ outcome: "SUCCEEDED", billerReference: "AQ-FAKE-001" })
        },
        TOPUPNET: {
            inquire: async (_input, options) => ({ billAmountEGP: (options && options.amountEGP) || "100.00" }),
            // Async biller: ACCEPTED only. The final outcome arrives via
            // the callback endpoint, exactly like the real TopUpNet flow.
            pay: async () => ({ outcome: "PENDING", billerReference: "TN-000001" }),
            queryStatus: async () => ({ outcome: "PENDING", billerReference: "TN-000001" })
        }
    };
}

function createHardCaseApp() {
    const testApp = express();
    testApp.use(express.json());
    testApp.use(createAccountsRouter());
    testApp.use(createCatalogRouter());
    testApp.use(createFeesRouter());
    testApp.use(createPaymentsRouter({ adapters: fakeAdapters(), topUpNetSecret: CALLBACK_SECRET }));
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
    app = createHardCaseApp();
});

after(async () => {
    const { closePublisher } = require("../../src/modules/payments/publisher");
    await closePublisher();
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

async function startTopUpPayment() {
    sequence += 1;
    const registration = await request(app)
        .post("/auth/register")
        .send({
            fullName: `Hard Case 6 Payer ${sequence}`,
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
        .send({
            serviceId: TOPUP_SERVICE_ID,
            input: { phone_number: "01000000000" },
            amountEGP: "100.00"
        })
        .expect(201);
    assert.equal(inquiry.body.billAmountEGP, "100.00");
    assert.equal(inquiry.body.totalAmountEGP, "101.50"); // 100.00 + 1.5% fee

    const payment = await request(app)
        .post("/payments")
        .set(auth(customer))
        .set("Idempotency-Key", crypto.randomUUID())
        .send({ inquiryId: inquiry.body.inquiryId })
        .expect(202);
    assert.equal(payment.body.status, "UNKNOWN", "ACCEPTED stays held awaiting the callback");

    return { customer, payment: payment.body };
}

function callbackRequest(payload) {
    return request(app)
        .post("/callbacks/top-up-net")
        .set("X-TopUpNet-Secret", CALLBACK_SECRET)
        .send(payload);
}

async function capturesFor(paymentId) {
    const result = await testPool.query(
        "SELECT count(*)::int AS n FROM ledger_entry WHERE payment_id = $1 AND entry_type = 'CAPTURE'",
        [paymentId]
    );
    return result.rows[0].n;
}

async function duplicateAuditCount(paymentId) {
    const result = await testPool.query(
        "SELECT count(*)::int AS n FROM audit_log WHERE payment_id = $1 AND action = 'DUPLICATE_BILLER_EVENT_IGNORED'",
        [paymentId]
    );
    return result.rows[0].n;
}

test("Hard Case #6: duplicated TopUpNet callback completes once; the duplicate is ignored and logged", async () => {
    const { customer, payment } = await startTopUpPayment();

    const payload = {
        paymentReference: payment.paymentReference,
        billerReference: "TN-000001",
        result: "SUCCESS",
        externalEventId: "TN-CB-EVT-1001",
        reason: null
    };

    // Wrong secret: rejected before anything is applied.
    await request(app)
        .post("/callbacks/top-up-net")
        .set("X-TopUpNet-Secret", "wrong-secret")
        .send(payload)
        .expect(401);
    assert.equal(await capturesFor(payment.paymentId), 0);

    const first = await callbackRequest(payload).expect(200);
    assert.equal(first.body.status, "HANDLED");
    assert.equal(first.body.paymentStatus, "COMPLETED");
    assert.equal(await capturesFor(payment.paymentId), 1);

    // The dedup key is persisted on the COMPLETED payment_event row.
    const completedEvents = await testPool.query(
        "SELECT external_event_id FROM payment_event WHERE payment_id = $1 AND new_status = 'COMPLETED'",
        [payment.paymentId]
    );
    assert.equal(completedEvents.rows.length, 1);
    assert.equal(completedEvents.rows[0].external_event_id, "TN-CB-EVT-1001");

    // Identical duplicate delivery: acknowledged, ignored, and logged -
    // no second capture, no second completion event, money moved once.
    const duplicate = await callbackRequest(payload).expect(200);
    assert.equal(duplicate.body.status, "HANDLED");
    assert.equal(duplicate.body.paymentStatus, "COMPLETED");

    assert.equal(await capturesFor(payment.paymentId), 1);
    const completedAfter = await testPool.query(
        "SELECT count(*)::int AS n FROM payment_event WHERE payment_id = $1 AND new_status = 'COMPLETED'",
        [payment.paymentId]
    );
    assert.equal(completedAfter.rows[0].n, 1);
    assert.ok((await duplicateAuditCount(payment.paymentId)) >= 1, "duplicate delivery must be logged");

    const balance = await request(app).get("/wallets/me/balance").set(auth(customer)).expect(200);
    assert.equal(balance.body.availableEGP, "898.50"); // 1000.00 - 101.50, charged once
    assert.equal(balance.body.heldEGP, "0.00");
});

test("Hard Case #6: two concurrent identical callbacks still complete exactly once", async () => {
    const { payment } = await startTopUpPayment();

    const payload = {
        paymentReference: payment.paymentReference,
        billerReference: "TN-000001",
        result: "SUCCESS",
        externalEventId: "TN-CB-EVT-2001",
        reason: null
    };

    const [a, b] = await Promise.all([callbackRequest(payload), callbackRequest(payload)]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(a.body.paymentStatus, "COMPLETED");
    assert.equal(b.body.paymentStatus, "COMPLETED");

    assert.equal(await capturesFor(payment.paymentId), 1, "concurrent duplicates must not double-capture");

    const completedEvents = await testPool.query(
        "SELECT count(*)::int AS n FROM payment_event WHERE payment_id = $1 AND new_status = 'COMPLETED' AND external_event_id = 'TN-CB-EVT-2001'",
        [payment.paymentId]
    );
    assert.equal(completedEvents.rows[0].n, 1);
    assert.ok((await duplicateAuditCount(payment.paymentId)) >= 1, "the losing delivery must be logged as a duplicate");
});
