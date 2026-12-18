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

test("applyTemporaryBlock persists blockedUntil, preserves ACTIVE status, and audits as a system action", async () => {
    const accountsService = require("../../src/modules/accounts");
    const customer = await registerUser("CUSTOMER");
    const accountId = customer.account.accountId;
    const blockedUntil = new Date(Date.now() + 10 * 60 * 1000);

    const updated = await accountsService.withTransaction((client) =>
        accountsService.applyTemporaryBlock(client, {
            accountId,
            blockedUntil,
            reason: "velocity test block"
        })
    );

    assert.equal(updated.accountStatus, "ACTIVE");
    assert.equal(updated.blockedUntil, blockedUntil.toISOString());

    const fetched = await accountsService.getAccountById(accountId);
    assert.equal(fetched.accountStatus, "ACTIVE");
    assert.equal(fetched.blockedUntil, blockedUntil.toISOString());

    const audit = await testPool.query(
        "SELECT actor_account_id, action, reason FROM audit_log WHERE action = 'ACCOUNT_TEMPORARILY_BLOCKED' AND target_id = $1",
        [accountId]
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].actor_account_id, null);
    assert.equal(audit.rows[0].reason, "velocity test block");
});

test("applyTemporaryBlock never overwrites a longer existing block with an earlier one", async () => {
    const accountsService = require("../../src/modules/accounts");
    const customer = await registerUser("CUSTOMER");
    const accountId = customer.account.accountId;
    const longer = new Date(Date.now() + 30 * 60 * 1000);
    const shorter = new Date(Date.now() + 5 * 60 * 1000);

    await accountsService.withTransaction((client) =>
        accountsService.applyTemporaryBlock(client, { accountId, blockedUntil: longer })
    );
    await accountsService.withTransaction((client) =>
        accountsService.applyTemporaryBlock(client, { accountId, blockedUntil: shorter })
    );

    const fetched = await accountsService.getAccountById(accountId);
    assert.equal(fetched.blockedUntil, longer.toISOString());
    assert.equal(fetched.accountStatus, "ACTIVE");
});

test("applyTemporaryBlock joins the caller transaction and rolls back with it", async () => {
    const accountsService = require("../../src/modules/accounts");
    const customer = await registerUser("CUSTOMER");
    const accountId = customer.account.accountId;

    await assert.rejects(
        accountsService.withTransaction(async (client) => {
            await accountsService.applyTemporaryBlock(client, {
                accountId,
                blockedUntil: new Date(Date.now() + 10 * 60 * 1000)
            });
            throw new Error("boom");
        }),
        /boom/
    );

    const fetched = await accountsService.getAccountById(accountId);
    assert.equal(fetched.blockedUntil, null);
});

test("applyTemporaryBlock validates client, blockedUntil, and account existence", async () => {
    const accountsService = require("../../src/modules/accounts");
    const customer = await registerUser("CUSTOMER");
    const accountId = customer.account.accountId;

    await assert.rejects(
        () => accountsService.applyTemporaryBlock(null, { accountId, blockedUntil: new Date() }),
        /applyTemporaryBlock requires a transaction client/
    );

    await assert.rejects(
        accountsService.withTransaction((client) =>
            accountsService.applyTemporaryBlock(client, { accountId, blockedUntil: "not-a-date" })
        ),
        /Invalid blockedUntil/
    );

    await assert.rejects(
        accountsService.withTransaction((client) =>
            accountsService.applyTemporaryBlock(client, {
                accountId: "00000000-0000-4000-8000-000000000000",
                blockedUntil: new Date()
            })
        ),
        (error) => error.statusCode === 404 && error.code === "ACCOUNT_NOT_FOUND"
    );
});

test("agent resolves the paying customer by phone (never a UUID); non-customers and unknown phones are 404", async () => {
    const agent = await registerUser("AGENT");
    const customer = await registerUser("CUSTOMER");
    const otherAgent = await registerUser("AGENT");

    const found = await request(app)
        .get(`/customers/by-phone/${encodeURIComponent(customer.account.phone)}`)
        .set(authHeader(agent))
        .expect(200);

    assert.equal(found.body.accountId, customer.account.accountId);
    assert.equal(found.body.fullName, customer.account.fullName);
    assert.equal(found.body.phone, customer.account.phone);
    assert.equal(found.body.role, "CUSTOMER");
    assert.equal(found.body.verificationLevel, "BASIC");
    assert.equal(found.body.passwordHash, undefined, "never returns a password hash");

    // A phone that belongs to an agent account is not a customer.
    const agentPhone = await request(app)
        .get(`/customers/by-phone/${encodeURIComponent(otherAgent.account.phone)}`)
        .set(authHeader(agent))
        .expect(404);
    assert.equal(agentPhone.body.error.code, "CUSTOMER_NOT_FOUND");

    const unknown = await request(app)
        .get("/customers/by-phone/01099999999")
        .set(authHeader(agent))
        .expect(404);
    assert.equal(unknown.body.error.code, "CUSTOMER_NOT_FOUND");

    // Customers cannot look up other accounts; anonymous callers are 401.
    await request(app)
        .get(`/customers/by-phone/${encodeURIComponent(customer.account.phone)}`)
        .set(authHeader(customer))
        .expect(403);
    await request(app)
        .get(`/customers/by-phone/${encodeURIComponent(customer.account.phone)}`)
        .expect(401);
});
