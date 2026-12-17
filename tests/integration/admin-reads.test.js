// Admin read APIs: GET /admin/notifications (with attempts) and
// GET /admin/payments/{ref}/audit. Runs before src imports for test DB.
const fs = require("node:fs");
try {
    if (fs.existsSync(".env")) {
        process.loadEnvFile(".env");
    }
} catch {
    // CI injects env vars directly.
}
process.env.DB_NAME = "paylink_test";
process.env.TOPUPNET_SECRET = "test-topupnet-secret";

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const request = require("supertest");
const express = require("express");

const { createAccountsRouter } = require("../../src/modules/accounts");
const { createCatalogRouter } = require("../../src/modules/catalog");
const { createFeesRouter } = require("../../src/modules/fees");
const { createPaymentsRouter } = require("../../src/modules/payments");
const { createNotificationsRouter } = require("../../src/modules/notifications");
const appPool = require("../../src/db/pool");
const { createTestPool, resetTestDb } = require("../support/testDb");

const ELECTRO_SERVICE_ID = "20000000-0000-4000-8000-000000000001";

let app;
let testPool;
let sequence = 0;

// In-process fake adapters (CI has no mock servers), broker-free publisher.
function fakeAdapters() {
    const ok = {
        inquire: async () => ({ billAmountEGP: "350.00" }),
        pay: async () => ({ outcome: "SUCCEEDED", billerReference: "EC-FAKE-001" }),
        queryStatus: async () => ({ outcome: "SUCCEEDED", billerReference: "EC-FAKE-001" })
    };
    return { ELECTROCO: ok, AQUACO: ok, TOPUPNET: ok };
}

// Builds a minimal app mirroring src/app.js routers for admin-read tests.
function createTestApp() {
    const testApp = express();
    testApp.use(express.json());
    testApp.use(createAccountsRouter());
    testApp.use(createCatalogRouter());
    testApp.use(createFeesRouter());
    testApp.use(createPaymentsRouter({ adapters: fakeAdapters() }));
    testApp.use(createNotificationsRouter());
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
    app = createTestApp();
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

async function register(role = "CUSTOMER") {
    sequence += 1;
    const response = await request(app)
        .post("/auth/register")
        .send({
            fullName: `Admin Read ${sequence}`,
            phone: `0100000${String(sequence).padStart(4, "0")}`,
            password: "password123",
            role
        })
        .expect(201);
    return response.body;
}

function auth(body) {
    return { Authorization: `Bearer ${body.accessToken}` };
}

// Registers, funds, inquires and pays one bill; returns the payment DTO.
async function completedPayment() {
    const customer = await register("CUSTOMER");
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

    return { customer, payment: payment.body };
}

// Inserts notification + attempts rows directly (worker-owned writes).
async function seedNotification({ paymentId, recipientAccountId, channel, status, attempts }) {
    const notification = await testPool.query(
        `INSERT INTO notification
            (payment_id, recipient_account_id, event_type, channel, status, message, retry_count, sent_at)
         VALUES ($1, $2, 'PAYMENT_COMPLETED', $3, $4, 'Payment completed', $5, CASE WHEN $4 = 'SENT' THEN now() ELSE NULL END)
         RETURNING notification_id`,
        [paymentId, recipientAccountId, channel, status, attempts.length - 1]
    );

    for (const attempt of attempts) {
        await testPool.query(
            `INSERT INTO notification_attempt
                (notification_id, attempt_number, result, provider_message_id, failure_reason)
             VALUES ($1, $2, $3, $4, $5)`,
            [
                notification.rows[0].notification_id,
                attempt.attemptNumber,
                attempt.result,
                attempt.providerMessageId || null,
                attempt.failureReason || null
            ]
        );
    }

    return notification.rows[0].notification_id;
}

test("GET /admin/notifications returns notifications with nested attempts (support/admin)", async () => {
    const { customer, payment } = await completedPayment();
    const support = await register("SUPPORT_EMPLOYEE");

    await seedNotification({
        paymentId: payment.paymentId,
        recipientAccountId: customer.account.accountId,
        channel: "PUSH",
        status: "SENT",
        attempts: [{ attemptNumber: 1, result: "SUCCESS", providerMessageId: "push-1" }]
    });
    await seedNotification({
        paymentId: payment.paymentId,
        recipientAccountId: customer.account.accountId,
        channel: "SMS",
        status: "UNDELIVERED",
        attempts: [
            { attemptNumber: 1, result: "FAILED", failureReason: "provider down" },
            { attemptNumber: 2, result: "FAILED", failureReason: "provider down" },
            { attemptNumber: 3, result: "FAILED", failureReason: "provider down" },
            { attemptNumber: 4, result: "FAILED", failureReason: "provider down" }
        ]
    });

    const response = await request(app)
        .get(`/admin/notifications?paymentReference=${payment.paymentReference}`)
        .set(auth(support))
        .expect(200);

    assert.equal(response.body.length, 2);
    const undelivered = response.body.find((n) => n.status === "UNDELIVERED");
    assert.equal(undelivered.attempts.length, 4);
    assert.equal(undelivered.attempts[3].result, "FAILED");
    assert.equal(undelivered.attempts[3].failureReason, "provider down");
    const sent = response.body.find((n) => n.status === "SENT");
    assert.equal(sent.attempts.length, 1);
    assert.equal(sent.attempts[0].providerMessageId, "push-1");

    const filtered = await request(app)
        .get("/admin/notifications?status=UNDELIVERED")
        .set(auth(support))
        .expect(200);
    assert.equal(filtered.body.length, 1);
    assert.equal(filtered.body[0].status, "UNDELIVERED");
});

test("GET /admin/notifications rejects customers/agents (403) and anonymous (401), validates status", async () => {
    const customer = await register("CUSTOMER");
    const agent = await register("AGENT");
    const support = await register("SUPPORT_EMPLOYEE");

    await request(app).get("/admin/notifications").set(auth(customer)).expect(403);
    await request(app).get("/admin/notifications").set(auth(agent)).expect(403);
    await request(app).get("/admin/notifications").expect(401);
    await request(app)
        .get("/admin/notifications?status=BOGUS")
        .set(auth(support))
        .expect(400);
});

test("GET /admin/payments/{ref}/audit returns the who/when/why trail oldest-first", async () => {
    const { payment } = await completedPayment();
    const support = await register("SUPPORT_EMPLOYEE");

    const response = await request(app)
        .get(`/admin/payments/${payment.paymentReference}/audit`)
        .set(auth(support))
        .expect(200);

    const actions = response.body.map((row) => row.action);
    assert.ok(actions.includes("PAYMENT_INITIATED"), actions.join(","));
    assert.ok(actions.includes("PAYMENT_COMPLETED"), actions.join(","));
    for (const row of response.body) {
        assert.ok(row.logId);
        assert.ok(row.occurredAt);
    }
    const times = response.body.map((row) => new Date(row.occurredAt).getTime());
    assert.deepEqual(times, [...times].sort((a, b) => a - b));
});

test("payment audit rejects customers (403), anonymous (401), and unknown references (404)", async () => {
    const { customer, payment } = await completedPayment();
    const support = await register("SUPPORT_EMPLOYEE");

    await request(app)
        .get(`/admin/payments/${payment.paymentReference}/audit`)
        .set(auth(customer))
        .expect(403);

    await request(app).get(`/admin/payments/${payment.paymentReference}/audit`).expect(401);

    await request(app)
        .get("/admin/payments/PAY-UNKNOWN-999/audit")
        .set(auth(support))
        .expect(404);
});

test("GET /payments lists only the signed-in account's own payments", async () => {
    const { customer, payment } = await completedPayment();
    const other = await register("CUSTOMER");

    const mine = await request(app).get("/payments").set(auth(customer)).expect(200);
    assert.ok(mine.body.some((p) => p.paymentReference === payment.paymentReference));

    const theirs = await request(app).get("/payments").set(auth(other)).expect(200);
    assert.equal(theirs.body.length, 0);

    await request(app).get("/payments").expect(401);
});
