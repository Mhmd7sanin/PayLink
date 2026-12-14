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

const { createApp } = require("../../src/app");
const appPool = require("../../src/db/pool");
const { createTestPool, resetTestDb } = require("../support/testDb");

let app;
let testPool;
let sequence = 0;

before(async () => {
    testPool = await createTestPool();
    app = createApp();
});

after(async () => {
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
            fullName: `Test User ${sequence}`,
            phone: `0100000${String(sequence).padStart(4, "0")}`,
            password: "password123",
            role
        })
        .expect(201);

    return response.body;
}

function authHeader(body) {
    return { Authorization: `Bearer ${body.accessToken}` };
}

test("register creates a BASIC customer with a zero wallet; duplicate phone is rejected", async () => {
    const registered = await registerUser();

    assert.equal(registered.account.role, "CUSTOMER");
    assert.equal(registered.account.verificationLevel, "BASIC");
    assert.equal(registered.account.accountStatus, "ACTIVE");

    const balance = await request(app)
        .get("/wallets/me/balance")
        .set(authHeader(registered))
        .expect(200);
    assert.deepEqual(
        { availableEGP: balance.body.availableEGP, heldEGP: balance.body.heldEGP },
        { availableEGP: "0.00", heldEGP: "0.00" }
    );

    await request(app)
        .post("/auth/register")
        .send({ fullName: "Duplicate", phone: "01000000001", password: "password123" })
        .expect(409);
});

test("short passwords and invalid roles are rejected", async () => {
    await request(app)
        .post("/auth/register")
        .send({ fullName: "Short", phone: "01000000999", password: "short" })
        .expect(400);

    await request(app)
        .post("/auth/register")
        .send({ fullName: "Bad Role", phone: "01000000998", password: "password123", role: "SUPERUSER" })
        .expect(400);
});

test("login accepts the right password and rejects wrong ones and missing tokens", async () => {
    const registered = await registerUser();

    const loggedIn = await request(app)
        .post("/auth/login")
        .send({ phone: registered.account.phone, password: "password123" })
        .expect(200);
    assert.equal(loggedIn.body.account.accountId, registered.account.accountId);

    await request(app)
        .post("/auth/login")
        .send({ phone: registered.account.phone, password: "wrong-password" })
        .expect(401);

    await request(app).get("/accounts/me").expect(401);
    await request(app).get("/accounts/me").set("Authorization", "Bearer invalid").expect(401);
});

test("card top-up credits the available balance and writes ledger + audit rows", async () => {
    const registered = await registerUser();

    const topUp = await request(app)
        .post("/wallets/me/topups")
        .set(authHeader(registered))
        .send({ amountEGP: "250.00", method: "CARD" })
        .expect(201);
    assert.equal(topUp.body.status, "COMPLETED");

    const balance = await request(app)
        .get("/wallets/me/balance")
        .set(authHeader(registered))
        .expect(200);
    assert.equal(balance.body.availableEGP, "250.00");
    assert.equal(balance.body.heldEGP, "0.00");

    const transactions = await request(app)
        .get("/wallets/me/transactions")
        .set(authHeader(registered))
        .expect(200);
    assert.equal(transactions.body.length, 1);
    assert.equal(transactions.body[0].entryType, "TOP_UP");
    assert.equal(transactions.body[0].amountEGP, "250.00");

    const audit = await testPool.query(
        "SELECT action FROM audit_log WHERE action = 'WALLET_TOP_UP'"
    );
    assert.equal(audit.rows.length, 1);
});

test("invalid top-up amounts and methods are rejected", async () => {
    const registered = await registerUser();

    for (const amountEGP of ["0.00", "-5.00", "abc"]) {
        await request(app)
            .post("/wallets/me/topups")
            .set(authHeader(registered))
            .send({ amountEGP, method: "CARD" })
            .expect(400);
    }

    await request(app)
        .post("/wallets/me/topups")
        .set(authHeader(registered))
        .send({ amountEGP: "10.00", method: "AGENT_CASH" })
        .expect(400);
});

test("verify upgrades a customer to VERIFIED and cannot be repeated", async () => {
    const registered = await registerUser();

    const verified = await request(app)
        .post("/accounts/me/verify")
        .set(authHeader(registered))
        .expect(200);
    assert.equal(verified.body.verificationLevel, "VERIFIED");

    await request(app).post("/accounts/me/verify").set(authHeader(registered)).expect(409);
});

test("agents credit customers by cash; customers cannot use the agent endpoint", async () => {
    const agent = await registerUser("AGENT");
    const customer = await registerUser("CUSTOMER");

    await request(app)
        .post(`/wallets/${customer.account.accountId}/topups`)
        .set(authHeader(agent))
        .send({ amountEGP: "100.00", method: "AGENT_CASH" })
        .expect(201);

    const balance = await request(app)
        .get("/wallets/me/balance")
        .set(authHeader(customer))
        .expect(200);
    assert.equal(balance.body.availableEGP, "100.00");

    await request(app)
        .post(`/wallets/${customer.account.accountId}/topups`)
        .set(authHeader(customer))
        .send({ amountEGP: "10.00", method: "AGENT_CASH" })
        .expect(403);
});

test("support can block/unblock accounts; customers cannot", async () => {
    const support = await registerUser("SUPPORT_EMPLOYEE");
    const customer = await registerUser("CUSTOMER");

    await request(app)
        .post(`/accounts/${customer.account.accountId}/block`)
        .set(authHeader(customer))
        .send({ reason: "self block attempt" })
        .expect(403);

    const blocked = await request(app)
        .post(`/accounts/${customer.account.accountId}/block`)
        .set(authHeader(support))
        .send({ reason: "fraud review" })
        .expect(200);
    assert.equal(blocked.body.accountStatus, "BLOCKED");

    const unblocked = await request(app)
        .post(`/accounts/${customer.account.accountId}/unblock`)
        .set(authHeader(support))
        .send({})
        .expect(200);
    assert.equal(unblocked.body.accountStatus, "ACTIVE");
});

test("support/admin accounts have no wallet endpoints (403 on me-balance)", async () => {
    const support = await registerUser("SUPPORT_EMPLOYEE");
    const admin = await registerUser("ADMIN");

    await request(app).get("/wallets/me/balance").set(authHeader(support)).expect(403);
    await request(app).get("/wallets/me/balance").set(authHeader(admin)).expect(403);
    await request(app).get("/wallets/me/transactions").set(authHeader(admin)).expect(403);
});

test("admin wallet transaction view requires a support/admin role and returns ledger rows", async () => {
    const support = await registerUser("SUPPORT_EMPLOYEE");
    const customer = await registerUser("CUSTOMER");

    await request(app)
        .post("/wallets/me/topups")
        .set(authHeader(customer))
        .send({ amountEGP: "75.50", method: "CARD" })
        .expect(201);

    await request(app)
        .get(`/admin/wallets/${customer.account.accountId}/transactions`)
        .set(authHeader(customer))
        .expect(403);

    const viewed = await request(app)
        .get(`/admin/wallets/${customer.account.accountId}/transactions`)
        .set(authHeader(support))
        .expect(200);
    assert.equal(viewed.body.length, 1);
    assert.equal(viewed.body[0].amountEGP, "75.50");
});
