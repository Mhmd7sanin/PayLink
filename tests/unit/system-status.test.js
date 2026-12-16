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
