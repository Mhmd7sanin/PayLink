// Hard case #1 (brief §2.7): the same payment sent twice must charge the
// wallet once, and the second request must return the first result.
// Covered at the HTTP layer with the same Idempotency-Key, sequentially
// and concurrently (the concurrent path races the unique
// (customer, idempotency_key) constraint in Tx 1).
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

const ELECTRO_SERVICE_ID = "20000000-0000-4000-8000-000000000001";

let app;
let testPool;
let sequence = 0;
let electroPayCalls = 0;

function fakeAdapters() {
    return {
        ELECTROCO: {
            inquire: async () => ({ billAmountEGP: "350.00" }),
            pay: async () => {
                electroPayCalls += 1;
                return { outcome: "SUCCEEDED", billerReference: "EC-FAKE-001" };
            },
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
    electroPayCalls = 0;
});

async function register(role = "CUSTOMER") {
    sequence += 1;
    const response = await request(app)
        .post("/auth/register")
        .send({
            fullName: `Hard Case 1 Payer ${sequence}`,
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

async function electroInquiry(customer) {
    const inquiry = await request(app)
        .post("/inquiries")
        .set(auth(customer))
        .send({ serviceId: ELECTRO_SERVICE_ID, input: { meter_number: "123456789" } })
        .expect(201);
    return inquiry.body;
}

function payRequest(customer, inquiryId, idempotencyKey) {
    return request(app)
        .post("/payments")
        .set(auth(customer))
        .set("Idempotency-Key", idempotencyKey)
        .send({ inquiryId });
}

test("Hard Case #1: sending the same payment twice returns the first result and charges once", async () => {
    const customer = await fundedCustomer("1000.00");
    const inquiry = await electroInquiry(customer);
    const idempotencyKey = crypto.randomUUID();

    const first = await payRequest(customer, inquiry.inquiryId, idempotencyKey).expect(201);
    assert.equal(first.body.status, "COMPLETED");

    // Identical retry (same inquiry + same Idempotency-Key): HTTP 200 with
    // the original payment, no new payment row, no second biller call.
    const second = await payRequest(customer, inquiry.inquiryId, idempotencyKey).expect(200);
    assert.equal(second.body.paymentId, first.body.paymentId);
    assert.equal(second.body.paymentReference, first.body.paymentReference);
    assert.equal(second.body.status, "COMPLETED");
    assert.equal(second.body.billerReference, first.body.billerReference);
    assert.equal(second.body.totalAmountEGP, first.body.totalAmountEGP);

    assert.equal(electroPayCalls, 1, "biller must be called exactly once");

    const payments = await testPool.query(
        "SELECT status FROM payment WHERE customer_account_id = $1",
        [customer.account.accountId]
    );
    assert.equal(payments.rows.length, 1);
    assert.equal(payments.rows[0].status, "COMPLETED");

    const ledger = await testPool.query(
        "SELECT entry_type, amount FROM ledger_entry WHERE payment_id = $1",
        [first.body.paymentId]
    );
    assert.deepEqual(
        ledger.rows.map((r) => [r.entry_type, Number(r.amount)]).sort(),
        [["CAPTURE", -352.5], ["HOLD", -352.5]]
    );

    const balance = await request(app).get("/wallets/me/balance").set(auth(customer)).expect(200);
    assert.equal(balance.body.availableEGP, "647.50");
    assert.equal(balance.body.heldEGP, "0.00");
});

test("Hard Case #1: two concurrent identical payments still execute exactly once", async () => {
    const customer = await fundedCustomer("1000.00");
    const inquiry = await electroInquiry(customer);
    const idempotencyKey = crypto.randomUUID();

    const [a, b] = await Promise.all([
        payRequest(customer, inquiry.inquiryId, idempotencyKey),
        payRequest(customer, inquiry.inquiryId, idempotencyKey)
    ]);

    // One request creates the payment (201); the racing duplicate replays
    // the winner (200, the unique-constraint catch in pay.service).
    assert.deepEqual([a.status, b.status].sort(), [200, 201]);
    assert.equal(a.body.paymentId, b.body.paymentId);
    assert.equal(a.body.paymentReference, b.body.paymentReference);
    assert.equal(electroPayCalls, 1, "biller must be called exactly once");

    const payments = await testPool.query(
        "SELECT status FROM payment WHERE customer_account_id = $1",
        [customer.account.accountId]
    );
    assert.equal(payments.rows.length, 1);
    assert.equal(payments.rows[0].status, "COMPLETED");

    const captures = await testPool.query(
        "SELECT count(*)::int AS n FROM ledger_entry WHERE entry_type = 'CAPTURE'"
    );
    assert.equal(captures.rows[0].n, 1);

    const balance = await request(app).get("/wallets/me/balance").set(auth(customer)).expect(200);
    assert.equal(balance.body.availableEGP, "647.50");
    assert.equal(balance.body.heldEGP, "0.00");
});
