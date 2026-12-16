const test = require("node:test");
const assert = require("node:assert/strict");

const { createSystemStatusService } = require("../../src/modules/notifications");

// The System Status factory is not exported yet (M1 RED). This helper
// fails each test with a descriptive assertion instead of a TypeError
// from calling undefined, so every case stays independently discoverable.
function requireSystemStatusFactory() {
    assert.equal(
        typeof createSystemStatusService,
        "function",
        "createSystemStatusService must be exported from src/modules/notifications/index.js (System Status service not implemented yet)"
    );
    return createSystemStatusService;
}

// Records every query() call and delegates to the given behaviour.
function createFakePool(behaviour) {
    const calls = [];
    return {
        calls,
        query(...args) {
            calls.push(args);
            return behaviour();
        }
    };
}

// Real RabbitMQ is out of scope for the database tests: the injected
// factory always rejects, representing an unavailable broker.
async function unavailableConnectionFactory() {
    throw new Error("RabbitMQ unavailable in database tests");
}

// Returns the scripted monotonic values in order, then repeats the last one.
function scriptedNowMs(values) {
    let index = 0;
    return () => values[Math.min(index++, values.length - 1)];
}

// Rejects if the promise does not settle within the bound, so a missing
// service-level deadline fails this test instead of hanging it.
async function within(promise, boundMs, description) {
    let timer;
    try {
        return await Promise.race([
            promise,
            new Promise((resolve, reject) => {
                timer = setTimeout(
                    () => reject(new Error(`${description} did not settle within ${boundMs}ms`)),
                    boundMs
                );
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

test("createSystemStatusService is exported from the notifications public index", () => {
    requireSystemStatusFactory();
});

test("database health check runs SELECT 1 and reports UP with measured latency", async () => {
    const createService = requireSystemStatusFactory();
    const pool = createFakePool(async () => ({ rows: [{ "?column?": 1 }] }));
    const checkedAt = new Date("2026-12-16T10:00:00.000Z");

    const service = createService({
        pool,
        connectionFactory: unavailableConnectionFactory,
        timeoutMs: 1234,
        now: () => checkedAt,
        nowMs: scriptedNowMs([100, 112])
    });
    const status = await service.getSystemStatus();

    assert.equal(pool.calls.length, 1);
    assert.equal(pool.calls[0].length, 1);
    assert.deepEqual(pool.calls[0][0], { text: "SELECT 1", query_timeout: 1234 });
    assert.equal(status.database.status, "UP");
    assert.equal(status.database.latencyMs, 12);
    assert.equal(Number.isInteger(status.database.latencyMs), true);
    assert.equal(status.checkedAt, checkedAt.toISOString());
});

test("database latency is rounded to the nearest integer millisecond", async () => {
    const createService = requireSystemStatusFactory();
    const pool = createFakePool(async () => ({ rows: [{ "?column?": 1 }] }));

    const service = createService({
        pool,
        connectionFactory: unavailableConnectionFactory,
        timeoutMs: 1234,
        now: () => new Date("2026-12-16T10:00:00.000Z"),
        nowMs: scriptedNowMs([200, 207.6])
    });
    const status = await service.getSystemStatus();

    assert.equal(status.database.status, "UP");
    assert.equal(status.database.latencyMs, 8);
});

test("database failure resolves as DOWN with null latency and no leaked error details", async () => {
    const createService = requireSystemStatusFactory();
    const secret = "super-secret-db-password";
    const rawMessage = `connection failed host=db.internal password=${secret}`;
    const pool = createFakePool(async () => {
        throw new Error(rawMessage);
    });

    const service = createService({
        pool,
        connectionFactory: unavailableConnectionFactory,
        timeoutMs: 1234,
        now: () => new Date("2026-12-16T10:00:00.000Z"),
        nowMs: scriptedNowMs([0, 5])
    });
    const status = await service.getSystemStatus();

    assert.equal(status.database.status, "DOWN");
    assert.equal(status.database.latencyMs, null);
    const serialized = JSON.stringify(status);
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes(rawMessage), false);
});

test("database query that never resolves times out as DOWN via the service deadline", async () => {
    const createService = requireSystemStatusFactory();
    const pool = createFakePool(() => new Promise(() => {}));

    const service = createService({
        pool,
        connectionFactory: unavailableConnectionFactory,
        timeoutMs: 15,
        now: () => new Date("2026-12-16T10:00:00.000Z"),
        nowMs: scriptedNowMs([0, 5])
    });
    const status = await within(
        service.getSystemStatus(),
        1000,
        "getSystemStatus with a never-resolving database query"
    );

    assert.equal(status.database.status, "DOWN");
    assert.equal(status.database.latencyMs, null);
});

test("factory creation rejects invalid timeoutMs values with TypeError", () => {
    const createService = requireSystemStatusFactory();
    const pool = createFakePool(async () => ({ rows: [{ "?column?": 1 }] }));

    for (const timeoutMs of [0, -1, NaN, Infinity]) {
        assert.throws(
            () =>
                createService({
                    pool,
                    connectionFactory: unavailableConnectionFactory,
                    timeoutMs
                }),
            TypeError,
            `timeoutMs=${timeoutMs} must be rejected`
        );
    }
});

// ---------------------------------------------------------------------------
// RabbitMQ health tests (M3 RED). The service currently returns the
// intentional DOWN/[] stub and never invokes the injected connection
// factory, so healthy-path assertions fail on behaviour and negative-path
// assertions additionally verify the fakes were actually exercised.
// ---------------------------------------------------------------------------

const { QUEUE_NAME } = require("../../src/modules/notifications/events");
const SECOND_QUEUE_NAME = "notifications.audit-events";

// Healthy fake pool reused by every RabbitMQ test so database stays UP.
function createHealthyFakePool() {
    return createFakePool(async () => ({ rows: [{ "?column?": 1 }] }));
}

// Fake channel recording checkQueue/close calls. assertQueue and
// assertExchange record the attempt and throw immediately: a health
// check must never create queues or exchanges.
function createFakeChannel({ checkQueueBehaviour, closeError = null }) {
    const channel = {
        checkQueueCalls: [],
        closeCalls: 0,
        forbiddenCalls: [],
        async checkQueue(queueName) {
            channel.checkQueueCalls.push(queueName);
            return checkQueueBehaviour(queueName);
        },
        async close() {
            channel.closeCalls += 1;
            if (closeError) {
                throw closeError;
            }
        },
        assertQueue(...args) {
            channel.forbiddenCalls.push(["assertQueue", ...args]);
            throw new Error("assertQueue must not be called by the health check");
        },
        assertExchange(...args) {
            channel.forbiddenCalls.push(["assertExchange", ...args]);
            throw new Error("assertExchange must not be called by the health check");
        }
    };
    return channel;
}

// Builds a fake connection plus recording connection factory. Options:
// factoryError / createChannelError / checkQueueError / channelCloseError /
// connectionCloseError inject failures; queueResults maps queue names to
// amqplib-style { queue, messageCount, consumerCount } responses;
// createChannelBehaviour / connectionFactoryBehaviour replace the defaults
// (used by the timeout tests) and receive the harness for recording.
function createFakeRabbitHarness(options = {}) {
    const harness = {
        factoryCalls: [],
        checkQueueOrder: [],
        channels: [],
        connection: null,
        connectionFactory: null
    };

    const connection = {
        createChannelCalls: 0,
        closeCalls: 0,
        async createChannel() {
            connection.createChannelCalls += 1;
            if (options.createChannelError) {
                throw options.createChannelError;
            }
            if (options.createChannelBehaviour) {
                return options.createChannelBehaviour(harness, connection.createChannelCalls);
            }
            const channel = createFakeChannel({
                closeError: options.channelCloseError ?? null,
                checkQueueBehaviour: async (queueName) => {
                    harness.checkQueueOrder.push(queueName);
                    if (options.checkQueueError) {
                        throw options.checkQueueError;
                    }
                    return (
                        options.queueResults?.[queueName] ?? {
                            queue: queueName,
                            messageCount: 0,
                            consumerCount: 0
                        }
                    );
                }
            });
            harness.channels.push(channel);
            return channel;
        },
        async close() {
            connection.closeCalls += 1;
            if (options.connectionCloseError) {
                throw options.connectionCloseError;
            }
        }
    };
    harness.connection = connection;

    harness.connectionFactory = async (timeoutMs) => {
        harness.factoryCalls.push(timeoutMs);
        if (options.factoryError) {
            throw options.factoryError;
        }
        if (options.connectionFactoryBehaviour) {
            return options.connectionFactoryBehaviour(timeoutMs, harness);
        }
        return connection;
    };

    return harness;
}

// Builds a service with a healthy database and the given fake RabbitMQ harness.
function createRabbitService({ harness, queueNames, timeoutMs = 1234 }) {
    const createService = requireSystemStatusFactory();
    return createService({
        pool: createHealthyFakePool(),
        connectionFactory: harness.connectionFactory,
        ...(queueNames ? { queueNames } : {}),
        timeoutMs,
        now: () => new Date("2026-12-16T10:00:00.000Z"),
        nowMs: scriptedNowMs([0, 1])
    });
}

// Polls a condition briefly so cleanup initiated at the deadline can be
// observed without arbitrary long sleeps.
async function waitForCondition(condition, description) {
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
        if (condition()) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail(`timed out waiting for: ${description}`);
}

test("RabbitMQ healthy connection reports queue metrics and overall OK", async () => {
    const harness = createFakeRabbitHarness({
        queueResults: {
            [QUEUE_NAME]: { queue: QUEUE_NAME, messageCount: 3, consumerCount: 1 }
        }
    });
    const service = createRabbitService({ harness });

    const status = await service.getSystemStatus();

    assert.deepEqual(harness.factoryCalls, [1234]);
    assert.equal(harness.connection.createChannelCalls, 1);
    assert.equal(harness.channels.length, 1);
    assert.deepEqual(harness.channels[0].checkQueueCalls, [QUEUE_NAME]);
    assert.equal(status.rabbitmq.status, "UP");
    assert.deepEqual(status.rabbitmq.queues, [
        { name: QUEUE_NAME, messagesReady: 3, consumers: 1 }
    ]);
    assert.equal(status.database.status, "UP");
    assert.equal(status.status, "OK");
    assert.equal(harness.channels[0].closeCalls, 1);
    assert.equal(harness.connection.closeCalls, 1);
    assert.deepEqual(harness.channels[0].forbiddenCalls, []);
});

test("RabbitMQ zero consumers is informational and overall remains OK", async () => {
    const harness = createFakeRabbitHarness({
        queueResults: {
            [QUEUE_NAME]: { queue: QUEUE_NAME, messageCount: 0, consumerCount: 0 }
        }
    });
    const service = createRabbitService({ harness });

    const status = await service.getSystemStatus();

    assert.equal(status.rabbitmq.status, "UP");
    assert.deepEqual(status.rabbitmq.queues, [
        { name: QUEUE_NAME, messagesReady: 0, consumers: 0 }
    ]);
    assert.equal(status.rabbitmq.queues[0].consumers, 0);
    assert.equal(status.status, "OK");
});

test("RabbitMQ checks multiple queues on separate channels in order", async () => {
    const harness = createFakeRabbitHarness({
        queueResults: {
            [QUEUE_NAME]: { queue: QUEUE_NAME, messageCount: 2, consumerCount: 1 },
            [SECOND_QUEUE_NAME]: { queue: SECOND_QUEUE_NAME, messageCount: 5, consumerCount: 3 }
        }
    });
    const service = createRabbitService({
        harness,
        queueNames: [QUEUE_NAME, SECOND_QUEUE_NAME]
    });

    const status = await service.getSystemStatus();

    assert.deepEqual(harness.factoryCalls, [1234]);
    assert.deepEqual(harness.checkQueueOrder, [QUEUE_NAME, SECOND_QUEUE_NAME]);
    assert.equal(harness.connection.createChannelCalls, 2);
    assert.equal(harness.channels.length, 2);
    assert.notEqual(harness.channels[0], harness.channels[1]);
    assert.deepEqual(harness.channels[0].checkQueueCalls, [QUEUE_NAME]);
    assert.deepEqual(harness.channels[1].checkQueueCalls, [SECOND_QUEUE_NAME]);
    assert.deepEqual(status.rabbitmq.queues, [
        { name: QUEUE_NAME, messagesReady: 2, consumers: 1 },
        { name: SECOND_QUEUE_NAME, messagesReady: 5, consumers: 3 }
    ]);
    assert.equal(status.rabbitmq.status, "UP");
    assert.equal(status.status, "OK");
    assert.equal(harness.channels[0].closeCalls, 1);
    assert.equal(harness.channels[1].closeCalls, 1);
    assert.equal(harness.connection.closeCalls, 1);
    assert.deepEqual(harness.channels[0].forbiddenCalls, []);
    assert.deepEqual(harness.channels[1].forbiddenCalls, []);
});

test("RabbitMQ connection failure reports DOWN and preserves healthy DB", async () => {
    const secret = "super-secret-rabbit-password";
    const rawMessage = `connect failed amqp://paylink:${secret}@rabbitmq.internal`;
    const harness = createFakeRabbitHarness({ factoryError: new Error(rawMessage) });
    const service = createRabbitService({ harness });

    const status = await service.getSystemStatus();

    assert.deepEqual(harness.factoryCalls, [1234]);
    assert.equal(status.rabbitmq.status, "DOWN");
    assert.deepEqual(status.rabbitmq.queues, []);
    assert.equal(status.database.status, "UP");
    assert.equal(status.status, "DEGRADED");
    const serialized = JSON.stringify(status);
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes(rawMessage), false);
});

test("RabbitMQ channel creation failure reports DOWN and closes connection", async () => {
    const harness = createFakeRabbitHarness({
        createChannelError: new Error("channel creation refused by broker")
    });
    const service = createRabbitService({ harness });

    const status = await service.getSystemStatus();

    assert.deepEqual(harness.factoryCalls, [1234]);
    assert.equal(harness.connection.createChannelCalls, 1);
    assert.equal(status.rabbitmq.status, "DOWN");
    assert.deepEqual(status.rabbitmq.queues, []);
    assert.equal(status.database.status, "UP");
    assert.equal(status.status, "DEGRADED");
    assert.equal(harness.connection.closeCalls, 1);
});

test("RabbitMQ missing queue reports DOWN queues empty and closes channel and connection", async () => {
    const missingQueue = new Error("NOT_FOUND - no queue on this vhost");
    missingQueue.code = 404;
    const harness = createFakeRabbitHarness({ checkQueueError: missingQueue });
    const service = createRabbitService({ harness });

    const status = await service.getSystemStatus();

    assert.deepEqual(harness.factoryCalls, [1234]);
    assert.equal(harness.channels.length, 1);
    assert.deepEqual(harness.channels[0].checkQueueCalls, [QUEUE_NAME]);
    assert.equal(status.rabbitmq.status, "DOWN");
    assert.deepEqual(status.rabbitmq.queues, []);
    assert.equal(status.database.status, "UP");
    assert.equal(status.status, "DEGRADED");
    assert.equal(harness.channels[0].closeCalls, 1);
    assert.equal(harness.connection.closeCalls, 1);
    assert.deepEqual(harness.channels[0].forbiddenCalls, []);
});

test("RabbitMQ generic queue check failure reports DOWN and preserves health", async () => {
    const secret = "generic-broker-secret-detail";
    const rawMessage = `broker exploded while declaring queue (${secret})`;
    const harness = createFakeRabbitHarness({ checkQueueError: new Error(rawMessage) });
    const service = createRabbitService({ harness });

    const status = await service.getSystemStatus();

    assert.deepEqual(harness.factoryCalls, [1234]);
    assert.equal(harness.channels.length, 1);
    assert.deepEqual(harness.channels[0].checkQueueCalls, [QUEUE_NAME]);
    assert.equal(status.rabbitmq.status, "DOWN");
    assert.deepEqual(status.rabbitmq.queues, []);
    assert.equal(status.database.status, "UP");
    assert.equal(status.status, "DEGRADED");
    assert.equal(harness.channels[0].closeCalls, 1);
    assert.equal(harness.connection.closeCalls, 1);
    const serialized = JSON.stringify(status);
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes(rawMessage), false);
});

test("RabbitMQ connection attempt timeout reports DOWN and preserves health", async () => {
    const harness = createFakeRabbitHarness({
        connectionFactoryBehaviour: () => new Promise(() => {})
    });
    const service = createRabbitService({ harness, timeoutMs: 15 });

    const status = await within(
        service.getSystemStatus(),
        1000,
        "getSystemStatus with a never-resolving connection attempt"
    );

    assert.deepEqual(harness.factoryCalls, [15]);
    assert.equal(status.rabbitmq.status, "DOWN");
    assert.deepEqual(status.rabbitmq.queues, []);
    assert.equal(status.database.status, "UP");
    assert.equal(status.status, "DEGRADED");
});

test("RabbitMQ channel creation timeout initiates connection cleanup and reports DOWN", async () => {
    const harness = createFakeRabbitHarness({
        createChannelBehaviour: () => new Promise(() => {})
    });
    const service = createRabbitService({ harness, timeoutMs: 15 });

    const status = await within(
        service.getSystemStatus(),
        1000,
        "getSystemStatus with a never-resolving channel creation"
    );

    assert.deepEqual(harness.factoryCalls, [15]);
    assert.equal(harness.connection.createChannelCalls, 1);
    assert.equal(status.rabbitmq.status, "DOWN");
    assert.deepEqual(status.rabbitmq.queues, []);
    assert.equal(status.database.status, "UP");
    assert.equal(status.status, "DEGRADED");
    await waitForCondition(
        () => harness.connection.closeCalls >= 1,
        "connection cleanup after the channel creation timeout"
    );
});

test("RabbitMQ checkQueue timeout initiates channel and connection cleanup and reports DOWN", async () => {
    const harness = createFakeRabbitHarness({
        createChannelBehaviour: async (harnessRef) => {
            const channel = createFakeChannel({
                checkQueueBehaviour: (queueName) => {
                    harnessRef.checkQueueOrder.push(queueName);
                    return new Promise(() => {});
                }
            });
            harnessRef.channels.push(channel);
            return channel;
        }
    });
    const service = createRabbitService({ harness, timeoutMs: 15 });

    const status = await within(
        service.getSystemStatus(),
        1000,
        "getSystemStatus with a never-resolving queue check"
    );

    assert.deepEqual(harness.factoryCalls, [15]);
    assert.deepEqual(harness.checkQueueOrder, [QUEUE_NAME]);
    assert.equal(status.rabbitmq.status, "DOWN");
    assert.deepEqual(status.rabbitmq.queues, []);
    assert.equal(status.database.status, "UP");
    await waitForCondition(
        () => harness.channels[0]?.closeCalls >= 1,
        "channel cleanup after the queue check timeout"
    );
    await waitForCondition(
        () => harness.connection.closeCalls >= 1,
        "connection cleanup after the queue check timeout"
    );
});

test("RabbitMQ cleanup failures do not mask health results", async () => {
    const closeSecret = "close-failure-secret-detail";

    // Healthy check whose channel and connection close() both reject.
    const healthyHarness = createFakeRabbitHarness({
        queueResults: {
            [QUEUE_NAME]: { queue: QUEUE_NAME, messageCount: 1, consumerCount: 1 }
        },
        channelCloseError: new Error(`channel close failed (${closeSecret})`),
        connectionCloseError: new Error(`connection close failed (${closeSecret})`)
    });
    const healthyService = createRabbitService({ harness: healthyHarness });
    const healthyStatus = await healthyService.getSystemStatus();

    assert.equal(healthyStatus.rabbitmq.status, "UP");
    assert.equal(healthyStatus.status, "OK");
    assert.deepEqual(healthyStatus.rabbitmq.queues, [
        { name: QUEUE_NAME, messagesReady: 1, consumers: 1 }
    ]);
    assert.equal(healthyHarness.channels[0].closeCalls, 1);
    assert.equal(healthyHarness.connection.closeCalls, 1);
    assert.equal(JSON.stringify(healthyStatus).includes(closeSecret), false);

    // Failed check whose closes also reject: still a plain DOWN result.
    const failingHarness = createFakeRabbitHarness({
        checkQueueError: new Error("queue check refused by broker"),
        channelCloseError: new Error(`channel close failed (${closeSecret})`),
        connectionCloseError: new Error(`connection close failed (${closeSecret})`)
    });
    const failingService = createRabbitService({ harness: failingHarness });
    const failingStatus = await failingService.getSystemStatus();

    assert.equal(failingStatus.rabbitmq.status, "DOWN");
    assert.deepEqual(failingStatus.rabbitmq.queues, []);
    assert.equal(failingStatus.database.status, "UP");
    assert.equal(failingStatus.status, "DEGRADED");
    assert.equal(failingHarness.channels[0].closeCalls, 1);
    assert.equal(failingHarness.connection.closeCalls, 1);
    assert.equal(JSON.stringify(failingStatus).includes(closeSecret), false);
});
