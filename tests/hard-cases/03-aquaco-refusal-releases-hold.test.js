// Hard case #3 (brief §2.7): AquaCo refusing a payment must fail the
// payment, release the held money back to the wallet, and notify the
// customer by SMS with a clear reason. Uses the real AquaCo adapter
// against the real AquaCo mock in refuse mode over HTTP, then feeds the
// resulting PaymentFailed event through the real notifications handler.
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

const { createAquacoMockApp } = require("../../mocks/aquaco/app");
const { createAquacoAdapter } = require("../../src/modules/integrations/aquaco/adapter");
const { createPaymentsRouter } = require("../../src/modules/payments");
const { createAccountsRouter, getAccountById } = require("../../src/modules/accounts");
const { createCatalogRouter } = require("../../src/modules/catalog");
const { createFeesRouter } = require("../../src/modules/fees");
const { createNotificationsRepository } = require("../../services/notifications-worker/repository");
const { handlePaymentEvent } = require("../../services/notifications-worker/handler");
const { createLogSenders } = require("../../services/notifications-worker/senders");
const appPool = require("../../src/db/pool");
const { createTestPool, resetTestDb } = require("../support/testDb");

const AQUA_SERVICE_ID = "20000000-0000-4000-8000-000000000002";

let app;
let testPool;
let sequence = 0;
let aquaMockServer;

function createHardCaseApp(aquacoAdapter) {
    const testApp = express();
    testApp.use(express.json());
    testApp.use(createAccountsRouter());
    testApp.use(createCatalogRouter());
    testApp.use(createFeesRouter());
    testApp.use(createPaymentsRouter({ adapters: { AQUACO: aquacoAdapter } }));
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

    const mockApp = createAquacoMockApp({ mode: "refuse", delayMs: 0 });
    aquaMockServer = mockApp.listen(0, "127.0.0.1");
    await new Promise((resolve) => aquaMockServer.on("listening", resolve));
    const { port } = aquaMockServer.address();

    const aquacoAdapter = createAquacoAdapter({
        baseUrl: `http://127.0.0.1:${port}`,
        timeoutMs: 1000
    });

    app = createHardCaseApp(aquacoAdapter);
});

after(async () => {
    const { closePublisher } = require("../../src/modules/payments/publisher");
    await closePublisher();
    if (aquaMockServer) {
        aquaMockServer.closeAllConnections?.();
        await new Promise((resolve) => aquaMockServer.close(resolve));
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

test("Hard Case #3: AquaCo refusal -> FAILED then REFUNDED, hold released in full, SMS carries the clear reason", async () => {
    sequence += 1;
    const registration = await request(app)
        .post("/auth/register")
        .send({
            fullName: `Hard Case 3 Payer ${sequence}`,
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
        .send({ serviceId: AQUA_SERVICE_ID, input: { meter_number: "M-1001" } })
        .expect(201);
    assert.equal(inquiry.body.billAmountEGP, "350.00");
    assert.equal(inquiry.body.totalAmountEGP, "352.50");

    const payment = await request(app)
        .post("/payments")
        .set(auth(customer))
        .set("Idempotency-Key", crypto.randomUUID())
        .send({ inquiryId: inquiry.body.inquiryId })
        .expect(200);

    // The mock refuses every payment (PAYMENT_REFUSED), which the AquaCo
    // adapter maps to a clear customer-facing reason. Payments walks
    // FAILED (hold released) -> REFUNDED, so the released money is final.
    assert.equal(payment.body.status, "REFUNDED");
    assert.equal(payment.body.failureReason, "AquaCo refused the payment. No money was taken.");

    const balance = await request(app).get("/wallets/me/balance").set(auth(customer)).expect(200);
    assert.equal(balance.body.availableEGP, "1000.00", "hold released back in full");
    assert.equal(balance.body.heldEGP, "0.00");

    const ledger = await testPool.query(
        "SELECT entry_type, amount FROM ledger_entry WHERE payment_id = $1",
        [payment.body.paymentId]
    );
    assert.deepEqual(
        ledger.rows.map((r) => [r.entry_type, Number(r.amount)]).sort(),
        [["HOLD", -352.5], ["RELEASE", 352.5]]
    );

    const failedEvent = await testPool.query(
        "SELECT details FROM payment_event WHERE payment_id = $1 AND new_status = 'FAILED'",
        [payment.body.paymentId]
    );
    assert.equal(failedEvent.rows.length, 1);
    assert.match(failedEvent.rows[0].details, /AquaCo refused/);

    // The PaymentFailed event (same envelope the publisher emits) drives
    // the notifications worker: the SMS must carry the refusal reason.
    const baseSenders = createLogSenders();
    const smsCalls = [];
    const senders = {
        ...baseSenders,
        SMS: {
            send: async (args) => {
                smsCalls.push({ ...args });
                return baseSenders.SMS.send(args);
            }
        }
    };

    const result = await handlePaymentEvent(
        {
            name: "PaymentFailed",
            payload: {
                paymentId: payment.body.paymentId,
                paymentReference: payment.body.paymentReference,
                customerAccountId: payment.body.customerAccountId,
                agentAccountId: null,
                billAmountEGP: payment.body.billAmountEGP,
                serviceFeeEGP: payment.body.serviceFeeEGP,
                totalAmountEGP: payment.body.totalAmountEGP,
                reason: payment.body.failureReason,
                refundedTotalEGP: payment.body.totalAmountEGP,
                failedAt: new Date().toISOString()
            }
        },
        {
            repository: createNotificationsRepository(testPool),
            senders,
            getAccountById,
            sleep: async () => {},
            clock: () => new Date(),
            maxAttempts: 4,
            retryDelayMs: 0,
            claimLeaseMs: 30000
        }
    );

    const smsResult = result.notifications.find((n) => n.channel === "SMS");
    assert.equal(smsResult.status, "SENT");
    assert.equal(smsCalls.length, 1);
    assert.match(smsCalls[0].message, /AquaCo refused the payment\. No money was taken\./);
    assert.match(smsCalls[0].message, /returned to your wallet/);

    const smsRow = await testPool.query(
        "SELECT status, event_type, message FROM notification WHERE payment_id = $1 AND channel = 'SMS'",
        [payment.body.paymentId]
    );
    assert.equal(smsRow.rows.length, 1);
    assert.equal(smsRow.rows[0].status, "SENT");
    assert.equal(smsRow.rows[0].event_type, "PAYMENT_FAILED");
    assert.match(smsRow.rows[0].message, /Reason: AquaCo refused/);
});
