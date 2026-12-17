// Load .env first (DB credentials), then point the shared pool at
// paylink_test — both before any src/** import creates the pool.
const fs = require("node:fs");
try {
    if (fs.existsSync(".env")) {
        process.loadEnvFile(".env");
    }
} catch {
    // CI injects env vars directly; no local .env needed there.
}
process.env.DB_NAME = "paylink_test";

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const amqplib = require("amqplib");

const { createApp } = require("../../src/app");
const appPool = require("../../src/db/pool");
const config = require("../../src/config");
const { createTestPool, resetTestDb } = require("../support/testDb");
const { createReconciliationWorker } = require("../../services/reconciliation-worker/index");
const { publishSettlementSubmitted, closePublisher } = require("../../src/modules/reconciliation/publisher");

const ELECTROCO = {
    billerId: "10000000-0000-4000-8000-000000000001",
    serviceId: "20000000-0000-4000-8000-000000000001"
};
const SETTLEMENT_DATE = "2026-12-10";

let app;
let testPool;
let sequence = 0;
let brokerAvailable = false;

const TEST_VHOST = "paylink_test";

function rabbitMqUrl(vhost = TEST_VHOST) {
    const { host, port, user, password } = config.rabbitmq;
    return `amqp://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${vhost}`;
}

// Ensures the isolated test vhost exists (the Compose reconciliation
// worker consumes the default vhost, so the test must never share it).
async function ensureTestVhost() {
    const { host, user, password } = config.rabbitmq;
    const auth = Buffer.from(`${user}:${password}`).toString("base64");
    const response = await fetch(
        `http://${host}:15672/api/vhosts/${TEST_VHOST}`,
        { method: "PUT", headers: { Authorization: `Basic ${auth}` } }
    );
    if (!response.ok && response.status !== 201 && response.status !== 204) {
        throw new Error(`Failed to create RabbitMQ test vhost: HTTP ${response.status}`);
    }
}

async function probeBroker() {
    let timer;
    try {
        const connection = await Promise.race([
            amqplib.connect(rabbitMqUrl("/")),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error("RabbitMQ probe timed out")), 5000);
            })
        ]);
        await connection.close();
        return true;
    } catch {
        return false;
    } finally {
        clearTimeout(timer);
    }
}

before(async () => {
    testPool = await createTestPool();
    app = createApp();
    brokerAvailable = await probeBroker();
    if (brokerAvailable) {
        await ensureTestVhost();
    }
});

after(async () => {
    await closePublisher().catch(() => {});
    await appPool.end();
    if (testPool) await testPool.end();
});

beforeEach(async () => {
    await resetTestDb(testPool);
});

async function registerUser(role = "CUSTOMER") {
    sequence += 1;
    const response = await request(app)
        .post("/auth/register")
        .send({
            fullName: `Rabbit Recon User ${sequence}`,
            phone: `0140000${String(sequence).padStart(4, "0")}`,
            password: "password123",
            role
        })
        .expect(201);
    return response.body;
}

async function sleep(ms) {
    await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForBatch(fileName, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const result = await testPool.query(
            "SELECT batch_id, status FROM settlement_batch WHERE file_name = $1 ORDER BY received_at DESC LIMIT 1",
            [fileName]
        );
        if (result.rows[0]) {
            return result.rows[0];
        }
        await sleep(250);
    }
    return null;
}

// Full asynchronous path: CLI-style producer (publishSettlementSubmitted)
// -> RabbitMQ exchange/queue -> reconciliation worker -> service -> DB.
test("producer -> RabbitMQ -> worker -> service -> database generates a report without duplicates or payment changes", async (t) => {
    if (!brokerAvailable) {
        t.skip("RabbitMQ is not available in this environment");
        return;
    }

    const customer = await registerUser("CUSTOMER");
    const wallet = await testPool.query(
        "SELECT wallet_id FROM wallet WHERE account_id = $1",
        [customer.account.accountId]
    );
    const inquiry = await testPool.query(
        `INSERT INTO bill_inquiry (customer_account_id, service_id, bill_amount, service_fee, total_amount)
         VALUES ($1, $2, 350.00, 2.50, 352.50) RETURNING inquiry_id`,
        [customer.account.accountId, ELECTROCO.serviceId]
    );
    const payment = await testPool.query(
        `INSERT INTO payment
             (inquiry_id, customer_account_id, wallet_id, service_id, payment_reference,
              biller_reference, bill_amount, service_fee, total_amount, status, created_at)
         VALUES ($1, $2, $3, $4, 'PAY-20261210-200001', 'EC-200001', 350.00, 2.50, 352.50,
                 'COMPLETED', '2026-12-10T10:00:00Z')
         RETURNING payment_id, status`,
        [inquiry.rows[0].inquiry_id, customer.account.accountId, wallet.rows[0].wallet_id, ELECTROCO.serviceId]
    );
    const paymentId = payment.rows[0].payment_id;

    const fileName = `rabbitmq-e2e-${Date.now()}.csv`;
    const payload = {
        billerId: ELECTROCO.billerId,
        settlementDate: SETTLEMENT_DATE,
        fileName,
        submissionId: `rabbitmq-e2e-${Date.now()}`,
        entries: [
            { paymentReference: "PAY-20261210-200001", billerReference: "EC-200001", amountEGP: "340.00", paymentResult: "PAID" }
        ]
    };

    const worker = createReconciliationWorker({
        logger: console,
        connectionFactory: () => amqplib.connect(rabbitMqUrl())
    });
    let publishConnection;
    let redeliverConnection;
    try {
        await worker.start();
        const deadline = Date.now() + 10000;
        while (!worker.isRunning() && Date.now() < deadline) {
            await sleep(200);
        }
        assert.equal(worker.isRunning(), true);

        publishConnection = await amqplib.connect(rabbitMqUrl());
        const publishChannel = await publishConnection.createChannel();
        // Keep the publish connection open until the worker has consumed:
        // closing it immediately after a fire-and-forget publish can lose
        // the message before the broker routes it.
        assert.equal(await publishSettlementSubmitted(payload, { channel: publishChannel }), true);
        const batch = await waitForBatch(fileName);
        assert.ok(batch, "worker persisted the published settlement");
        assert.equal(batch.status, "PROCESSED");

        const report = await testPool.query(
            "SELECT report_id, status FROM reconciliation_report WHERE batch_id = $1",
            [batch.batch_id]
        );
        assert.equal(report.rows.length, 1);
        assert.equal(report.rows[0].status, "GENERATED");

        const discrepancies = await testPool.query(
            "SELECT discrepancy_type FROM reconciliation_discrepancy WHERE report_id = $1",
            [report.rows[0].report_id]
        );
        assert.deepEqual(discrepancies.rows.map((r) => r.discrepancy_type), ["AMOUNT_MISMATCH"]);

        // Redeliver the identical event: still exactly one batch/report.
        redeliverConnection = await amqplib.connect(rabbitMqUrl());
        const redeliverChannel = await redeliverConnection.createChannel();
        assert.equal(await publishSettlementSubmitted(payload, { channel: redeliverChannel }), true);
        await sleep(2000);
        const counts = await testPool.query(
            `SELECT
                 (SELECT COUNT(*)::int FROM settlement_batch WHERE file_name = $1) AS batches,
                 (SELECT COUNT(*)::int FROM reconciliation_report r
                    JOIN settlement_batch b ON b.batch_id = r.batch_id WHERE b.file_name = $1) AS reports`,
            [fileName]
        );
        assert.equal(counts.rows[0].batches, 1);
        assert.equal(counts.rows[0].reports, 1);

        const afterPayment = await testPool.query(
            "SELECT status FROM payment WHERE payment_id = $1",
            [paymentId]
        );
        assert.equal(afterPayment.rows[0].status, "COMPLETED");
        const ledger = await testPool.query(
            "SELECT COUNT(*)::int AS count FROM ledger_entry WHERE payment_id = $1",
            [paymentId]
        );
        assert.equal(ledger.rows[0].count, 0);
    } finally {
        await worker.stop();
        if (publishConnection) await publishConnection.close().catch(() => {});
        if (redeliverConnection) await redeliverConnection.close().catch(() => {});
        await closePublisher().catch(() => {});
    }
});
