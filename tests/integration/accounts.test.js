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

test("a blocked account cannot log in (any role) and gets ACCOUNT_BLOCKED; a wrong password stays 401", async () => {
    const admin = await registerUser("ADMIN");

    for (const role of ["CUSTOMER", "AGENT", "SUPPORT_EMPLOYEE"]) {
        const victim = await registerUser(role);
        const phone = victim.account.phone;

        await request(app)
            .post(`/accounts/${victim.account.accountId}/block`)
            .set(authHeader(admin))
            .send({ reason: "Blocked in a test" })
            .expect(200);

        const blocked = await request(app)
            .post("/auth/login")
            .send({ phone, password: "password123" })
            .expect(403);
        assert.equal(blocked.body.error.code, "ACCOUNT_BLOCKED");
        assert.match(blocked.body.error.message, /support/i);
        assert.equal(blocked.body.accessToken, undefined);

        // A wrong password on a blocked account is still a plain 401: the
        // block is only revealed after the credentials check.
        const wrong = await request(app)
            .post("/auth/login")
            .send({ phone, password: "not-the-password" })
            .expect(401);
        assert.equal(wrong.body.error.code, "INVALID_CREDENTIALS");

        await request(app)
            .post(`/accounts/${victim.account.accountId}/unblock`)
            .set(authHeader(admin))
            .send({})
            .expect(200);

        await request(app)
            .post("/auth/login")
            .send({ phone, password: "password123" })
            .expect(200);
    }
});

test("staff onboarding: support creates customers/agents, admin also support, never admins", async () => {
    const support = await registerUser("SUPPORT_EMPLOYEE");
    const admin = await registerUser("ADMIN");

    const createdCustomer = await request(app)
        .post("/admin/accounts")
        .set(authHeader(support))
        .send({ fullName: "Onboarded Customer", phone: "01000000901", password: "password123", role: "CUSTOMER", verificationLevel: "VERIFIED" })
        .expect(201);
    assert.equal(createdCustomer.body.role, "CUSTOMER");
    assert.equal(createdCustomer.body.verificationLevel, "VERIFIED");
    assert.equal(createdCustomer.body.accountStatus, "ACTIVE");
    assert.equal(createdCustomer.body.passwordHash, undefined);

    const wallet = await testPool.query("SELECT count(*)::int AS n FROM wallet WHERE account_id = $1", [createdCustomer.body.accountId]);
    assert.equal(wallet.rows[0].n, 1);

    await request(app)
        .post("/admin/accounts")
        .set(authHeader(support))
        .send({ fullName: "Onboarded Agent", phone: "01000000902", password: "password123", role: "AGENT" })
        .expect(201);

    // Support cannot create support (or anything above its own role).
    await request(app)
        .post("/admin/accounts")
        .set(authHeader(support))
        .send({ fullName: "Sneaky Support", phone: "01000000903", password: "password123", role: "SUPPORT_EMPLOYEE" })
        .expect(403);

    // Admin can create support (no wallet) but never admins.
    const createdSupport = await request(app)
        .post("/admin/accounts")
        .set(authHeader(admin))
        .send({ fullName: "Onboarded Support", phone: "01000000904", password: "password123", role: "SUPPORT_EMPLOYEE" })
        .expect(201);
    assert.equal(createdSupport.body.role, "SUPPORT_EMPLOYEE");
    const supportWallet = await testPool.query("SELECT count(*)::int AS n FROM wallet WHERE account_id = $1", [createdSupport.body.accountId]);
    assert.equal(supportWallet.rows[0].n, 0);

    await request(app)
        .post("/admin/accounts")
        .set(authHeader(admin))
        .send({ fullName: "Second Admin", phone: "01000000905", password: "password123", role: "ADMIN" })
        .expect(403);

    // Duplicate phone, short password, bad role/level, wrong roles.
    await request(app)
        .post("/admin/accounts")
        .set(authHeader(admin))
        .send({ fullName: "Dup", phone: "01000000901", password: "password123", role: "CUSTOMER" })
        .expect(409);
    await request(app)
        .post("/admin/accounts")
        .set(authHeader(admin))
        .send({ fullName: "Short", phone: "01000000906", password: "short", role: "CUSTOMER" })
        .expect(400);
    await request(app)
        .post("/admin/accounts")
        .set(authHeader(admin))
        .send({ fullName: "Bad level", phone: "01000000907", password: "password123", role: "CUSTOMER", verificationLevel: "GOLD" })
        .expect(400);
    await request(app)
        .post("/admin/accounts")
        .set(authHeader(await registerUser("CUSTOMER")))
        .send({ fullName: "Nope", phone: "01000000908", password: "password123", role: "CUSTOMER" })
        .expect(403);
    await request(app)
        .post("/admin/accounts")
        .send({ fullName: "Anon", phone: "01000000909", password: "password123", role: "CUSTOMER" })
        .expect(401);

    // The staff-created accounts are real logins, and the action is audited.
    await request(app)
        .post("/auth/login")
        .send({ phone: "01000000904", password: "password123" })
        .expect(200);
    const audit = await testPool.query(
        "SELECT count(*)::int AS n FROM audit_log WHERE action = 'ACCOUNT_CREATED_BY_STAFF'"
    );
    assert.equal(audit.rows[0].n, 3);
});

test("support/admin can switch a customer between BASIC and VERIFIED (audited); other roles cannot", async () => {
    const admin = await registerUser("ADMIN");
    const support = await registerUser("SUPPORT_EMPLOYEE");
    const customer = await registerUser("CUSTOMER");
    const accountId = customer.account.accountId;

    const toVerified = await request(app)
        .post(`/admin/customers/${accountId}/verification-level`)
        .set(authHeader(support))
        .send({ level: "VERIFIED" })
        .expect(200);
    assert.equal(toVerified.body.verificationLevel, "VERIFIED");

    const toBasic = await request(app)
        .post(`/admin/customers/${accountId}/verification-level`)
        .set(authHeader(admin))
        .send({ level: "basic" })
        .expect(200);
    assert.equal(toBasic.body.verificationLevel, "BASIC");

    const audits = await testPool.query(
        "SELECT count(*)::int AS n FROM audit_log WHERE action = 'ACCOUNT_VERIFICATION_CHANGED' AND target_id = $1",
        [accountId]
    );
    assert.equal(audits.rows[0].n, 2);

    // Invalid level, a non-customer target, and the wrong roles.
    await request(app).post(`/admin/customers/${accountId}/verification-level`).set(authHeader(admin)).send({ level: "GOLD" }).expect(400);
    await request(app).post(`/admin/customers/${accountId}/verification-level`).set(authHeader(admin)).send({}).expect(400);
    await request(app)
        .post(`/admin/customers/${(await registerUser("AGENT")).account.accountId}/verification-level`)
        .set(authHeader(admin))
        .send({ level: "VERIFIED" })
        .expect(400);
    await request(app).post(`/admin/customers/${accountId}/verification-level`).set(authHeader(customer)).send({ level: "VERIFIED" }).expect(403);
    await request(app).post(`/admin/customers/${accountId}/verification-level`).send({ level: "VERIFIED" }).expect(401);
});

test("a customer switches their own verification level both ways (audited); agents cannot", async () => {
    const customer = await registerUser("CUSTOMER");

    const verified = await request(app)
        .post("/accounts/me/verification-level")
        .set(authHeader(customer))
        .send({ level: "VERIFIED" })
        .expect(200);
    assert.equal(verified.body.verificationLevel, "VERIFIED");

    const backToBasic = await request(app)
        .post("/accounts/me/verification-level")
        .set(authHeader(customer))
        .send({ level: "BASIC" })
        .expect(200);
    assert.equal(backToBasic.body.verificationLevel, "BASIC");

    await request(app).post("/accounts/me/verification-level").set(authHeader(customer)).send({ level: "GOLD" }).expect(400);

    const agent = await registerUser("AGENT");
    await request(app).post("/accounts/me/verification-level").set(authHeader(agent)).send({ level: "VERIFIED" }).expect(403);

    const audits = await testPool.query(
        "SELECT count(*)::int AS n FROM audit_log WHERE action = 'ACCOUNT_VERIFICATION_CHANGED' AND target_id = $1",
        [customer.account.accountId]
    );
    assert.equal(audits.rows[0].n, 2);
});
