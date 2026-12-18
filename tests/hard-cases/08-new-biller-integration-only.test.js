// Hard case #8 (brief §2.7): adding a new biller must touch only the
// integrations layer + configuration - never Payments, Catalog, Fees or
// Fraud code. This test proves both halves of that statement:
//   1. the factory seam: every registered biller code resolves to an
//      adapter exposing the shared inquire/pay/queryStatus contract,
//      and registration is the single Map in integrations/index.js
//      (an unregistered code fails there, nowhere downstream);
//   2. the runtime seam: a brand-new biller created at runtime through
//      the Catalog admin API (+ its fee-rule config row) pays end to
//      end through the unmodified Payments module, needing only a new
//      adapter object injected under its biller code.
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

const { getAdapter } = require("../../src/modules/integrations");
const { createPaymentsRouter } = require("../../src/modules/payments");
const { createAccountsRouter } = require("../../src/modules/accounts");
const { createCatalogRouter } = require("../../src/modules/catalog");
const { createFeesRouter } = require("../../src/modules/fees");
const appPool = require("../../src/db/pool");
const { createTestPool, resetTestDb } = require("../support/testDb");

// Catalog rows survive resetTestDb (only mutable tables are truncated),
// so the runtime-created biller code must be unique per test run.
const NEW_BILLER_CODE = `NEWBILLER${String(Date.now()).slice(-6)}`;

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
        },
        // The entire "new integration" for hard case #8: one adapter
        // object implementing the shared contract. In production this
        // lives in src/modules/integrations/<newbiller>/ and is added
        // to the factory Map; Payments never learns the code exists.
        [NEW_BILLER_CODE]: {
            inquire: async () => ({ billAmountEGP: "200.00" }),
            pay: async () => ({ outcome: "SUCCEEDED", billerReference: "NB-000001" }),
            queryStatus: async () => ({ outcome: "SUCCEEDED", billerReference: "NB-000001" })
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
            fullName: `Hard Case 8 User ${sequence}`,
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

test("Hard Case #8: the factory resolves every registered biller to the shared adapter contract and rejects unknown codes in one place", () => {
    for (const billerCode of ["ELECTROCO", "AQUACO", "TOPUPNET"]) {
        const adapter = getAdapter(billerCode);
        assert.equal(typeof adapter.inquire, "function", `${billerCode}.inquire`);
        assert.equal(typeof adapter.pay, "function", `${billerCode}.pay`);
        assert.equal(typeof adapter.queryStatus, "function", `${billerCode}.queryStatus`);
    }

    // Adding a biller = adding one entry to this registry (plus its
    // adapter folder and config). Until registered, the factory is the
    // only place that rejects the code - safely, even for names that
    // collide with Object.prototype members.
    assert.throws(
        () => getAdapter(NEW_BILLER_CODE),
        new RegExp(`No adapter registered for biller code: ${NEW_BILLER_CODE}`)
    );
    assert.throws(() => getAdapter("constructor"), /No adapter registered for biller code: constructor/);
});

test("Hard Case #8: a new biller created only via Catalog + fee config pays end to end through unmodified Payments", async () => {
    const admin = await register("ADMIN");
    const customer = await register("CUSTOMER");

    await request(app)
        .post("/wallets/me/topups")
        .set(auth(customer))
        .send({ amountEGP: "1000.00", method: "CARD" })
        .expect(201);

    // Configuration only: biller + service rows via the Catalog admin
    // API (the same calls an operator makes), no code changes anywhere.
    const biller = await request(app)
        .post("/billers")
        .set(auth(admin))
        .send({ billerCode: NEW_BILLER_CODE, name: "New Biller One" })
        .expect(201);

    const service = await request(app)
        .post("/services")
        .set(auth(admin))
        .send({
            billerId: biller.body.billerId,
            name: "New electricity bills",
            category: "ELECTRICITY",
            description: "Hard case #8 fourth biller",
            inputFields: [
                { fieldKey: "meter_number", fieldName: "Meter number", dataType: "TEXT", isRequired: true, displayOrder: 1 }
            ]
        })
        .expect(201);

    // Its fee rule is configuration data (seed-style row), not code.
    await testPool.query(
        "INSERT INTO fee_rule (rule_id, service_id, calculation_type, fixed_amount, percentage, minimum_fee, effective_from, is_active) " +
        "VALUES ($1, $2, 'FIXED', 2.50, NULL, NULL, '2026-01-01T00:00:00Z', TRUE)",
        [crypto.randomUUID(), service.body.serviceId]
    );

    const inquiry = await request(app)
        .post("/inquiries")
        .set(auth(customer))
        .send({ serviceId: service.body.serviceId, input: { meter_number: "998877665" } })
        .expect(201);
    assert.equal(inquiry.body.billAmountEGP, "200.00");
    assert.equal(inquiry.body.serviceFeeEGP, "2.50");
    assert.equal(inquiry.body.totalAmountEGP, "202.50");
    assert.equal(inquiry.body.billerCode, NEW_BILLER_CODE);

    const payment = await request(app)
        .post("/payments")
        .set(auth(customer))
        .set("Idempotency-Key", crypto.randomUUID())
        .send({ inquiryId: inquiry.body.inquiryId })
        .expect(201);
    assert.equal(payment.body.status, "COMPLETED");
    assert.equal(payment.body.billerReference, "NB-000001");

    const balance = await request(app).get("/wallets/me/balance").set(auth(customer)).expect(200);
    assert.equal(balance.body.availableEGP, "797.50");
    assert.equal(balance.body.heldEGP, "0.00");

    // Catalog rows persist between runs: remove what this test created.
    await testPool.query("DELETE FROM biller WHERE biller_id = $1", [biller.body.billerId]);
});
