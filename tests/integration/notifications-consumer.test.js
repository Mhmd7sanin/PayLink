// Load .env first (DB credentials for the real-handler test), then point
// the shared Accounts pool at paylink_test — before any src/** import.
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
const { EventEmitter } = require("node:events");

const appPool = require("../../src/db/pool");
const { createTestPool, resetTestDb } = require("../support/testDb");
const { getAccountById } = require("../../src/modules/accounts");
const { createNotificationsRepository } = require("../../services/notifications-worker/repository");
const { createLogSenders } = require("../../services/notifications-worker/senders");
const { createNotificationsWorker } = require("../../services/notifications-worker/index");
const {
    PAYMENT_EVENT_NAMES,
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

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition, description) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
        if (condition()) {
            return;
        }
        await sleep(5);
    }
    assert.fail(`timed out waiting for: ${description}`);
}

class FakeChannel {
    constructor() {
        this.exchange = null;
        this.queue = null;
        this.bindings = [];
        this.prefetchValue = null;
        this.consumer = null;
        this.consumeOptions = null;
        this.acked = [];
        this.nacked = [];
        this.cancelledTag = null;
        this.closed = false;
    }

    async assertExchange(name, type, options) {
        this.exchange = { name, type, options };
    }

    async assertQueue(name, options) {
        this.queue = { name, options };
        return { queue: name };
    }

    async bindQueue(queue, exchange, routingKey) {
        this.bindings.push({ queue, exchange, routingKey });
    }

    prefetch(count) {
        this.prefetchValue = count;
    }

    async consume(queue, handler, options) {
        this.consumer = handler;
        this.consumeQueue = queue;
        this.consumeOptions = options;
        return { consumerTag: "fake-consumer-tag" };
    }

    ack(message) {
        this.acked.push(message);
    }

    nack(message, allUpTo, requeue) {
        this.nacked.push({ message, allUpTo, requeue });
    }

    async cancel(consumerTag) {
        this.cancelledTag = consumerTag;
    }

    async close() {
        this.closed = true;
    }

    deliver(payload, routingKey) {
        const content = Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload));
        const message = {
            content,
            fields: {
                routingKey: routingKey ?? payload?.name ?? PAYMENT_EVENT_NAMES[0],
                redelivered: false
            }
        };
        return this.consumer(message);
    }
}

class FakeConnection extends EventEmitter {
    constructor() {
        super();
        this.channels = [];
        this.closed = false;
    }

    async createChannel() {
        const channel = new FakeChannel();
        this.channels.push(channel);
        return channel;
    }

    async close() {
        this.closed = true;
    }
}

function createLogger() {
    const logs = [];
    const errors = [];
    return {
        logs,
        errors,
        logger: {
            log: (...args) => logs.push(args.join(" ")),
            error: (...args) => errors.push(args.join(" "))
        }
    };
}

function stubHandler(behavior) {
    const calls = [];
    const handler = async (event) => {
        calls.push(event);
        if (behavior) {
            return behavior(event);
        }
        return { eventName: event.name, notifications: [] };
    };
    return { handler, calls };
}

function makeWorker(overrides = {}) {
    const connections = [];
    let factoryCalls = 0;
    const connectionFactory = async () => {
        factoryCalls += 1;
        const connection = new FakeConnection();
        connections.push(connection);
        return connection;
    };

    const worker = createNotificationsWorker({
        connectionFactory,
        repository,
        senders: createLogSenders(),
        getAccountById,
        // Transport tests stub recovery by default so the worker's startup
        // sweep issues no stray database queries; recovery-specific tests
        // override this with their own recording/blocking implementations.
        recoverPendingNotifications: async () => ({ recovered: 0, notifications: [] }),
        sleep: async () => {},
        retryDelayMs: 0,
        recoveryIntervalMs: 60000,
        ...overrides
    });

    return { worker, connections, factoryCalls: () => factoryCalls };
}

function completedPayload(fx) {
    return {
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
}

async function insertFixture({ phone = "01012345678" } = {}) {
    const userId = randomUUID();
    const accountId = randomUUID();
    const walletId = randomUUID();
    const paymentId = randomUUID();

    await testPool.query("INSERT INTO app_user (user_id, full_name, phone) VALUES ($1, $2, $3)", [
        userId,
        "Consumer Tester",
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

test("creating the worker does not connect until start() is called", async () => {
    const { handler } = stubHandler();
    const { worker, factoryCalls } = makeWorker({ handlePaymentEvent: handler });

    assert.equal(factoryCalls(), 0);
    await worker.start();
    assert.equal(factoryCalls(), 1);
    await worker.stop();
});

test("1+6. valid PaymentCompleted reaches the handler and is ACKed after handling", async () => {
    const { handler, calls } = stubHandler();
    const { worker, connections } = makeWorker({ handlePaymentEvent: handler });
    await worker.start();
    const channel = connections[0].channels[0];

    const event = { name: "PaymentCompleted", payload: completedPayload({ paymentId: "p1", accountId: "a1" }) };
    await channel.deliver(event);

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], event);
    assert.equal(channel.acked.length, 1);
    assert.equal(channel.nacked.length, 0);

    await worker.stop();
});

test("2. PaymentFailed routing reaches the handler with its payload", async () => {
    const { handler, calls } = stubHandler();
    const { worker, connections } = makeWorker({ handlePaymentEvent: handler });
    await worker.start();
    const channel = connections[0].channels[0];

    const payload = {
        paymentId: "p2",
        paymentReference: REFERENCE,
        customerAccountId: "a2",
        reason: "refused",
        refundedTotalEGP: "355.25",
        failedAt: new Date().toISOString()
    };
    await channel.deliver({ name: "PaymentFailed", payload });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, "PaymentFailed");
    assert.deepEqual(calls[0].payload, payload);
    assert.equal(channel.acked.length, 1);

    await worker.stop();
});

test("3. PaymentUnknown routing reaches the handler with its payload", async () => {
    const { handler, calls } = stubHandler();
    const { worker, connections } = makeWorker({ handlePaymentEvent: handler });
    await worker.start();
    const channel = connections[0].channels[0];

    const payload = {
        paymentId: "p3",
        paymentReference: REFERENCE,
        customerAccountId: "a3",
        totalAmountEGP: "355.25",
        unknownAt: new Date().toISOString()
    };
    await channel.deliver({ name: "PaymentUnknown", payload });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, "PaymentUnknown");
    assert.deepEqual(calls[0].payload, payload);
    assert.equal(channel.acked.length, 1);

    await worker.stop();
});

test("4. invalid JSON is logged and ACKed as poison, never reaching the handler", async () => {
    const { handler, calls } = stubHandler();
    const { logger, errors } = createLogger();
    const { worker, connections } = makeWorker({ handlePaymentEvent: handler, logger });
    await worker.start();
    const channel = connections[0].channels[0];

    await channel.deliver("{not json", "PaymentCompleted");

    assert.equal(calls.length, 0);
    assert.equal(channel.acked.length, 1);
    assert.equal(channel.nacked.length, 0);
    assert.equal(errors.some((line) => /poison/i.test(line)), true);

    await worker.stop();
});

test("5. permanently invalid payloads are ACKed as poison (shape and handler validation)", async () => {
    const { handler, calls } = stubHandler(() => {
        throw new TypeError("paymentId is required");
    });
    const { worker, connections } = makeWorker({ handlePaymentEvent: handler });
    await worker.start();
    const channel = connections[0].channels[0];

    // Unknown event name: rejected by the consumer shape check before the handler.
    await channel.deliver({ name: "PaymentExploded", payload: {} });
    assert.equal(calls.length, 0);

    // Handler validation failure (TypeError): permanent, ACKed not requeued.
    await channel.deliver({ name: "PaymentCompleted", payload: { paymentReference: REFERENCE } });
    assert.equal(calls.length, 1);

    assert.equal(channel.acked.length, 2);
    assert.equal(channel.nacked.length, 0);

    await worker.stop();

    // PostgreSQL integrity violation (SQLSTATE 23503 FK): also permanent.
    const fkFailure = new Error("insert or update on table violates foreign key constraint");
    fkFailure.code = "23503";
    const fk = stubHandler(() => {
        throw fkFailure;
    });
    const fkRun = makeWorker({ handlePaymentEvent: fk.handler });
    await fkRun.worker.start();
    const fkChannel = fkRun.connections[0].channels[0];

    await fkChannel.deliver({ name: "PaymentCompleted", payload: { paymentReference: REFERENCE } });

    assert.equal(fkChannel.acked.length, 1);
    assert.equal(fkChannel.nacked.length, 0);

    await fkRun.worker.stop();
});

test("7. with the real handler, an already-SENT notification is not resent on redelivery", async () => {
    const fx = await insertFixture();
    const base = createLogSenders();
    const sendCalls = { SMS: 0, PUSH: 0 };
    const wrapping = (channel) => ({
        send: async (args) => {
            sendCalls[channel] += 1;
            return base[channel].send(args);
        }
    });
    const senders = { SMS: wrapping("SMS"), PUSH: wrapping("PUSH"), EMAIL: base.EMAIL };

    const { worker, connections } = makeWorker({ senders });
    await worker.start();
    const channel = connections[0].channels[0];
    const event = { name: "PaymentCompleted", payload: completedPayload(fx) };

    await channel.deliver(event);
    await channel.deliver(event);

    assert.equal(sendCalls.SMS, 1);
    assert.equal(sendCalls.PUSH, 1);
    assert.equal(channel.acked.length, 2);

    const { rows } = await testPool.query(
        "SELECT channel, status FROM notification WHERE payment_id = $1 ORDER BY channel",
        [fx.paymentId]
    );
    assert.deepEqual(
        rows.map((r) => [r.channel, r.status]),
        [
            ["PUSH", "SENT"],
            ["SMS", "SENT"]
        ]
    );

    await worker.stop();
});

test("8. handler infrastructure failure does not lose the message (NACK requeue, no ACK)", async () => {
    const failure = new Error("database unavailable");
    failure.code = "ECONNREFUSED";
    const { handler } = stubHandler(() => {
        throw failure;
    });
    const { worker, connections } = makeWorker({ handlePaymentEvent: handler });
    await worker.start();
    const channel = connections[0].channels[0];

    await channel.deliver({ name: "PaymentCompleted", payload: completedPayload({ paymentId: "p8", accountId: "a8" }) });

    assert.equal(channel.acked.length, 0);
    assert.equal(channel.nacked.length, 1);
    assert.equal(channel.nacked[0].requeue, true);

    await worker.stop();
});

test("9. RabbitMQ disconnection triggers reconnection and consumer re-registration", async () => {
    const { handler, calls } = stubHandler();
    const { worker, connections, factoryCalls } = makeWorker({ handlePaymentEvent: handler });
    await worker.start();
    assert.equal(factoryCalls(), 1);

    connections[0].emit("close");
    await waitFor(() => factoryCalls() >= 2 && connections[1].channels[0]?.consumer, "reconnect + re-consume");

    await connections[1].channels[0].deliver({
        name: "PaymentCompleted",
        payload: completedPayload({ paymentId: "p9", accountId: "a9" })
    });
    assert.equal(calls.length, 1);

    await worker.stop();
});

test("9b. initial connection failures retry with bounded exponential backoff", async () => {
    const sleepCalls = [];
    let attempts = 0;
    const connections = [];
    const connectionFactory = async () => {
        attempts += 1;
        if (attempts < 3) {
            throw new Error("broker not ready yet");
        }
        const connection = new FakeConnection();
        connections.push(connection);
        return connection;
    };
    const { handler } = stubHandler();
    const worker = createNotificationsWorker({
        connectionFactory,
        repository,
        senders: createLogSenders(),
        getAccountById,
        handlePaymentEvent: handler,
        sleep: async (ms) => {
            sleepCalls.push(ms);
        },
        reconnectBaseDelayMs: 100,
        reconnectMaxDelayMs: 250,
        maxReconnectAttempts: 5,
        recoveryIntervalMs: 60000
    });

    await worker.start();

    assert.equal(attempts, 3);
    assert.deepEqual(sleepCalls, [100, 200]);
    assert.equal(typeof connections[0].channels[0].consumer, "function");

    await worker.stop();
});

test("10. recovery scheduler invokes recoverPendingNotifications periodically", async () => {
    let recoveryCalls = 0;
    const recoverPendingNotifications = async () => {
        recoveryCalls += 1;
        return { recovered: 0, notifications: [] };
    };
    const { handler } = stubHandler();
    const { worker } = makeWorker({
        handlePaymentEvent: handler,
        recoverPendingNotifications,
        recoveryIntervalMs: 20
    });

    await worker.start();
    await waitFor(() => recoveryCalls >= 2, "immediate + interval recovery runs");

    await worker.stop();
});

test("11. recovery runs never overlap", async () => {
    let releaseRecovery;
    const gate = new Promise((resolve) => {
        releaseRecovery = resolve;
    });
    let recoveryCalls = 0;
    const recoverPendingNotifications = async () => {
        recoveryCalls += 1;
        if (recoveryCalls === 1) {
            await gate;
        }
        return { recovered: 0, notifications: [] };
    };
    const { handler } = stubHandler();
    const { worker } = makeWorker({
        handlePaymentEvent: handler,
        recoverPendingNotifications,
        recoveryIntervalMs: 10
    });

    await worker.start();
    await waitFor(() => recoveryCalls === 1, "first recovery run starts");
    await sleep(60);
    assert.equal(recoveryCalls, 1);

    releaseRecovery();
    await waitFor(() => recoveryCalls >= 2, "next recovery run after release");

    await worker.stop();
});

test("12. recovery errors are logged and do not crash the consumer", async () => {
    const recoverPendingNotifications = async () => {
        throw new Error("recovery database hiccup");
    };
    const { logger, errors } = createLogger();
    const { handler, calls } = stubHandler();
    const { worker, connections } = makeWorker({
        handlePaymentEvent: handler,
        recoverPendingNotifications,
        recoveryIntervalMs: 15,
        logger
    });

    await worker.start();
    await waitFor(() => errors.some((line) => /recovery failed/i.test(line)), "recovery error logged");

    const channel = connections[0].channels[0];
    await channel.deliver({ name: "PaymentCompleted", payload: completedPayload({ paymentId: "p12", accountId: "a12" }) });
    assert.equal(calls.length, 1);
    assert.equal(channel.acked.length, 1);

    await worker.stop();
});

test("13. graceful shutdown cancels the consumer, closes channel/connection and stops recovery", async () => {
    let recoveryCalls = 0;
    const recoverPendingNotifications = async () => {
        recoveryCalls += 1;
        return { recovered: 0, notifications: [] };
    };
    const { handler } = stubHandler();
    const { worker, connections } = makeWorker({
        handlePaymentEvent: handler,
        recoverPendingNotifications,
        recoveryIntervalMs: 15
    });

    await worker.start();
    await waitFor(() => recoveryCalls >= 1, "recovery running before shutdown");

    await worker.stop();
    await worker.stop(); // idempotent

    const channel = connections[0].channels[0];
    assert.equal(channel.cancelledTag, "fake-consumer-tag");
    assert.equal(channel.closed, true);
    assert.equal(connections[0].closed, true);

    const callsAtStop = recoveryCalls;
    await sleep(50);
    assert.equal(recoveryCalls, callsAtStop);
});

test("14. publisher and consumer share exchange, queue and routing keys from events.js", async () => {
    const { handler } = stubHandler();
    const { worker, connections } = makeWorker({ handlePaymentEvent: handler });
    await worker.start();
    const channel = connections[0].channels[0];

    assert.deepEqual(channel.exchange, {
        name: EXCHANGE_NAME,
        type: "direct",
        options: { durable: true }
    });
    assert.deepEqual(channel.queue, { name: QUEUE_NAME, options: { durable: true } });
    assert.deepEqual(
        channel.bindings.map((b) => b.routingKey),
        [...PAYMENT_EVENT_NAMES]
    );
    assert.equal(channel.bindings.every((b) => b.queue === QUEUE_NAME && b.exchange === EXCHANGE_NAME), true);
    assert.equal(channel.prefetchValue, 1);
    assert.deepEqual(channel.consumeOptions, { noAck: false });

    await worker.stop();
});
