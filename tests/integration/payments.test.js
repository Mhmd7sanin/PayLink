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

test("owner customer and support can trace payment history; other customers cannot", async () => {
    const customer = await fundedCustomer();
    const otherCustomer = await register("CUSTOMER");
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

    // The owning customer sees their own timeline (pay/history pages).
    const ownerHistory = await request(app)
        .get(`/payments/${payment.body.paymentReference}/history`)
        .set(auth(customer))
        .expect(200);
    assert.equal(ownerHistory.body.payment.paymentReference, payment.body.paymentReference);
    assert.ok(ownerHistory.body.events.length >= 4);

    // A different customer must not see someone else's payment timeline.
    await request(app)
        .get(`/payments/${payment.body.paymentReference}/history`)
        .set(auth(otherCustomer))
        .expect(403);

    const history = await request(app)
        .get(`/payments/${payment.body.paymentReference}/history`)
        .set(auth(support))
        .expect(200);
    assert.equal(history.body.payment.paymentReference, payment.body.paymentReference);
    assert.ok(history.body.events.length >= 4);
    assert.equal(history.body.events.at(-1).newStatus, "COMPLETED");
});

// ---- Fraud integration (real Fraud service via the payments adapter) ----

const TOPUP_SERVICE_ID = "20000000-0000-4000-8000-000000000003";
const SEEDED_POLICY_ID = "90000000-0000-4000-8000-000000000001";

async function walletIdFor(accountId) {
    const row = await testPool.query("SELECT wallet_id FROM wallet WHERE account_id = $1", [accountId]);
    return row.rows[0].wallet_id;
}

// Seeds prior payment rows directly (distinct payment_ids/references) so
// metric windows are deterministic without sleeping.
async function seedPriorPayments(customerAccountId, walletId, rows) {
    const ids = [];
    for (const row of rows) {
        const total = (Number(row.amount) + 2.5).toFixed(2);
        const inserted = await testPool.query(
            `INSERT INTO payment
                 (customer_account_id, wallet_id, service_id, payment_reference,
                  bill_amount, service_fee, total_amount, status, created_at)
             VALUES ($1, $2, $3, $4, $5, '2.50', $6, $7, $8)
             RETURNING payment_id`,
            [
                customerAccountId,
                walletId,
                ELECTRO_SERVICE_ID,
                `PAY-SEED-${crypto.randomUUID().slice(0, 8)}`,
                row.amount,
                total,
                row.status,
                row.createdAt || new Date()
            ]
        );
        ids.push(inserted.rows[0].payment_id);
    }
    return ids;
}

async function electroInquiry(customer) {
    const inquiry = await request(app)
        .post("/inquiries")
        .set(auth(customer))
        .send({ serviceId: ELECTRO_SERVICE_ID, input: { meter_number: "123456789" } })
        .expect(201);
    return inquiry.body;
}

async function topupInquiry(customer, amountEGP) {
    const inquiry = await request(app)
        .post("/inquiries")
        .set(auth(customer))
        .send({
            serviceId: TOPUP_SERVICE_ID,
            input: { phone_number: "01000000000" },
            amountEGP
        })
        .expect(201);
    return inquiry.body;
}

function payRequest(customer, inquiryId, idempotencyKey = crypto.randomUUID()) {
    return request(app)
        .post("/payments")
        .set(auth(customer))
        .set("Idempotency-Key", idempotencyKey)
        .send({ inquiryId });
}

async function paymentsFor(accountId) {
    const result = await testPool.query(
        "SELECT payment_id, payment_reference, status, limit_policy_id FROM payment WHERE customer_account_id = $1 ORDER BY created_at, payment_id",
        [accountId]
    );
    return result.rows;
}

test("repository daily metric: eligible statuses, Africa/Cairo day, excludes current", async () => {
    const repository = require("../../src/modules/payments/payments.repository");
    const customer = await fundedCustomer("100000.00");
    const accountId = customer.account.accountId;
    const walletId = await walletIdFor(accountId);

    // 10:00Z == 12:00 Africa/Cairo; the Cairo day starts 22:00Z the day before.
    const now = new Date("2026-12-10T10:00:00.000Z");
    const ids = await seedPriorPayments(accountId, walletId, [
        { amount: "100.00", status: "FUNDS_HELD", createdAt: new Date("2026-12-09T22:00:00.000Z") },
        { amount: "200.00", status: "SENT_TO_BILLER", createdAt: now },
        { amount: "400.00", status: "COMPLETED", createdAt: now },
        { amount: "800.00", status: "UNKNOWN", createdAt: now },
        { amount: "1600.00", status: "INITIATED", createdAt: now },
        { amount: "3200.00", status: "REJECTED", createdAt: now },
        { amount: "6400.00", status: "FAILED", createdAt: now },
        { amount: "12800.00", status: "REFUNDED", createdAt: now },
        { amount: "9999.00", status: "COMPLETED", createdAt: new Date("2026-12-09T21:59:59.000Z") },
        { amount: "7777.00", status: "COMPLETED", createdAt: now }
    ]);

    const daily = await repository.getDailyPaidBillAmount(testPool, {
        customerAccountId: accountId,
        currentPaymentId: ids.at(-1),
        now
    });

    assert.equal(daily, "1500.00");
});

test("repository velocity metric: window boundaries, all statuses, current excluded", async () => {
    const repository = require("../../src/modules/payments/payments.repository");
    const customer = await fundedCustomer("100000.00");
    const accountId = customer.account.accountId;
    const walletId = await walletIdFor(accountId);

    const now = new Date("2026-12-10T10:00:00.000Z");
    const ids = await seedPriorPayments(accountId, walletId, [
        { amount: "10.00", status: "COMPLETED", createdAt: new Date(now.getTime() - 59000) },
        { amount: "10.00", status: "REJECTED", createdAt: now },
        { amount: "10.00", status: "COMPLETED", createdAt: new Date(now.getTime() - 60000) },
        { amount: "10.00", status: "COMPLETED", createdAt: new Date(now.getTime() - 61000) },
        { amount: "10.00", status: "COMPLETED", createdAt: new Date(now.getTime() + 10000) },
        { amount: "10.00", status: "COMPLETED", createdAt: now }
    ]);

    const prior = await repository.countPaymentAttemptsInWindow(testPool, {
        customerAccountId: accountId,
        currentPaymentId: ids.at(-1),
        now,
        windowSeconds: 60
    });

    assert.equal(prior, 2);
    assert.equal(Number.isSafeInteger(prior), true);
});

test("customer payment advisory lock acquires inside a transaction", async () => {
    const repository = require("../../src/modules/payments/payments.repository");
    const customer = await fundedCustomer();
    const client = await testPool.connect();

    try {
        await client.query("BEGIN");
        await repository.acquireCustomerPaymentLock(client, customer.account.accountId);
        await client.query("COMMIT");
    } finally {
        client.release();
    }
});

test("blocked account: 403 ACCOUNT_BLOCKED at the door, no payment or hold, and unblocking restores access", async () => {
    const customer = await fundedCustomer("1000.00");
    const accountId = customer.account.accountId;
    const admin = await register("ADMIN");
    const inquiry = await electroInquiry(customer);
    await testPool.query("UPDATE account SET account_status = 'BLOCKED' WHERE account_id = $1", [accountId]);

    // Even a token issued before the block is refused on the next request.
    const payment = await payRequest(customer, inquiry.inquiryId).expect(403);
    assert.equal(payment.body.error.code, "ACCOUNT_BLOCKED");
    assert.match(payment.body.error.message, /support/i);

    assert.equal((await paymentsFor(accountId)).length, 0, "nothing persisted while blocked");
    const holds = await testPool.query("SELECT count(*)::int AS n FROM ledger_entry WHERE entry_type = 'HOLD'");
    assert.equal(holds.rows[0].n, 0);

    // Unblocked by support, the same session can pay again.
    await request(app)
        .post(`/accounts/${accountId}/unblock`)
        .set(auth(admin))
        .send({})
        .expect(200);
    const retry = await payRequest(customer, inquiry.inquiryId).expect(201);
    assert.equal(retry.body.status, "COMPLETED");
});

test("fraud single-payment minimum and maximum rejections are persisted", async () => {
    const below = await fundedCustomer("1000.00");
    const belowInquiry = await topupInquiry(below, "4.99");
    const belowResponse = await payRequest(below, belowInquiry.inquiryId).expect(422);
    assert.equal(belowResponse.body.error.code, "BELOW_MINIMUM_SINGLE_PAYMENT");
    assert.equal((await paymentsFor(below.account.accountId)).at(-1).status, "REJECTED");

    const above = await fundedCustomer("50000.00");
    const aboveInquiry = await topupInquiry(above, "10000.01");
    const aboveResponse = await payRequest(above, aboveInquiry.inquiryId).expect(422);
    assert.equal(aboveResponse.body.error.code, "ABOVE_MAXIMUM_SINGLE_PAYMENT");
    assert.equal((await paymentsFor(above.account.accountId)).at(-1).status, "REJECTED");
});

test("fraud daily limit: exactly at the limit passes, one piastre over is persisted as REJECTED", async () => {
    const atLimit = await fundedCustomer("100000.00");
    await seedPriorPayments(atLimit.account.accountId, await walletIdFor(atLimit.account.accountId), [
        { amount: "4650.00", status: "COMPLETED" }
    ]);
    const atInquiry = await electroInquiry(atLimit);
    const atResponse = await payRequest(atLimit, atInquiry.inquiryId).expect(201);
    assert.equal(atResponse.body.status, "COMPLETED");
    assert.equal((await paymentsFor(atLimit.account.accountId)).at(-1).limit_policy_id, SEEDED_POLICY_ID);

    const over = await fundedCustomer("100000.00");
    await seedPriorPayments(over.account.accountId, await walletIdFor(over.account.accountId), [
        { amount: "4650.01", status: "COMPLETED" }
    ]);
    const overInquiry = await electroInquiry(over);
    const overResponse = await payRequest(over, overInquiry.inquiryId).expect(422);
    assert.equal(overResponse.body.error.code, "DAILY_LIMIT_EXCEEDED");
    assert.equal((await paymentsFor(over.account.accountId)).at(-1).status, "REJECTED");
});

test("fraud velocity: fifth attempt passes, sixth is rejected, blocked, replay-safe, then expires", async () => {
    const customer = await fundedCustomer("100000.00");
    const accountId = customer.account.accountId;
    const walletId = await walletIdFor(accountId);

    // Fifth attempt (4 prior + current) is allowed.
    await seedPriorPayments(accountId, walletId, [
        { amount: "10.00", status: "COMPLETED" },
        { amount: "10.00", status: "COMPLETED" },
        { amount: "10.00", status: "COMPLETED" },
        { amount: "10.00", status: "COMPLETED" }
    ]);
    const fifthInquiry = await electroInquiry(customer);
    const fifth = await payRequest(customer, fifthInquiry.inquiryId).expect(201);
    assert.equal(fifth.body.status, "COMPLETED");

    // Sixth attempt (5 prior + current) exceeds maxPaymentsInWindow=5.
    const sixthInquiry = await electroInquiry(customer);
    const sixthKey = crypto.randomUUID();
    const beforeSixthCount = (await paymentsFor(accountId)).length;
    const sixth = await payRequest(customer, sixthInquiry.inquiryId, sixthKey).expect(422);
    assert.equal(sixth.body.error.code, "VELOCITY_LIMIT_EXCEEDED");

    const afterSixth = await paymentsFor(accountId);
    assert.equal(afterSixth.length, beforeSixthCount + 1);
    const rejected = afterSixth.at(-1);
    assert.equal(rejected.status, "REJECTED");

    const accountRow = await testPool.query(
        "SELECT account_status, blocked_until FROM account WHERE account_id = $1",
        [accountId]
    );
    assert.equal(accountRow.rows[0].account_status, "ACTIVE");
    const blockedUntil = new Date(accountRow.rows[0].blocked_until);
    const minutesAhead = (blockedUntil.getTime() - Date.now()) / 60000;
    assert.ok(minutesAhead > 9 && minutesAhead < 11, `blocked_until ~10m ahead, got ${minutesAhead}m`);

    const blockAudit = await testPool.query(
        "SELECT actor_account_id FROM audit_log WHERE action = 'ACCOUNT_TEMPORARILY_BLOCKED' AND payment_id = $1",
        [rejected.payment_id]
    );
    assert.equal(blockAudit.rows.length, 1);
    assert.equal(blockAudit.rows[0].actor_account_id, null);

    // Idempotent replay of the rejected attempt: same payment, no new attempt.
    const replay = await payRequest(customer, sixthInquiry.inquiryId, sixthKey).expect(200);
    assert.equal(replay.body.status, "REJECTED");
    assert.equal(replay.body.paymentId, rejected.payment_id);
    assert.equal((await paymentsFor(accountId)).length, afterSixth.length);

    // Next attempt while the temporary block is active -> ACCOUNT_BLOCKED.
    const seventhInquiry = await electroInquiry(customer);
    const seventh = await payRequest(customer, seventhInquiry.inquiryId).expect(422);
    assert.equal(seventh.body.error.code, "ACCOUNT_BLOCKED");

    // After expiry (and attempts aged out of the window) payment succeeds again.
    await testPool.query("UPDATE account SET blocked_until = now() - interval '1 second' WHERE account_id = $1", [accountId]);
    await testPool.query("UPDATE payment SET created_at = now() - interval '120 seconds' WHERE customer_account_id = $1", [accountId]);
    const afterExpiryInquiry = await electroInquiry(customer);
    const afterExpiry = await payRequest(customer, afterExpiryInquiry.inquiryId).expect(201);
    assert.equal(afterExpiry.body.status, "COMPLETED");
});

test("concurrent attempts from one customer cannot bypass velocity limits", async () => {
    const customer = await fundedCustomer("100000.00");
    const accountId = customer.account.accountId;

    const inquiries = [];
    for (let i = 0; i < 7; i += 1) {
        inquiries.push(await electroInquiry(customer));
    }

    const results = await Promise.all(
        inquiries.map((inquiry) => payRequest(customer, inquiry.inquiryId))
    );

    const succeeded = results.filter((r) => r.status === 201);
    const rejected = results.filter((r) => r.status === 422);
    assert.equal(succeeded.length, 5);
    assert.equal(rejected.length, 2);
    assert.deepEqual(
        rejected.map((r) => r.body.error.code).sort(),
        ["ACCOUNT_BLOCKED", "VELOCITY_LIMIT_EXCEEDED"]
    );

    const rows = await paymentsFor(accountId);
    assert.equal(rows.length, 7);
    assert.equal(rows.filter((r) => r.status === "COMPLETED").length, 5);
    assert.equal(rows.filter((r) => r.status === "REJECTED").length, 2);

    const balance = await request(app).get("/wallets/me/balance").set(auth(customer)).expect(200);
    assert.equal(balance.body.availableEGP, "98237.50"); // 100000 - 5 * 352.50
    assert.equal(balance.body.heldEGP, "0.00");
});

test("a service under a biller with no deployed adapter fails clearly with 502 BILLER_NOT_CONFIGURED", async () => {
    const admin = await register("ADMIN");
    const customer = await fundedCustomer("1000.00");

    // Catalog rows exist (admin console can add them), but no adapter is
    // registered for the code: a configuration gap, never a generic 500.
    const code = `NOADAPTER${String(Date.now()).slice(-6)}`;
    const biller = await request(app)
        .post("/billers")
        .set(auth(admin))
        .send({ billerCode: code, name: "No Adapter Biller" })
        .expect(201);
    const service = await request(app)
        .post("/services")
        .set(auth(admin))
        .send({ billerId: biller.body.billerId, name: "Unpayable service", category: "WATER" })
        .expect(201);

    try {
        const inquiry = await request(app)
            .post("/inquiries")
            .set(auth(customer))
            .send({ serviceId: service.body.serviceId, input: {} });

        assert.equal(inquiry.status, 502);
        assert.equal(inquiry.body.error.code, "BILLER_NOT_CONFIGURED");
        assert.match(inquiry.body.error.message, /integrations/);
    } finally {
        // Catalog rows persist between runs: remove what this test created.
        await testPool.query("DELETE FROM biller WHERE biller_id = $1", [biller.body.billerId]);
    }
});

test("payable services list only fully configured services (adapter + fee rule)", async () => {
    const customer = await fundedCustomer("1000.00");
    const admin = await register("ADMIN");
    const ELECTRO_BILLER_ID = "10000000-0000-4000-8000-000000000001";
    const stamp = String(Date.now()).slice(-6);

    const initial = await request(app).get("/payable-services").set(auth(customer)).expect(200);
    assert.ok(initial.body.some((s) => s.billerCode === "ELECTROCO" && Array.isArray(s.inputFields)));

    // A new service under a biller with an adapter, but with no fee rule: hidden.
    const service = await request(app)
        .post("/services")
        .set(auth(admin))
        .send({ billerId: ELECTRO_BILLER_ID, name: `Payable check ${stamp}`, category: "ELECTRICITY" })
        .expect(201);
    let list = await request(app).get("/payable-services").set(auth(customer)).expect(200);
    assert.equal(list.body.some((s) => s.serviceId === service.body.serviceId), false);

    // Give it an effective fee rule: it becomes payable.
    await request(app)
        .post("/admin/fee-rules")
        .set(auth(admin))
        .send({ serviceId: service.body.serviceId, calculationType: "FIXED", fixedAmountEGP: "2.50" })
        .expect(201);
    list = await request(app).get("/payable-services").set(auth(customer)).expect(200);
    assert.equal(list.body.some((s) => s.serviceId === service.body.serviceId), true);

    // A biller with no deployed adapter is never payable, even with a fee rule.
    const biller = await request(app)
        .post("/billers")
        .set(auth(admin))
        .send({ billerCode: `NOADP${stamp}`, name: "No Adapter Again" })
        .expect(201);
    const orphan = await request(app)
        .post("/services")
        .set(auth(admin))
        .send({ billerId: biller.body.billerId, name: `Orphan ${stamp}`, category: "WATER" })
        .expect(201);
    await request(app)
        .post("/admin/fee-rules")
        .set(auth(admin))
        .send({ serviceId: orphan.body.serviceId, calculationType: "FIXED", fixedAmountEGP: "1.00" })
        .expect(201);
    list = await request(app).get("/payable-services").set(auth(customer)).expect(200);
    assert.equal(list.body.some((s) => s.serviceId === orphan.body.serviceId), false);

    await request(app).get("/payable-services").expect(401);

    // Catalog rows persist between runs: remove what this test created.
    await testPool.query("DELETE FROM service WHERE service_id = $1", [service.body.serviceId]);
    await testPool.query("DELETE FROM biller WHERE biller_id = $1", [biller.body.billerId]);
});
