// Must run before any src/** import so the shared pool targets paylink_test.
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

const { createPaymentsRouter } = require("../../src/modules/payments");
const { createAccountsRouter } = require("../../src/modules/accounts");
const { createCatalogRouter } = require("../../src/modules/catalog");
const { createFeesRouter } = require("../../src/modules/fees");
const express = require("express");
const appPool = require("../../src/db/pool");
const { createTestPool, resetTestDb } = require("../support/testDb");

const ELECTRO_SERVICE_ID = "20000000-0000-4000-8000-000000000001";

let app;
let testPool;
let sequence = 0;

// In-process fake billers: CI has no mock servers running, so payments
// tests must not depend on localhost mock ports (real-wire coverage
// lives in the integrations suites). Amounts mirror the seeded fixtures.
function fakeAdapters() {
    const electro = {
        inquire: async () => ({ billAmountEGP: "350.00" }),
        pay: async () => ({ outcome: "SUCCEEDED", billerReference: "EC-FAKE-001" }),
        queryStatus: async () => ({ outcome: "SUCCEEDED", billerReference: "EC-FAKE-001" })
    };
    const aqua = {
        inquire: async () => ({ billAmountEGP: "350.00" }),
        pay: async () => ({ outcome: "SUCCEEDED", billerReference: "AQ-FAKE-001" }),
        queryStatus: async () => ({ outcome: "SUCCEEDED", billerReference: "AQ-FAKE-001" })
    };
    const topup = {
        inquire: async (_input, options) => ({ billAmountEGP: (options && options.amountEGP) || "100.00" }),
        pay: async () => ({ outcome: "SUCCEEDED", billerReference: "TU-FAKE-001" }),
        queryStatus: async () => ({ outcome: "SUCCEEDED", billerReference: "TU-FAKE-001" })
    };
    return { ELECTROCO: electro, AQUACO: aqua, TOPUPNET: topup };
}

// Minimal app for payments tests: real routers, injected fake adapters,
// shared error shape (mirrors src/app.js without the static frontend).
function createPaymentsTestApp() {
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
    app = createPaymentsTestApp();
});

after(async () => {
    const { closePublisher } = require("../../src/modules/payments/publisher");
    await closePublisher();
    await appPool.end();
    if (testPool) await testPool.end();
});

beforeEach(async () => {
    await resetTestDb(testPool);
    // resetTestDb preserves catalog/fee seeds but truncates mutable policy
    // rows; restore the seeded active limit policy the fraud stub reads.
    await testPool.query(
        "INSERT INTO payment_limit_policy " +
        "(limit_policy_id, min_single_payment, max_single_payment, basic_daily_limit, " +
        " verified_daily_limit, max_payments_in_window, velocity_window_seconds, " +
        " block_duration_minutes, is_active) " +
        "VALUES ('90000000-0000-4000-8000-000000000001', 5.00, 10000.00, 5000.00, " +
        "30000.00, 5, 60, 10, TRUE) ON CONFLICT (limit_policy_id) DO NOTHING"
    );
    sequence = 0;
    process.env.ELECTROCO_MOCK_MODE = "normal";
    process.env.AQUACO_MOCK_MODE = "normal";
});

async function register(role = "CUSTOMER") {
    sequence += 1;
    const response = await request(app)
        .post("/auth/register")
        .send({
            fullName: `Payer ${sequence}`,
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

async function fundedCustomer(amount = "1000.00") {
    const customer = await register("CUSTOMER");
    await request(app)
        .post("/wallets/me/topups")
        .set(auth(customer))
        .send({ amountEGP: amount, method: "CARD" })
        .expect(201);
    return customer;
}

test("inquiry returns bill amount, fixed fee and total; inquiry is persisted", async () => {
    const customer = await fundedCustomer();

    const inquiry = await request(app)
        .post("/inquiries")
        .set(auth(customer))
        .send({ serviceId: ELECTRO_SERVICE_ID, input: { meter_number: "123456789" } })
        .expect(201);

    assert.equal(inquiry.body.billAmountEGP, "350.00");
    assert.equal(inquiry.body.serviceFeeEGP, "2.50");
    assert.equal(inquiry.body.totalAmountEGP, "352.50");

    const saved = await testPool.query("SELECT count(*)::int AS n FROM bill_inquiry");
    assert.equal(saved.rows[0].n, 1);
});

test("pay completes via ElectroCo: hold captured, ledger + events + audit written", async () => {
    const customer = await fundedCustomer("1000.00");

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
    assert.match(payment.body.paymentReference, /^PAY-/);

    const balance = await request(app).get("/wallets/me/balance").set(auth(customer)).expect(200);
    assert.equal(balance.body.availableEGP, "647.50");
    assert.equal(balance.body.heldEGP, "0.00");

    const ledger = await testPool.query(
        "SELECT entry_type, amount FROM ledger_entry ORDER BY created_at, entry_id"
    );
    assert.deepEqual(
        ledger.rows.map((r) => [r.entry_type, Number(r.amount)]),
        [["TOP_UP", 1000], ["HOLD", -352.5], ["CAPTURE", -352.5]]
    );

    const events = await testPool.query(
        "SELECT new_status FROM payment_event ORDER BY occurred_at, " +
        "CASE new_status WHEN 'INITIATED' THEN 0 WHEN 'FUNDS_HELD' THEN 1 " +
        "WHEN 'SENT_TO_BILLER' THEN 2 WHEN 'UNKNOWN' THEN 3 WHEN 'COMPLETED' THEN 4 " +
        "WHEN 'FAILED' THEN 4 WHEN 'REJECTED' THEN 4 WHEN 'REFUNDED' THEN 5 ELSE 6 END, event_id"
    );
    assert.deepEqual(
        events.rows.map((r) => r.new_status),
        ["INITIATED", "FUNDS_HELD", "SENT_TO_BILLER", "COMPLETED"]
    );

    const audit = await testPool.query("SELECT count(*)::int AS n FROM audit_log WHERE action LIKE 'PAYMENT_%'");
    assert.ok(audit.rows[0].n >= 4);
});

test("agent-assisted completion credits 40% commission to the agent wallet", async () => {
    // Register the agent first: fundedCustomer's internal register() call
    // would reuse sequence numbers otherwise.
    const agent = await register("AGENT");
    const customer = await fundedCustomer("1000.00");

    const inquiry = await request(app)
        .post("/inquiries")
        .set(auth(agent))
        .send({
            customerAccountId: customer.account.accountId,
            serviceId: ELECTRO_SERVICE_ID,
            input: { meter_number: "123456789" }
        })
        .expect(201);

    const payment = await request(app)
        .post("/payments")
        .set(auth(agent))
        .set("Idempotency-Key", crypto.randomUUID())
        .send({ inquiryId: inquiry.body.inquiryId })
        .expect(201);
    assert.equal(payment.body.status, "COMPLETED");

    const agentBalance = await request(app).get("/wallets/me/balance").set(auth(agent)).expect(200);
    assert.equal(agentBalance.body.availableEGP, "1.00"); // 40% of 2.50

    const commission = await testPool.query("SELECT amount, status FROM commission");
    assert.equal(commission.rows.length, 1);
    assert.equal(Number(commission.rows[0].amount), 1);
    assert.equal(commission.rows[0].status, "CREDITED");
});

test("insufficient funds rejects the payment without holding money", async () => {
    const customer = await fundedCustomer("100.00");

    const inquiry = await request(app)
        .post("/inquiries")
        .set(auth(customer))
        .send({ serviceId: ELECTRO_SERVICE_ID, input: { meter_number: "123456789" } })
        .expect(201);

    await request(app)
        .post("/payments")
        .set(auth(customer))
        .set("Idempotency-Key", crypto.randomUUID())
        .send({ inquiryId: inquiry.body.inquiryId })
        .expect(422);

    const balance = await request(app).get("/wallets/me/balance").set(auth(customer)).expect(200);
    assert.equal(balance.body.availableEGP, "100.00");
    assert.equal(balance.body.heldEGP, "0.00");
});

test("pay requires authentication and an Idempotency-Key", async () => {
    const customer = await fundedCustomer();

    const inquiry = await request(app)
        .post("/inquiries")
        .set(auth(customer))
        .send({ serviceId: ELECTRO_SERVICE_ID, input: { meter_number: "123456789" } })
        .expect(201);

    await request(app)
        .post("/payments")
        .set(auth(customer))
        .send({ inquiryId: inquiry.body.inquiryId })
        .expect(400);

    await request(app)
        .post("/payments")
        .set("Idempotency-Key", crypto.randomUUID())
        .send({ inquiryId: inquiry.body.inquiryId })
        .expect(401);
});

test("support can trace payment history; customers cannot", async () => {
    const customer = await fundedCustomer();
    const support = await register("SUPPORT_EMPLOYEE");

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

    await request(app)
        .get(`/payments/${payment.body.paymentReference}/history`)
        .set(auth(customer))
        .expect(403);

    const history = await request(app)
        .get(`/payments/${payment.body.paymentReference}/history`)
        .set(auth(support))
        .expect(200);
    assert.equal(history.body.payment.paymentReference, payment.body.paymentReference);
    assert.ok(history.body.events.length >= 4);
    assert.equal(history.body.events.at(-1).newStatus, "COMPLETED");
});
