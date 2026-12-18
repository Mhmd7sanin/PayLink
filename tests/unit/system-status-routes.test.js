const test = require("node:test");
const assert = require("node:assert/strict");

const express = require("express");
const request = require("supertest");

const { createApp } = require("../../src/app");
const { createNotificationsRouter } = require("../../src/modules/notifications");
const { QUEUE_NAME } = require("../../src/modules/notifications/events");
const { signToken } = require("../../src/modules/accounts/auth/token");

// The notifications router is not exported yet (M5 RED). This helper fails
// each router test with a descriptive assertion instead of a TypeError
// from calling undefined, so every case stays independently discoverable.
function requireNotificationsRouter() {
    assert.equal(
        typeof createNotificationsRouter,
        "function",
        "createNotificationsRouter must be exported from src/modules/notifications/index.js (System Status router not implemented yet)"
    );
    return createNotificationsRouter;
}

const CHECKED_AT = "2026-12-16T10:00:00.000Z";

const OK_STATUS = {
    status: "OK",
    checkedAt: CHECKED_AT,
    database: { status: "UP", latencyMs: 12 },
    rabbitmq: {
        status: "UP",
        queues: [{ name: QUEUE_NAME, messagesReady: 3, consumers: 1 }]
    }
};

const DEGRADED_STATUS = {
    status: "DEGRADED",
    checkedAt: CHECKED_AT,
    database: { status: "UP", latencyMs: 12 },
    rabbitmq: { status: "DOWN", queues: [] }
};

// requireAuth also verifies the account in the database; this unit suite has
// none, so that single check is stubbed (its real behaviour is covered by the
// accounts integration tests).
const usersService = require("../../src/modules/accounts/users/users.service");
usersService.assertAccountActive = async () => ({});

// Real tokens from the accounts module for the signed role claim.
function tokenForRole(role) {
    return signToken({ accountId: "11111111-1111-4111-8111-111111111111", role });
}

function expiredToken() {
    return signToken(
        { accountId: "11111111-1111-4111-8111-111111111111", role: "ADMIN" },
        { expiresInSeconds: -10 }
    );
}

function authorization(token) {
    return { Authorization: `Bearer ${token}` };
}

// Counting fake for the injected getSystemStatus service function.
function createGetSystemStatusSpy(result) {
    const spy = {
        calls: 0,
        getSystemStatus: async () => {
            spy.calls += 1;
            return result;
        }
    };
    return spy;
}

// Small express app mounting the expected router, with the minimum
// error-handling middleware needed to reproduce the established
// { error: { code, message } } response structure from src/app.js.
function createRouterApp(getSystemStatus) {
    const createRouter = requireNotificationsRouter();
    const app = express();
    app.use(createRouter({ getSystemStatus }));
    app.use((error, req, res, next) => {
        void next; // 4-argument signature marks this as the error handler
        void req;
        if (error && error.statusCode && error.code) {
            return res.status(error.statusCode).json({
                error: { code: error.code, message: error.message }
            });
        }
        return res.status(500).json({
            error: { code: "INTERNAL_ERROR", message: "Internal server error" }
        });
    });
    return app;
}

// --- Router-level tests -------------------------------------------------

test("router rejects unauthenticated request with 401", async () => {
    const spy = createGetSystemStatusSpy(OK_STATUS);
    const app = createRouterApp(spy.getSystemStatus);

    const response = await request(app).get("/admin/system/status").expect(401);

    assert.equal(response.body.error.code, "UNAUTHORIZED");
});

test("router rejects malformed bearer token with 401", async () => {
    const spy = createGetSystemStatusSpy(OK_STATUS);
    const app = createRouterApp(spy.getSystemStatus);

    const response = await request(app)
        .get("/admin/system/status")
        .set("Authorization", "Bearer invalid")
        .expect(401);

    assert.equal(response.body.error.code, "INVALID_TOKEN");
});

test("router rejects expired token with 401", async () => {
    const spy = createGetSystemStatusSpy(OK_STATUS);
    const app = createRouterApp(spy.getSystemStatus);

    const response = await request(app)
        .get("/admin/system/status")
        .set(authorization(expiredToken()))
        .expect(401);

    assert.equal(response.body.error.code, "TOKEN_EXPIRED");
});

test("router rejects CUSTOMER role with 403", async () => {
    const spy = createGetSystemStatusSpy(OK_STATUS);
    const app = createRouterApp(spy.getSystemStatus);

    const response = await request(app)
        .get("/admin/system/status")
        .set(authorization(tokenForRole("CUSTOMER")))
        .expect(403);

    assert.equal(response.body.error.code, "FORBIDDEN");
});

test("router rejects AGENT role with 403", async () => {
    const spy = createGetSystemStatusSpy(OK_STATUS);
    const app = createRouterApp(spy.getSystemStatus);

    const response = await request(app)
        .get("/admin/system/status")
        .set(authorization(tokenForRole("AGENT")))
        .expect(403);

    assert.equal(response.body.error.code, "FORBIDDEN");
});

test("router returns 200 for SUPPORT_EMPLOYEE with the exact service response", async () => {
    const spy = createGetSystemStatusSpy(OK_STATUS);
    const app = createRouterApp(spy.getSystemStatus);

    const response = await request(app)
        .get("/admin/system/status")
        .set(authorization(tokenForRole("SUPPORT_EMPLOYEE")))
        .expect(200);

    assert.deepEqual(response.body, OK_STATUS);
});

test("router returns 200 for ADMIN with the exact service response", async () => {
    const spy = createGetSystemStatusSpy(OK_STATUS);
    const app = createRouterApp(spy.getSystemStatus);

    const response = await request(app)
        .get("/admin/system/status")
        .set(authorization(tokenForRole("ADMIN")))
        .expect(200);

    assert.deepEqual(response.body, OK_STATUS);
});

test("router passes a DEGRADED service response through unchanged with 200", async () => {
    const spy = createGetSystemStatusSpy(DEGRADED_STATUS);
    const app = createRouterApp(spy.getSystemStatus);

    const response = await request(app)
        .get("/admin/system/status")
        .set(authorization(tokenForRole("ADMIN")))
        .expect(200);

    assert.deepEqual(response.body, DEGRADED_STATUS);
});

test("router does not invoke getSystemStatus for unauthenticated requests", async () => {
    const spy = createGetSystemStatusSpy(OK_STATUS);
    const app = createRouterApp(spy.getSystemStatus);

    await request(app).get("/admin/system/status").expect(401);

    assert.equal(spy.calls, 0);
});

test("router does not invoke getSystemStatus for forbidden roles", async () => {
    const spy = createGetSystemStatusSpy(OK_STATUS);
    const app = createRouterApp(spy.getSystemStatus);

    await request(app)
        .get("/admin/system/status")
        .set(authorization(tokenForRole("CUSTOMER")))
        .expect(403);
    await request(app)
        .get("/admin/system/status")
        .set(authorization(tokenForRole("AGENT")))
        .expect(403);

    assert.equal(spy.calls, 0);
});

test("router invokes getSystemStatus exactly once per authorized request", async () => {
    const spy = createGetSystemStatusSpy(OK_STATUS);
    const app = createRouterApp(spy.getSystemStatus);

    await request(app)
        .get("/admin/system/status")
        .set(authorization(tokenForRole("ADMIN")))
        .expect(200);
    assert.equal(spy.calls, 1);

    await request(app)
        .get("/admin/system/status")
        .set(authorization(tokenForRole("SUPPORT_EMPLOYEE")))
        .expect(200);
    assert.equal(spy.calls, 2);
});

// --- Real application tests ---------------------------------------------
// The fakes below are compatible with the implemented
// createSystemStatusService interface. Deterministic clocks make the
// real-app response exactly assertable once M6 wires the DI seam.

function createFakePool() {
    const pool = {
        calls: [],
        query(...args) {
            pool.calls.push(args);
            return Promise.resolve({ rows: [{ "?column?": 1 }] });
        }
    };
    return pool;
}

function createFakeRabbit() {
    const channel = {
        checkQueueCalls: [],
        closeCalls: 0,
        async checkQueue(queueName) {
            channel.checkQueueCalls.push(queueName);
            return { queue: queueName, messageCount: 3, consumerCount: 1 };
        },
        async close() {
            channel.closeCalls += 1;
        }
    };
    const connection = {
        createChannelCalls: 0,
        closeCalls: 0,
        async createChannel() {
            connection.createChannelCalls += 1;
            return channel;
        },
        async close() {
            connection.closeCalls += 1;
        }
    };
    const rabbit = {
        factoryCalls: [],
        connection,
        channel,
        connectionFactory: async (timeoutMs) => {
            rabbit.factoryCalls.push(timeoutMs);
            return connection;
        }
    };
    return rabbit;
}

function createRealAppWithFakes() {
    let nowMsIndex = 0;
    const monotonicValues = [100, 112];
    const pool = createFakePool();
    const rabbit = createFakeRabbit();
    const app = createApp({
        systemStatusDependencies: {
            pool,
            connectionFactory: rabbit.connectionFactory,
            timeoutMs: 1234,
            now: () => new Date(CHECKED_AT),
            nowMs: () => monotonicValues[Math.min(nowMsIndex++, monotonicValues.length - 1)]
        }
    });
    return { app, pool, rabbit };
}

test("real app rejects unauthenticated request with 401 before health checks", async () => {
    const { app, pool, rabbit } = createRealAppWithFakes();

    const response = await request(app).get("/admin/system/status").expect(401);

    assert.equal(response.body.error.code, "UNAUTHORIZED");
    assert.equal(pool.calls.length, 0);
    assert.deepEqual(rabbit.factoryCalls, []);
});

test("real app rejects CUSTOMER with 403 before health checks", async () => {
    const { app, pool, rabbit } = createRealAppWithFakes();

    const response = await request(app)
        .get("/admin/system/status")
        .set(authorization(tokenForRole("CUSTOMER")))
        .expect(403);

    assert.equal(response.body.error.code, "FORBIDDEN");
    assert.equal(pool.calls.length, 0);
    assert.deepEqual(rabbit.factoryCalls, []);
});

test("real app rejects AGENT with 403 before health checks", async () => {
    const { app, pool, rabbit } = createRealAppWithFakes();

    const response = await request(app)
        .get("/admin/system/status")
        .set(authorization(tokenForRole("AGENT")))
        .expect(403);

    assert.equal(response.body.error.code, "FORBIDDEN");
    assert.equal(pool.calls.length, 0);
    assert.deepEqual(rabbit.factoryCalls, []);
});

test("real app returns 200 system status for ADMIN", async () => {
    const { app, pool, rabbit } = createRealAppWithFakes();

    const response = await request(app)
        .get("/admin/system/status")
        .set(authorization(tokenForRole("ADMIN")))
        .expect(200);

    assert.deepEqual(response.body, OK_STATUS);
    assert.equal(pool.calls.length, 1);
    assert.deepEqual(pool.calls[0], [{ text: "SELECT 1", query_timeout: 1234 }]);
    assert.deepEqual(rabbit.factoryCalls, [1234]);
    assert.deepEqual(rabbit.channel.checkQueueCalls, [QUEUE_NAME]);
});

test("real app returns 200 system status for SUPPORT_EMPLOYEE", async () => {
    const { app, pool, rabbit } = createRealAppWithFakes();

    const response = await request(app)
        .get("/admin/system/status")
        .set(authorization(tokenForRole("SUPPORT_EMPLOYEE")))
        .expect(200);

    assert.deepEqual(response.body, OK_STATUS);
    assert.equal(pool.calls.length, 1);
    assert.deepEqual(rabbit.factoryCalls, [1234]);
    assert.deepEqual(rabbit.channel.checkQueueCalls, [QUEUE_NAME]);
});
