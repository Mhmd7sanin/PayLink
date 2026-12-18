// Real-infrastructure verification for GET /admin/system/status (M7):
// the real Express app, the real shared PostgreSQL pool (paylink_test),
// and a real amqplib connection to an isolated RabbitMQ vhost
// (paylink_test, created/deleted via the management API like the
// notifications-rabbitmq tests). The notifications queue on the test
// vhost is declared by the real notifications worker started in test
// setup — never by the health check itself, which is purely passive.
// Requires the Docker Compose db + rabbitmq services
// (docker compose up -d db rabbitmq).

// Load .env first (DB + RabbitMQ credentials), then point the shared
// pool at paylink_test — before any src/** import creates it.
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
const { db: dbConfig, rabbitmq: rabbitConfig } = require("../../src/config");
const { createTestPool, resetTestDb } = require("../support/testDb");
const { getAccountById } = require("../../src/modules/accounts");
const { signToken } = require("../../src/modules/accounts/auth/token");
const { createNotificationsRepository } = require("../../services/notifications-worker/repository");
const { createNotificationsWorker } = require("../../services/notifications-worker/index");
const { createLogSenders } = require("../../services/notifications-worker/senders");
const { QUEUE_NAME } = require("../../src/modules/notifications/events");

const TEST_VHOST = "paylink_test";

let testPool;
let repository;

before(async () => {
    testPool = await createTestPool();
    repository = createNotificationsRepository(testPool);
});

after(async () => {
    await deleteTestVhost().catch(() => {});
    await appPool.end();
    if (testPool) await testPool.end();
});

// requireAuth now checks the token's account exists and is active, so the
// tokens below point at real rows created after each reset.
const STATUS_ACCOUNT_IDS = {
    CUSTOMER: "11111111-1111-4111-8111-111111111101",
    AGENT: "11111111-1111-4111-8111-111111111102",
    SUPPORT_EMPLOYEE: "11111111-1111-4111-8111-111111111103",
    ADMIN: "11111111-1111-4111-8111-111111111104"
};

beforeEach(async () => {
    await resetTestDb(testPool);
    let n = 0;
    for (const [role, accountId] of Object.entries(STATUS_ACCOUNT_IDS)) {
        n += 1;
        const user = await testPool.query(
            "INSERT INTO app_user (full_name, phone) VALUES ($1, $2) RETURNING user_id",
            [`Status ${role}`, `01199999${String(n).padStart(3, "0")}`]
        );
        await testPool.query(
            "INSERT INTO account (account_id, user_id, role) VALUES ($1, $2, $3)",
            [accountId, user.rows[0].user_id, role]
        );
    }
});

function rabbitMqUrl(vhost) {
    const { host, port, user, password } = rabbitConfig;
    return `amqp://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(vhost)}`;
}

// Same production factory shape as the service default
// (amqplib.connect with the socket timeout), aimed at the test vhost
// instead of the default vhost so the shared compose worker and its
// queue are never touched.
function testVhostConnectionFactory(timeoutMs) {
    return amqplib.connect(rabbitMqUrl(TEST_VHOST), { timeout: timeoutMs });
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
    return response;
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

async function queueManagementStatus() {
    const response = await managementRequest(
        "GET",
        `/api/queues/${encodeURIComponent(TEST_VHOST)}/${encodeURIComponent(QUEUE_NAME)}`
    );
    return response.status;
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// Starts the real notifications worker on the test vhost (which declares
// the exchange/queue and registers the consumer), then polls with a
// passive checkQueue until the consumer is visible.
async function startTestWorker() {
    await ensureTestVhost();
    const worker = createNotificationsWorker({
        connectionFactory: () => amqplib.connect(rabbitMqUrl(TEST_VHOST)),
        repository,
        senders: createLogSenders(),
        getAccountById,
        sleep: async () => {},
        retryDelayMs: 0,
        recoveryIntervalMs: 60000
    });
    await worker.start();

    const probeConnection = await amqplib.connect(rabbitMqUrl(TEST_VHOST));
    const probeChannel = await probeConnection.createChannel();
    try {
        const deadline = Date.now() + 15000;
        for (;;) {
            const info = await probeChannel.checkQueue(QUEUE_NAME);
            if (info.consumerCount >= 1) {
                break;
            }
            if (Date.now() > deadline) {
                assert.fail("worker consumer never registered on the test queue");
            }
            await sleep(100);
        }
    } finally {
        await probeChannel.close().catch(() => {});
        await probeConnection.close().catch(() => {});
    }
    return worker;
}

function authorizationHeader(role) {
    const token = signToken({ accountId: STATUS_ACCOUNT_IDS[role], role });
    return { Authorization: `Bearer ${token}` };
}

function assertNoSecrets(body) {
    const serialized = JSON.stringify(body);
    if (dbConfig.password) {
        assert.equal(serialized.includes(dbConfig.password), false);
    }
    if (rabbitConfig.password) {
        assert.equal(serialized.includes(rabbitConfig.password), false);
    }
    assert.equal(serialized.includes("amqp://"), false);
}

function assertQueueMetrics(queues, { minConsumers }) {
    assert.equal(Array.isArray(queues), true);
    assert.equal(queues.length, 1);
    assert.equal(queues[0].name, QUEUE_NAME);
    assert.equal(Number.isInteger(queues[0].messagesReady), true);
    assert.equal(queues[0].messagesReady >= 0, true);
    assert.equal(Number.isInteger(queues[0].consumers), true);
    assert.equal(queues[0].consumers >= minConsumers, true);
}

test("real app returns OK with real PostgreSQL and RabbitMQ metrics for ADMIN", async () => {
    const worker = await startTestWorker();
    try {
        const app = createApp({
            systemStatusDependencies: { connectionFactory: testVhostConnectionFactory }
        });
        const startedAt = Date.now();

        const response = await request(app)
            .get("/admin/system/status")
            .set(authorizationHeader("ADMIN"))
            .expect(200);

        assert.equal(response.body.status, "OK");
        const checkedAtMs = Date.parse(response.body.checkedAt);
        assert.equal(Number.isNaN(checkedAtMs), false);
        assert.equal(checkedAtMs >= startedAt - 5000 && checkedAtMs <= Date.now() + 5000, true);
        assert.equal(response.body.database.status, "UP");
        assert.equal(Number.isInteger(response.body.database.latencyMs), true);
        assert.equal(response.body.database.latencyMs >= 0, true);
        assert.equal(response.body.rabbitmq.status, "UP");
        assertQueueMetrics(response.body.rabbitmq.queues, { minConsumers: 1 });
        assertNoSecrets(response.body);
    } finally {
        await worker.stop();
    }
});

test("real app returns OK with real PostgreSQL and RabbitMQ metrics for SUPPORT_EMPLOYEE", async () => {
    const worker = await startTestWorker();
    try {
        const app = createApp({
            systemStatusDependencies: { connectionFactory: testVhostConnectionFactory }
        });

        const response = await request(app)
            .get("/admin/system/status")
            .set(authorizationHeader("SUPPORT_EMPLOYEE"))
            .expect(200);

        assert.equal(response.body.status, "OK");
        assert.equal(response.body.database.status, "UP");
        assert.equal(Number.isInteger(response.body.database.latencyMs), true);
        assert.equal(response.body.rabbitmq.status, "UP");
        assertQueueMetrics(response.body.rabbitmq.queues, { minConsumers: 1 });
        assertNoSecrets(response.body);
    } finally {
        await worker.stop();
    }
});

test("missing queue on the test vhost reports DEGRADED and is not created by the check", async () => {
    await deleteTestVhost().catch(() => {});
    await ensureTestVhost();
    assert.equal(await queueManagementStatus(), 404, "queue is absent before the health check");

    const app = createApp({
        systemStatusDependencies: { connectionFactory: testVhostConnectionFactory }
    });

    const response = await request(app)
        .get("/admin/system/status")
        .set(authorizationHeader("ADMIN"))
        .expect(200);

    assert.equal(response.body.status, "DEGRADED");
    assert.equal(response.body.rabbitmq.status, "DOWN");
    assert.deepEqual(response.body.rabbitmq.queues, []);
    assert.equal(response.body.database.status, "UP");
    assert.equal(Number.isInteger(response.body.database.latencyMs), true);
    assertNoSecrets(response.body);
    // The passive check must not have declared the queue as a side effect.
    assert.equal(await queueManagementStatus(), 404, "queue is still absent after the health check");
});

test("database failure reports DEGRADED and preserves RabbitMQ health without leaking errors", async () => {
    const worker = await startTestWorker();
    try {
        const secret = "integration-db-secret-must-not-leak";
        const brokenPool = {
            query: async () => {
                throw new Error(`connection failed password=${secret} host=db.internal`);
            }
        };
        const app = createApp({
            systemStatusDependencies: {
                pool: brokenPool,
                connectionFactory: testVhostConnectionFactory
            }
        });

        const response = await request(app)
            .get("/admin/system/status")
            .set(authorizationHeader("ADMIN"))
            .expect(200);

        assert.equal(response.body.status, "DEGRADED");
        assert.equal(response.body.database.status, "DOWN");
        assert.equal(response.body.database.latencyMs, null);
        assert.equal(response.body.rabbitmq.status, "UP");
        assertQueueMetrics(response.body.rabbitmq.queues, { minConsumers: 1 });
        const serialized = JSON.stringify(response.body);
        assert.equal(serialized.includes(secret), false);
        assertNoSecrets(response.body);
    } finally {
        await worker.stop();
    }
});

test("unauthenticated request returns 401 and triggers no dependency checks", async () => {
    const pool = {
        calls: 0,
        query: async () => {
            pool.calls += 1;
            return { rows: [{ "?column?": 1 }] };
        }
    };
    let factoryCalls = 0;
    const app = createApp({
        systemStatusDependencies: {
            pool,
            connectionFactory: async () => {
                factoryCalls += 1;
                throw new Error("must not be called");
            }
        }
    });

    const response = await request(app).get("/admin/system/status").expect(401);

    assert.equal(response.body.error.code, "UNAUTHORIZED");
    assert.equal(pool.calls, 0);
    assert.equal(factoryCalls, 0);
});

test("CUSTOMER request returns 403 and triggers no dependency checks", async () => {
    const pool = {
        calls: 0,
        query: async () => {
            pool.calls += 1;
            return { rows: [{ "?column?": 1 }] };
        }
    };
    let factoryCalls = 0;
    const app = createApp({
        systemStatusDependencies: {
            pool,
            connectionFactory: async () => {
                factoryCalls += 1;
                throw new Error("must not be called");
            }
        }
    });

    const response = await request(app)
        .get("/admin/system/status")
        .set(authorizationHeader("CUSTOMER"))
        .expect(403);

    assert.equal(response.body.error.code, "FORBIDDEN");
    assert.equal(pool.calls, 0);
    assert.equal(factoryCalls, 0);
});

test("GET /health remains unchanged and unauthenticated", async () => {
    const app = createApp();

    const response = await request(app).get("/health").expect(200);

    assert.deepEqual(response.body, { status: "ok", service: "PayLink API" });
});
