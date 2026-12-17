// Hard case #5 (brief §2.7): the SMS provider being down must not affect
// the payment - it still completes and captures - while the notification
// is retried (1 initial attempt + 3 retries) and finally marked
// UNDELIVERED. PUSH is unaffected, proving channels fail independently.
// The payment is completed over HTTP first; the PaymentCompleted event
// (same envelope the payments publisher emits) then goes through the
// real notifications handler with an always-failing SMS sender.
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
const { createAccountsRouter, getAccountById } = require("../../src/modules/accounts");
const { createCatalogRouter } = require("../../src/modules/catalog");
const { createFeesRouter } = require("../../src/modules/fees");
const { createNotificationsRepository } = require("../../services/notifications-worker/repository");
const { handlePaymentEvent } = require("../../services/notifications-worker/handler");
const { createLogSenders } = require("../../services/notifications-worker/senders");
const appPool = require("../../src/db/pool");
const { createTestPool, resetTestDb } = require("../support/testDb");

const ELECTRO_SERVICE_ID = "20000000-0000-4000-8000-000000000001";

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
            pay: async () => ({ outcome: "SUCCEEDED", billerReference: "TU-FAKE-001" }),
            queryStatus: async () => ({ outcome: "SUCCEEDED", billerReference: "TU-FAKE-001" })
        }
    };
}

function createHardCaseApp() {
    const testApp = express();
    testApp.use(express.json());
    testApp.use(createAccountsRouter());
    testApp.use(createCatalogRouter());
    testApp.use(createFeesRouter());
    testApp.use(createPaymentsRouter({ adapters: fakeAdapters() }));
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

test("Hard Case #5: SMS provider down -> payment still completes, SMS retried 3x then UNDELIVERED, PUSH unaffected", async () => {
    sequence += 1;
    const registration = await request(app)
        .post("/auth/register")
        .send({
            fullName: `Hard Case 5 Payer ${sequence}`,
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

    const payment = await request(app)
        .post("/payments")
        .set(auth(customer))
        .set("Idempotency-Key", crypto.randomUUID())
        .send({ inquiryId: inquiry.body.inquiryId })
        .expect(201);
    assert.equal(payment.body.status, "COMPLETED");

    // SMS provider is completely down (every send rejects); PUSH works.
    // Injected sleep/clock keep the retries instant and deterministic.
    const result = await handlePaymentEvent(
        {
            name: "PaymentCompleted",
            payload: {
                paymentId: payment.body.paymentId,
                paymentReference: payment.body.paymentReference,
                customerAccountId: payment.body.customerAccountId,
                agentAccountId: null,
                billAmountEGP: payment.body.billAmountEGP,
                serviceFeeEGP: payment.body.serviceFeeEGP,
                totalAmountEGP: payment.body.totalAmountEGP,
                completedAt: new Date().toISOString()
            }
        },
        {
            repository: createNotificationsRepository(testPool),
            senders: createLogSenders({ SMS: { failuresBeforeSuccess: Infinity } }),
            getAccountById,
            sleep: async () => {},
            clock: () => new Date(),
            maxAttempts: 4,
            retryDelayMs: 0,
            claimLeaseMs: 30000
        }
    );

    const smsResult = result.notifications.find((n) => n.channel === "SMS");
    const pushResult = result.notifications.find((n) => n.channel === "PUSH");
    assert.equal(smsResult.status, "UNDELIVERED");
    assert.equal(pushResult.status, "SENT");

    const smsRow = await testPool.query(
        "SELECT status, retry_count FROM notification WHERE payment_id = $1 AND channel = 'SMS'",
        [payment.body.paymentId]
    );
    assert.equal(smsRow.rows[0].status, "UNDELIVERED");
    assert.equal(smsRow.rows[0].retry_count, 3);

    const attempts = await testPool.query(
        "SELECT attempt_number, result FROM notification_attempt WHERE notification_id = " +
        "(SELECT notification_id FROM notification WHERE payment_id = $1 AND channel = 'SMS') " +
        "ORDER BY attempt_number",
        [payment.body.paymentId]
    );
    assert.deepEqual(
        attempts.rows.map((r) => [r.attempt_number, r.result]),
        [[1, "FAILED"], [2, "FAILED"], [3, "FAILED"], [4, "FAILED"]]
    );

    // The failed SMS changed nothing about the payment itself.
    const paymentRow = await testPool.query(
        "SELECT status FROM payment WHERE payment_id = $1",
        [payment.body.paymentId]
    );
    assert.equal(paymentRow.rows[0].status, "COMPLETED");

    const balance = await request(app).get("/wallets/me/balance").set(auth(customer)).expect(200);
    assert.equal(balance.body.availableEGP, "647.50");
    assert.equal(balance.body.heldEGP, "0.00");
});
