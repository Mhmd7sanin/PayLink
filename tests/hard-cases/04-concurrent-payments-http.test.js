// Hard case #4 (brief §2.7), HTTP level: two concurrent payments from the
// same wallet where the balance covers only one -> exactly one completes,
// the other is rejected (422 INSUFFICIENT_FUNDS), and the balance never
// goes negative. Complements 04-concurrent-wallet-holds.test.js, which
// proves the same invariant at the wallet-service (holdFunds) level.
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

async function register(role = "CUSTOMER") {
    sequence += 1;
    const response = await request(app)
        .post("/auth/register")
        .send({
            fullName: `Hard Case 4 Payer ${sequence}`,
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

async function fundedCustomer(amount) {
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

function payRequest(customer, inquiryId) {
    return request(app)
        .post("/payments")
        .set(auth(customer))
        .set("Idempotency-Key", crypto.randomUUID())
        .send({ inquiryId });
}

test("Hard Case #4 (HTTP): two concurrent payments, balance covers one -> one COMPLETED, other REJECTED, balance never negative", async () => {
    // Each payment totals 352.50 (350.00 bill + 2.50 fee); 400.00 covers one.
    const customer = await fundedCustomer("400.00");
    const firstInquiry = await electroInquiry(customer);
    const secondInquiry = await electroInquiry(customer);

    const [a, b] = await Promise.all([
        payRequest(customer, firstInquiry.inquiryId),
        payRequest(customer, secondInquiry.inquiryId)
    ]);

    assert.deepEqual([a.status, b.status].sort(), [201, 422]);

    const completed = a.status === 201 ? a : b;
    const rejected = a.status === 422 ? a : b;
    assert.equal(completed.body.status, "COMPLETED");
    assert.equal(rejected.body.error.code, "INSUFFICIENT_FUNDS");

    const payments = await testPool.query(
        "SELECT status FROM payment WHERE customer_account_id = $1",
        [customer.account.accountId]
    );
    assert.equal(payments.rows.filter((r) => r.status === "COMPLETED").length, 1);

    const holds = await testPool.query(
        "SELECT count(*)::int AS n FROM ledger_entry WHERE entry_type = 'HOLD'"
    );
    assert.equal(holds.rows[0].n, 1, "only the winning payment may hold funds");

    const balance = await request(app).get("/wallets/me/balance").set(auth(customer)).expect(200);
    assert.equal(balance.body.availableEGP, "47.50"); // 400.00 - 352.50, never negative
    assert.equal(balance.body.heldEGP, "0.00");
});
