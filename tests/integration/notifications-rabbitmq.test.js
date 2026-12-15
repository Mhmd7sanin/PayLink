// Real-broker verification for the notifications consumer (M-N4):
// a test-only publisher sends a PaymentCompleted event to the real
// RabbitMQ exchange, the real worker (createNotificationsWorker with a
// real amqplib connection) consumes it, and the resulting notification
// rows/attempts are asserted in PostgreSQL. Requires the Docker Compose
// db + rabbitmq services (docker compose up -d db rabbitmq); Hassan's
// production publisher is NOT implemented or used here.
//
// The test runs in a dedicated vhost (paylink_test, created/deleted via
// the management API) so the docker-compose notifications-worker running
// on the default vhost can never compete for this test's messages.

// Load .env first (DB + RabbitMQ credentials), then point the shared
// Accounts pool at paylink_test — before any src/** import creates it.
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
const { randomUUID } = require("node:crypto");
const amqplib = require("amqplib");

const appPool = require("../../src/db/pool");
const rabbitConfig = require("../../src/config").rabbitmq;
const { createTestPool, resetTestDb } = require("../support/testDb");
const { getAccountById } = require("../../src/modules/accounts");
const { createNotificationsRepository } = require("../../services/notifications-worker/repository");
const { createNotificationsWorker } = require("../../services/notifications-worker/index");
const { createLogSenders } = require("../../services/notifications-worker/senders");
const {
    PaymentCompleted,
    EXCHANGE_NAME,
    QUEUE_NAME
} = require("../../src/modules/notifications/events");

const TOPUPNET_SERVICE_ID = "20000000-0000-4000-8000-000000000003";
const REFERENCE = "PAY-20261215-000001";

let testPool;
let repository;

before(async () => {
    testPool = await createTestPool();
    repository = createNotificationsRepository(testPool);
});

after(async () => {
    await appPool.end();
    if (testPool) await testPool.end();
});

beforeEach(async () => {
    await resetTestDb(testPool);
});

const TEST_VHOST = "paylink_test";

function rabbitMqUrl(vhost) {
    const { host, port, user, password } = rabbitConfig;
    return `amqp://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(vhost)}`;
}

async function managementRequest(method, path, body) {
    const managementPort = Number(process.env.RABBITMQ_MANAGEMENT_PORT) || 15672;
    const auth = Buffer.from(`${rabbitConfig.user}:${rabbitConfig.password}`).toString("base64");
    const response = await fetch(`http://${rabbitConfig.host}:${managementPort}${path}`, {
        method,
        headers: {
            Authorization: `Basic ${auth}`,
            ...(body ? { "Content-Type": "application/json" } : {})
        },
        body: body ? JSON.stringify(body) : undefined
    });

    if (!response.ok && response.status !== 404) {
        throw new Error(`RabbitMQ management ${method} ${path} failed: HTTP ${response.status}`);
    }
}

async function ensureTestVhost() {
    await managementRequest("PUT", `/api/vhosts/${encodeURIComponent(TEST_VHOST)}`);
    await managementRequest(
        "PUT",
        `/api/permissions/${encodeURIComponent(TEST_VHOST)}/${encodeURIComponent(rabbitConfig.user)}`,
        { configure: ".*", write: ".*", read: ".*" }
    );
}

async function deleteTestVhost() {
    await managementRequest("DELETE", `/api/vhosts/${encodeURIComponent(TEST_VHOST)}`);
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function insertFixture({ phone = "01012345678" } = {}) {
    const userId = randomUUID();
    const accountId = randomUUID();
    const walletId = randomUUID();
    const paymentId = randomUUID();

    await testPool.query("INSERT INTO app_user (user_id, full_name, phone) VALUES ($1, $2, $3)", [
        userId,
        "RabbitMQ Tester",
        phone
    ]);
    await testPool.query("INSERT INTO account (account_id, user_id, role) VALUES ($1, $2, 'CUSTOMER')", [
        accountId,
        userId
    ]);
    await testPool.query("INSERT INTO customer (account_id, verification_level) VALUES ($1, 'BASIC')", [
        accountId
    ]);
    await testPool.query("INSERT INTO wallet (wallet_id, account_id) VALUES ($1, $2)", [walletId, accountId]);
    await testPool.query(
        `INSERT INTO payment (payment_id, customer_account_id, wallet_id, service_id, payment_reference,
                              bill_amount, service_fee, total_amount, status)
         VALUES ($1, $2, $3, $4, $5, 350.00, 5.25, 355.25, 'COMPLETED')`,
        [paymentId, accountId, walletId, TOPUPNET_SERVICE_ID, REFERENCE]
    );

    return { userId, accountId, walletId, paymentId, phone };
}

test("real RabbitMQ: published PaymentCompleted is consumed and persisted by the worker", async () => {
    const fx = await insertFixture();
    const url = rabbitMqUrl(TEST_VHOST);

    const worker = createNotificationsWorker({
        connectionFactory: () => amqplib.connect(url),
        repository,
        senders: createLogSenders(),
        getAccountById,
        sleep: async () => {},
        retryDelayMs: 0,
        recoveryIntervalMs: 60000
    });

    let publisherConnection;
    let publisherChannel;

    try {
        await ensureTestVhost();
        await worker.start();

        // Test-only publisher on its own connection (NOT Hassan's publisher).
        publisherConnection = await amqplib.connect(url);
        publisherChannel = await publisherConnection.createChannel();
        await publisherChannel.assertExchange(EXCHANGE_NAME, "direct", { durable: true });

        const queueInfo = await publisherChannel.checkQueue(QUEUE_NAME);
        assert.equal(queueInfo.consumerCount >= 1, true, "worker consumer is registered on the real queue");

        // Drop any stale messages from earlier manual runs so assertions are exact.
        await publisherChannel.purgeQueue(QUEUE_NAME);

        const payload = {
            paymentId: fx.paymentId,
            paymentReference: REFERENCE,
            customerAccountId: fx.accountId,
            agentAccountId: null,
            billerCode: "TOPUPNET",
            billAmountEGP: "350.00",
            serviceFeeEGP: "5.25",
            totalAmountEGP: "355.25",
            completedAt: new Date().toISOString()
        };

        const published = publisherChannel.publish(
            EXCHANGE_NAME,
            PaymentCompleted,
            Buffer.from(JSON.stringify({ name: PaymentCompleted, payload })),
            { persistent: true, contentType: "application/json" }
        );
        assert.equal(published, true);

        // Poll the database until the worker has processed the event.
        let rows = [];
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline) {
            const { rows: found } = await testPool.query(
                "SELECT * FROM notification WHERE payment_id = $1 ORDER BY channel",
                [fx.paymentId]
            );
            rows = found;
            if (rows.length === 2 && rows.every((r) => r.status === "SENT")) {
                break;
            }
            await sleep(100);
        }

        assert.equal(rows.length, 2, "SMS and PUSH notifications created from the real broker message");
        assert.deepEqual(
            rows.map((r) => [r.channel, r.status, r.event_type]),
            [
                ["PUSH", "SENT", "PAYMENT_COMPLETED"],
                ["SMS", "SENT", "PAYMENT_COMPLETED"]
            ]
        );

        for (const row of rows) {
            assert.match(row.message, new RegExp(REFERENCE));
            const { rows: attempts } = await testPool.query(
                "SELECT * FROM notification_attempt WHERE notification_id = $1 ORDER BY attempt_number",
                [row.notification_id]
            );
            assert.equal(attempts.length, 1);
            assert.equal(attempts[0].result, "SUCCESS");
            assert.equal(
                attempts[0].provider_message_id,
                `log-${row.channel.toLowerCase()}-${row.notification_id}`
            );
        }
    } finally {
        await worker.stop();
        if (publisherChannel) {
            await publisherChannel.close().catch(() => {});
        }
        if (publisherConnection) {
            await publisherConnection.close().catch(() => {});
        }
        await deleteTestVhost().catch(() => {});
    }
});
