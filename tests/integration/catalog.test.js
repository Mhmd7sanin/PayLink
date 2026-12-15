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

const { test, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const { createApp } = require("../../src/app");
const appPool = require("../../src/db/pool");
const { createTestPool, resetTestDb } = require("../support/testDb");

const SEED = {
    electrocoBillerId: "10000000-0000-4000-8000-000000000001",
    aquacoServiceId: "20000000-0000-4000-8000-000000000002",
    topupnetServiceId: "20000000-0000-4000-8000-000000000003"
};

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

afterEach(async () => {
    // resetTestDb intentionally preserves catalog seeds; remove only the
    // TESTCO_-prefixed fixtures created by these tests (CASCADE cleans
    // their services and input fields).
    await testPool.query("DELETE FROM biller WHERE biller_code LIKE 'TESTCO_%'");
});

async function registerUser(role = "CUSTOMER") {
    sequence += 1;
    const response = await request(app)
        .post("/auth/register")
        .send({
            fullName: `Catalog User ${sequence}`,
            phone: `0110000${String(sequence).padStart(4, "0")}`,
            password: "password123",
            role
        })
        .expect(201);

    return response.body;
}

function authHeader(body) {
    return { Authorization: `Bearer ${body.accessToken}` };
}

async function insertTestBiller(status = "ACTIVE") {
    sequence += 1;
    const billerCode = `TESTCO_${String(sequence).padStart(3, "0")}`;
    const result = await testPool.query(
        "INSERT INTO biller (biller_code, name, status) VALUES ($1, $2, $3) RETURNING biller_id",
        [billerCode, `Test Biller ${sequence}`, status]
    );
    return { billerId: result.rows[0].biller_id, billerCode };
}

async function insertTestService(billerId, { name = "Test service", status = "ACTIVE" } = {}) {
    const result = await testPool.query(
        "INSERT INTO service (biller_id, name, category, status, description) VALUES ($1, $2, 'WATER', $3, 'test') RETURNING service_id",
        [billerId, name, status]
    );
    return result.rows[0].service_id;
}

async function insertTestField(serviceId, fieldKey, displayOrder) {
    await testPool.query(
        `INSERT INTO service_input_field (service_id, field_key, field_name, data_type, is_required, display_order)
         VALUES ($1, $2, $3, 'TEXT', TRUE, $4)`,
        [serviceId, fieldKey, fieldKey, displayOrder]
    );
}

test("GET /billers returns active billers without nested services", async () => {
    const customer = await registerUser();

    const response = await request(app)
        .get("/billers")
        .set(authHeader(customer))
        .expect(200);

    assert.ok(Array.isArray(response.body));
    const codes = response.body.map((b) => b.billerCode);
    assert.ok(codes.includes("ELECTROCO"));
    assert.ok(codes.includes("AQUACO"));
    assert.ok(codes.includes("TOPUPNET"));

    for (const biller of response.body) {
        assert.equal(biller.status, "ACTIVE");
        assert.equal("services" in biller, false);
        assert.equal("inputFields" in biller, false);
    }
});

test("GET endpoints require bearer authentication", async () => {
    await request(app).get("/billers").expect(401);
    await request(app).get(`/billers/${SEED.electrocoBillerId}/services`).expect(401);
    await request(app).get(`/services/${SEED.aquacoServiceId}`).expect(401);
    await request(app).get("/billers").set("Authorization", "Bearer invalid").expect(401);
});

test("disabled billers are hidden from non-admin users but visible to ADMIN", async () => {
    const { billerId, billerCode } = await insertTestBiller("DISABLED");
    const customer = await registerUser("CUSTOMER");
    const admin = await registerUser("ADMIN");

    const customerList = await request(app)
        .get("/billers")
        .set(authHeader(customer))
        .expect(200);
    assert.equal(customerList.body.some((b) => b.billerId === billerId), false);

    const adminList = await request(app)
        .get("/billers")
        .set(authHeader(admin))
        .expect(200);
    const found = adminList.body.find((b) => b.billerId === billerId);
    assert.ok(found);
    assert.equal(found.billerCode, billerCode);
    assert.equal(found.status, "DISABLED");
});

test("GET /billers/:billerId/services returns only that biller's services with inputFields", async () => {
    const customer = await registerUser();

    const response = await request(app)
        .get(`/billers/${SEED.electrocoBillerId}/services`)
        .set(authHeader(customer))
        .expect(200);

    assert.equal(response.body.length, 1);
    assert.equal(response.body[0].name, "Electricity bills");
    assert.equal(response.body[0].billerId, SEED.electrocoBillerId);
    assert.equal(response.body[0].inputFields.length, 1);
    assert.equal(response.body[0].inputFields[0].fieldKey, "meter_number");
});

test("inputFields are returned in displayOrder", async () => {
    const { billerId } = await insertTestBiller();
    const serviceId = await insertTestService(billerId);
    await insertTestField(serviceId, "second_field", 2);
    await insertTestField(serviceId, "first_field", 1);

    const customer = await registerUser();
    const response = await request(app)
        .get(`/billers/${billerId}/services`)
        .set(authHeader(customer))
        .expect(200);

    assert.equal(response.body.length, 1);
    assert.deepEqual(
        response.body[0].inputFields.map((f) => f.fieldKey),
        ["first_field", "second_field"]
    );
});

test("unknown biller id returns 404 for GET services-by-biller", async () => {
    const customer = await registerUser();
    const admin = await registerUser("ADMIN");

    await request(app)
        .get("/billers/99999999-9999-4999-8999-999999999999/services")
        .set(authHeader(customer))
        .expect(404);
    await request(app)
        .get("/billers/99999999-9999-4999-8999-999999999999/services")
        .set(authHeader(admin))
        .expect(404);
});

test("existing biller with no services returns 200 with an empty array", async () => {
    const { billerId } = await insertTestBiller();
    const customer = await registerUser();

    const response = await request(app)
        .get(`/billers/${billerId}/services`)
        .set(authHeader(customer))
        .expect(200);
    assert.deepEqual(response.body, []);
});

test("GET /services/:serviceId returns one service with its inputFields; unknown id is 404", async () => {
    const customer = await registerUser();

    const response = await request(app)
        .get(`/services/${SEED.aquacoServiceId}`)
        .set(authHeader(customer))
        .expect(200);
    assert.equal(response.body.serviceId, SEED.aquacoServiceId);
    assert.equal(response.body.inputFields[0].fieldKey, "meter_number");

    await request(app)
        .get("/services/99999999-9999-4999-8999-999999999999")
        .set(authHeader(customer))
        .expect(404);
});

test("disabled services are hidden from non-admin users but visible to ADMIN", async () => {
    const { billerId } = await insertTestBiller();
    const serviceId = await insertTestService(billerId, { status: "DISABLED" });
    const customer = await registerUser("CUSTOMER");
    const support = await registerUser("SUPPORT_EMPLOYEE");
    const admin = await registerUser("ADMIN");

    for (const user of [customer, support]) {
        const listed = await request(app)
            .get(`/billers/${billerId}/services`)
            .set(authHeader(user))
            .expect(200);
        assert.deepEqual(listed.body, []);

        await request(app)
            .get(`/services/${serviceId}`)
            .set(authHeader(user))
            .expect(404);
    }

    const adminListed = await request(app)
        .get(`/billers/${billerId}/services`)
        .set(authHeader(admin))
        .expect(200);
    assert.equal(adminListed.body.length, 1);
    assert.equal(adminListed.body[0].status, "DISABLED");

    const adminDetail = await request(app)
        .get(`/services/${serviceId}`)
        .set(authHeader(admin))
        .expect(200);
    assert.equal(adminDetail.body.status, "DISABLED");
});

test("non-admin users must not see services belonging to a disabled biller", async () => {
    const { billerId } = await insertTestBiller("DISABLED");
    const serviceId = await insertTestService(billerId);
    const customer = await registerUser("CUSTOMER");
    const admin = await registerUser("ADMIN");

    await request(app)
        .get(`/billers/${billerId}/services`)
        .set(authHeader(customer))
        .expect(404);
    await request(app)
        .get(`/services/${serviceId}`)
        .set(authHeader(customer))
        .expect(404);

    const adminListed = await request(app)
        .get(`/billers/${billerId}/services`)
        .set(authHeader(admin))
        .expect(200);
    assert.equal(adminListed.body.length, 1);

    const adminDetail = await request(app)
        .get(`/services/${serviceId}`)
        .set(authHeader(admin))
        .expect(200);
    assert.equal(adminDetail.body.billerId, billerId);
});

test("public catalog functions return only active, usable records", async () => {
    const catalog = require("../../src/modules/catalog");

    const billers = await catalog.listBillers();
    assert.ok(billers.every((b) => b.status === "ACTIVE"));
    assert.ok(billers.some((b) => b.billerCode === "ELECTROCO"));

    const services = await catalog.listServices(SEED.electrocoBillerId);
    assert.equal(services.length, 1);
    assert.equal(services[0].inputFields[0].fieldKey, "meter_number");

    await assert.rejects(
        catalog.listServices("99999999-9999-4999-8999-999999999999"),
        (error) => error.statusCode === 404
    );

    const { billerId } = await insertTestBiller("DISABLED");
    const disabledBillerServiceId = await insertTestService(billerId);

    await assert.rejects(
        catalog.listServices(billerId),
        (error) => error.statusCode === 404
    );
    await assert.rejects(
        catalog.getService(disabledBillerServiceId),
        (error) => error.statusCode === 404
    );
    await assert.rejects(
        catalog.getService("99999999-9999-4999-8999-999999999999"),
        (error) => error.statusCode === 404
    );

    const activeBiller = await insertTestBiller();
    const disabledServiceId = await insertTestService(activeBiller.billerId, { status: "DISABLED" });
    await assert.rejects(
        catalog.getService(disabledServiceId),
        (error) => error.statusCode === 404
    );
});

// --- Milestone 2: biller management -----------------------------------------

test("ADMIN can create a biller; row and BILLER_CREATED audit are persisted together", async () => {
    const admin = await registerUser("ADMIN");

    const response = await request(app)
        .post("/billers")
        .set(authHeader(admin))
        .send({ billerCode: "TESTCO_NEW1", name: "New Test Biller" })
        .expect(201);

    assert.equal(response.body.billerCode, "TESTCO_NEW1");
    assert.equal(response.body.name, "New Test Biller");
    assert.equal(response.body.status, "ACTIVE");
    assert.ok(response.body.billerId);

    const row = await testPool.query(
        "SELECT status FROM biller WHERE biller_code = 'TESTCO_NEW1'"
    );
    assert.equal(row.rows.length, 1);
    assert.equal(row.rows[0].status, "ACTIVE");

    const audit = await testPool.query(
        "SELECT actor_account_id, target_type, target_id FROM audit_log WHERE action = 'BILLER_CREATED'"
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].actor_account_id, admin.account.accountId);
    assert.equal(audit.rows[0].target_type, "Biller");
    assert.equal(audit.rows[0].target_id, response.body.billerId);
});

test("duplicate billerCode returns 409 and creates no second row", async () => {
    const admin = await registerUser("ADMIN");

    await request(app)
        .post("/billers")
        .set(authHeader(admin))
        .send({ billerCode: "TESTCO_DUP1", name: "First" })
        .expect(201);

    await request(app)
        .post("/billers")
        .set(authHeader(admin))
        .send({ billerCode: "TESTCO_DUP1", name: "Second" })
        .expect(409);

    const rows = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM biller WHERE biller_code = 'TESTCO_DUP1'"
    );
    assert.equal(rows.rows[0].count, 1);
});

test("invalid biller create input returns 400 and persists nothing", async () => {
    const admin = await registerUser("ADMIN");

    for (const body of [
        { billerCode: "TESTCO_BAD1" },
        { name: "No Code" },
        { billerCode: "   ", name: "Blank Code" },
        { billerCode: "TESTCO_BAD2", name: "" },
        { billerCode: 42, name: "Numeric Code" }
    ]) {
        await request(app)
            .post("/billers")
            .set(authHeader(admin))
            .send(body)
            .expect(400);
    }

    const rows = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM biller WHERE biller_code LIKE 'TESTCO_BAD%'"
    );
    assert.equal(rows.rows[0].count, 0);
});

test("non-admin roles get 403 and unauthenticated gets 401 on biller writes", async () => {
    const created = await insertTestBiller();
    const customer = await registerUser("CUSTOMER");
    const agent = await registerUser("AGENT");
    const support = await registerUser("SUPPORT_EMPLOYEE");

    for (const user of [customer, agent, support]) {
        await request(app)
            .post("/billers")
            .set(authHeader(user))
            .send({ billerCode: "TESTCO_NOPE1", name: "Forbidden" })
            .expect(403);
        await request(app)
            .patch(`/billers/${created.billerId}`)
            .set(authHeader(user))
            .send({ name: "Forbidden Rename" })
            .expect(403);
        await request(app)
            .post(`/billers/${created.billerId}/disable`)
            .set(authHeader(user))
            .send({})
            .expect(403);
    }

    await request(app)
        .post("/billers")
        .send({ billerCode: "TESTCO_NOPE2", name: "Anon" })
        .expect(401);

    const rows = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM biller WHERE biller_code LIKE 'TESTCO_NOPE%'"
    );
    assert.equal(rows.rows[0].count, 0);
});

test("ADMIN can update a biller (with audit); invalid patch is 400; unknown id is 404", async () => {
    const admin = await registerUser("ADMIN");
    const created = await request(app)
        .post("/billers")
        .set(authHeader(admin))
        .send({ billerCode: "TESTCO_UPD1", name: "Before" })
        .expect(201);

    const updated = await request(app)
        .patch(`/billers/${created.body.billerId}`)
        .set(authHeader(admin))
        .send({ name: "After" })
        .expect(200);
    assert.equal(updated.body.name, "After");
    assert.equal(updated.body.billerCode, "TESTCO_UPD1");

    const row = await testPool.query(
        "SELECT name FROM biller WHERE biller_id = $1",
        [created.body.billerId]
    );
    assert.equal(row.rows[0].name, "After");

    const audit = await testPool.query(
        "SELECT actor_account_id, target_id FROM audit_log WHERE action = 'BILLER_UPDATED'"
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].actor_account_id, admin.account.accountId);
    assert.equal(audit.rows[0].target_id, created.body.billerId);

    await request(app)
        .patch(`/billers/${created.body.billerId}`)
        .set(authHeader(admin))
        .send({ status: "BOGUS" })
        .expect(400);
    await request(app)
        .patch(`/billers/${created.body.billerId}`)
        .set(authHeader(admin))
        .send({ name: "  " })
        .expect(400);
    await request(app)
        .patch("/billers/99999999-9999-4999-8999-999999999999")
        .set(authHeader(admin))
        .send({ name: "Ghost" })
        .expect(404);
});

test("ADMIN can disable a biller without deleting it; repeated disable is safe", async () => {
    const admin = await registerUser("ADMIN");
    const created = await request(app)
        .post("/billers")
        .set(authHeader(admin))
        .send({ billerCode: "TESTCO_DIS1", name: "To Disable" })
        .expect(201);

    const disabled = await request(app)
        .post(`/billers/${created.body.billerId}/disable`)
        .set(authHeader(admin))
        .send({})
        .expect(200);
    assert.equal(disabled.body.status, "DISABLED");

    const row = await testPool.query(
        "SELECT status FROM biller WHERE biller_id = $1",
        [created.body.billerId]
    );
    assert.equal(row.rows.length, 1);
    assert.equal(row.rows[0].status, "DISABLED");

    const audit = await testPool.query(
        "SELECT actor_account_id, target_id FROM audit_log WHERE action = 'BILLER_DISABLED'"
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].actor_account_id, admin.account.accountId);
    assert.equal(audit.rows[0].target_id, created.body.billerId);

    const repeated = await request(app)
        .post(`/billers/${created.body.billerId}/disable`)
        .set(authHeader(admin))
        .send({})
        .expect(200);
    assert.equal(repeated.body.status, "DISABLED");

    const afterRepeat = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM biller WHERE biller_id = $1",
        [created.body.billerId]
    );
    assert.equal(afterRepeat.rows[0].count, 1);

    await request(app)
        .post("/billers/99999999-9999-4999-8999-999999999999/disable")
        .set(authHeader(admin))
        .send({})
        .expect(404);
});

test("public createBiller/updateBiller/disableBiller functions work and map errors", async () => {
    const catalog = require("../../src/modules/catalog");
    const admin = await registerUser("ADMIN");
    const actorAccountId = admin.account.accountId;

    const created = await catalog.createBiller(actorAccountId, {
        billerCode: "TESTCO_FN1",
        name: "Function Biller"
    });
    assert.equal(created.status, "ACTIVE");

    await assert.rejects(
        catalog.createBiller(actorAccountId, { billerCode: "TESTCO_FN1", name: "Dup" }),
        (error) => error.statusCode === 409
    );
    await assert.rejects(
        catalog.createBiller(actorAccountId, { billerCode: "", name: "Bad" }),
        (error) => error.statusCode === 400
    );

    const updated = await catalog.updateBiller(actorAccountId, created.billerId, { name: "Renamed" });
    assert.equal(updated.name, "Renamed");

    await assert.rejects(
        catalog.updateBiller(actorAccountId, "99999999-9999-4999-8999-999999999999", { name: "Ghost" }),
        (error) => error.statusCode === 404
    );

    const disabled = await catalog.disableBiller(actorAccountId, created.billerId);
    assert.equal(disabled.status, "DISABLED");
});

// --- Milestone 3: service management ----------------------------------------

test("ADMIN can create a service with inputFields; persisted in displayOrder with SERVICE_CREATED audit", async () => {
    const admin = await registerUser("ADMIN");
    const { billerId } = await insertTestBiller();

    const response = await request(app)
        .post("/services")
        .set(authHeader(admin))
        .send({
            billerId,
            name: "Metered water",
            category: "WATER",
            description: "Water by meter",
            inputFields: [
                { fieldKey: "second_key", fieldName: "Second", dataType: "TEXT", isRequired: false, displayOrder: 2 },
                { fieldKey: "first_key", fieldName: "First", dataType: "TEXT", isRequired: true, validationRule: "required digits", displayOrder: 1 }
            ]
        })
        .expect(201);

    assert.ok(response.body.serviceId);
    assert.equal(response.body.billerId, billerId);
    assert.equal(response.body.name, "Metered water");
    assert.equal(response.body.category, "WATER");
    assert.equal(response.body.status, "ACTIVE");
    assert.deepEqual(
        response.body.inputFields.map((f) => f.fieldKey),
        ["first_key", "second_key"]
    );
    assert.equal(response.body.inputFields[0].validationRule, "required digits");

    const serviceRow = await testPool.query(
        "SELECT category, status FROM service WHERE service_id = $1",
        [response.body.serviceId]
    );
    assert.equal(serviceRow.rows.length, 1);
    assert.equal(serviceRow.rows[0].category, "WATER");

    const fieldRows = await testPool.query(
        "SELECT field_key FROM service_input_field WHERE service_id = $1 ORDER BY display_order",
        [response.body.serviceId]
    );
    assert.deepEqual(fieldRows.rows.map((r) => r.field_key), ["first_key", "second_key"]);

    const audit = await testPool.query(
        "SELECT actor_account_id, target_type, target_id FROM audit_log WHERE action = 'SERVICE_CREATED'"
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].actor_account_id, admin.account.accountId);
    assert.equal(audit.rows[0].target_type, "Service");
    assert.equal(audit.rows[0].target_id, response.body.serviceId);
});

test("service can be created without inputFields (contract-optional, defaults to empty)", async () => {
    const admin = await registerUser("ADMIN");
    const { billerId } = await insertTestBiller();

    const response = await request(app)
        .post("/services")
        .set(authHeader(admin))
        .send({ billerId, name: "No fields service", category: "ELECTRICITY" })
        .expect(201);

    assert.deepEqual(response.body.inputFields, []);

    const fieldRows = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM service_input_field WHERE service_id = $1",
        [response.body.serviceId]
    );
    assert.equal(fieldRows.rows[0].count, 0);
});

test("creating a service under an unknown biller returns 404", async () => {
    const admin = await registerUser("ADMIN");

    await request(app)
        .post("/services")
        .set(authHeader(admin))
        .send({ billerId: "99999999-9999-4999-8999-999999999999", name: "Ghost service", category: "WATER" })
        .expect(404);
});

test("duplicate service name under same biller is 409; same name under another biller is allowed", async () => {
    const admin = await registerUser("ADMIN");
    const first = await insertTestBiller();
    const second = await insertTestBiller();

    await request(app)
        .post("/services")
        .set(authHeader(admin))
        .send({ billerId: first.billerId, name: "Dup service", category: "WATER" })
        .expect(201);

    await request(app)
        .post("/services")
        .set(authHeader(admin))
        .send({ billerId: first.billerId, name: "Dup service", category: "WATER" })
        .expect(409);

    await request(app)
        .post("/services")
        .set(authHeader(admin))
        .send({ billerId: second.billerId, name: "Dup service", category: "WATER" })
        .expect(201);

    const rows = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM service WHERE biller_id = $1 AND name = 'Dup service'",
        [first.billerId]
    );
    assert.equal(rows.rows[0].count, 1);
});

test("invalid category and invalid service input return 400 and persist nothing", async () => {
    const admin = await registerUser("ADMIN");
    const { billerId } = await insertTestBiller();

    const badBodies = [
        { billerId, name: "Bad category", category: "GAS" },
        { billerId, name: "  ", category: "WATER" },
        { billerId, category: "WATER" },
        { name: "No biller", category: "WATER" },
        { billerId, name: "Bad field key", category: "WATER", inputFields: [{ fieldName: "F", dataType: "TEXT" }] },
        { billerId, name: "Bad field name", category: "WATER", inputFields: [{ fieldKey: "k", dataType: "TEXT" }] },
        { billerId, name: "Bad data type", category: "WATER", inputFields: [{ fieldKey: "k", fieldName: "F" }] },
        { billerId, name: "Bad required flag", category: "WATER", inputFields: [{ fieldKey: "k", fieldName: "F", dataType: "TEXT", isRequired: "yes" }] },
        { billerId, name: "Bad order", category: "WATER", inputFields: [{ fieldKey: "k", fieldName: "F", dataType: "TEXT", displayOrder: 1.5 }] }
    ];
    for (const body of badBodies) {
        await request(app)
            .post("/services")
            .set(authHeader(admin))
            .send(body)
            .expect(400);
    }

    const rows = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM service WHERE biller_id = $1",
        [billerId]
    );
    assert.equal(rows.rows[0].count, 0);
});

test("duplicate inputField keys in one payload are rejected with 400 and no service row", async () => {
    const admin = await registerUser("ADMIN");
    const { billerId } = await insertTestBiller();

    await request(app)
        .post("/services")
        .set(authHeader(admin))
        .send({
            billerId,
            name: "Atomic fail service",
            category: "WATER",
            inputFields: [
                { fieldKey: "same_key", fieldName: "One", dataType: "TEXT" },
                { fieldKey: "same_key", fieldName: "Two", dataType: "TEXT" }
            ]
        })
        .expect(400);

    const rows = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM service WHERE biller_id = $1 AND name = 'Atomic fail service'",
        [billerId]
    );
    assert.equal(rows.rows[0].count, 0);
});

test("service creation rolls back completely when the audit write fails", async () => {
    const catalog = require("../../src/modules/catalog");
    const { billerId } = await insertTestBiller();

    // Nonexistent actor -> audit_log FK violation inside the transaction,
    // after the service + field inserts: everything must roll back.
    await assert.rejects(
        catalog.createService("99999999-9999-4999-8999-999999999999", {
            billerId,
            name: "Rollback service",
            category: "WATER",
            inputFields: [{ fieldKey: "meter_number", fieldName: "Meter", dataType: "TEXT" }]
        })
    );

    const rows = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM service WHERE biller_id = $1 AND name = 'Rollback service'",
        [billerId]
    );
    assert.equal(rows.rows[0].count, 0);
});

test("non-admin users cannot create services (403); missing/invalid auth is 401", async () => {
    const { billerId } = await insertTestBiller();
    const customer = await registerUser("CUSTOMER");
    const agent = await registerUser("AGENT");
    const support = await registerUser("SUPPORT_EMPLOYEE");
    const body = { billerId, name: "Forbidden service", category: "WATER" };

    for (const user of [customer, agent, support]) {
        await request(app).post("/services").set(authHeader(user)).send(body).expect(403);
    }
    await request(app).post("/services").send(body).expect(401);
    await request(app).post("/services").set("Authorization", "Bearer invalid").send(body).expect(401);

    const rows = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM service WHERE biller_id = $1",
        [billerId]
    );
    assert.equal(rows.rows[0].count, 0);
});

test("ADMIN can update supported service fields with SERVICE_UPDATED audit; inputFields unchanged by PATCH", async () => {
    const admin = await registerUser("ADMIN");
    const { billerId } = await insertTestBiller();
    const created = await request(app)
        .post("/services")
        .set(authHeader(admin))
        .send({
            billerId,
            name: "Before name",
            category: "WATER",
            description: "before",
            inputFields: [{ fieldKey: "meter_number", fieldName: "Meter", dataType: "TEXT", displayOrder: 1 }]
        })
        .expect(201);

    const updated = await request(app)
        .patch(`/services/${created.body.serviceId}`)
        .set(authHeader(admin))
        .send({
            name: "After name",
            category: "ELECTRICITY",
            description: "after"
        })
        .expect(200);

    assert.equal(updated.body.name, "After name");
    assert.equal(updated.body.category, "ELECTRICITY");
    assert.equal(updated.body.description, "after");
    assert.deepEqual(updated.body.inputFields.map((f) => f.fieldKey), ["meter_number"]);

    // A patch carrying inputFields alongside supported fields -> 400,
    // and neither the name nor the inputFields change.
    const mixed = await request(app)
        .patch(`/services/${created.body.serviceId}`)
        .set(authHeader(admin))
        .send({
            name: "Sneaky rename",
            inputFields: [{ fieldKey: "evil_key", fieldName: "Evil", dataType: "TEXT" }]
        })
        .expect(400);
    assert.equal(mixed.body.error.code, "VALIDATION_ERROR");
    assert.equal(mixed.body.error.message, "inputFields cannot be updated through PATCH");

    const afterMixed = await testPool.query(
        "SELECT name FROM service WHERE service_id = $1",
        [created.body.serviceId]
    );
    assert.equal(afterMixed.rows[0].name, "After name");

    const fieldRows = await testPool.query(
        "SELECT field_key FROM service_input_field WHERE service_id = $1",
        [created.body.serviceId]
    );
    assert.deepEqual(fieldRows.rows.map((r) => r.field_key), ["meter_number"]);

    // A patch carrying ONLY inputFields -> 400, still unchanged.
    await request(app)
        .patch(`/services/${created.body.serviceId}`)
        .set(authHeader(admin))
        .send({ inputFields: [{ fieldKey: "evil2", fieldName: "Evil", dataType: "TEXT" }] })
        .expect(400);

    const audit = await testPool.query(
        "SELECT actor_account_id, target_id FROM audit_log WHERE action = 'SERVICE_UPDATED'"
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].actor_account_id, admin.account.accountId);
    assert.equal(audit.rows[0].target_id, created.body.serviceId);
});

test("service update errors: unknown 404, invalid fields 400, duplicate rename 409, non-admin 403, anon 401", async () => {
    const admin = await registerUser("ADMIN");
    const customer = await registerUser("CUSTOMER");
    const { billerId } = await insertTestBiller();

    const first = await request(app)
        .post("/services")
        .set(authHeader(admin))
        .send({ billerId, name: "First service", category: "WATER" })
        .expect(201);
    await request(app)
        .post("/services")
        .set(authHeader(admin))
        .send({ billerId, name: "Second service", category: "WATER" })
        .expect(201);

    await request(app)
        .patch("/services/99999999-9999-4999-8999-999999999999")
        .set(authHeader(admin))
        .send({ name: "Ghost" })
        .expect(404);

    for (const patch of [{ category: "GAS" }, { status: "BOGUS" }, { name: "  " }, { description: 42 }]) {
        await request(app)
            .patch(`/services/${first.body.serviceId}`)
            .set(authHeader(admin))
            .send(patch)
            .expect(400);
    }

    await request(app)
        .patch(`/services/${first.body.serviceId}`)
        .set(authHeader(admin))
        .send({ name: "Second service" })
        .expect(409);

    await request(app)
        .patch(`/services/${first.body.serviceId}`)
        .set(authHeader(customer))
        .send({ name: "Forbidden" })
        .expect(403);
    await request(app)
        .patch(`/services/${first.body.serviceId}`)
        .send({ name: "Anon" })
        .expect(401);
});

test("ADMIN can disable and reactivate a service via PATCH status; disabled row remains in DB", async () => {
    const admin = await registerUser("ADMIN");
    const customer = await registerUser("CUSTOMER");
    const { billerId } = await insertTestBiller();
    const created = await request(app)
        .post("/services")
        .set(authHeader(admin))
        .send({ billerId, name: "Toggle service", category: "MOBILE_TOP_UP" })
        .expect(201);

    const disabled = await request(app)
        .patch(`/services/${created.body.serviceId}`)
        .set(authHeader(admin))
        .send({ status: "DISABLED" })
        .expect(200);
    assert.equal(disabled.body.status, "DISABLED");

    await request(app)
        .get(`/services/${created.body.serviceId}`)
        .set(authHeader(customer))
        .expect(404);

    const row = await testPool.query(
        "SELECT status FROM service WHERE service_id = $1",
        [created.body.serviceId]
    );
    assert.equal(row.rows.length, 1);
    assert.equal(row.rows[0].status, "DISABLED");

    const reactivated = await request(app)
        .patch(`/services/${created.body.serviceId}`)
        .set(authHeader(admin))
        .send({ status: "ACTIVE" })
        .expect(200);
    assert.equal(reactivated.body.status, "ACTIVE");

    await request(app)
        .get(`/services/${created.body.serviceId}`)
        .set(authHeader(customer))
        .expect(200);

    const audit = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM audit_log WHERE action = 'SERVICE_UPDATED' AND target_id = $1",
        [created.body.serviceId]
    );
    assert.equal(audit.rows[0].count, 2);
});

test("public createService/updateService functions work and map errors", async () => {
    const catalog = require("../../src/modules/catalog");
    const admin = await registerUser("ADMIN");
    const actorAccountId = admin.account.accountId;
    const { billerId } = await insertTestBiller();

    const created = await catalog.createService(actorAccountId, {
        billerId,
        name: "Function service",
        category: "WATER",
        inputFields: [{ fieldKey: "phone_number", fieldName: "Phone", dataType: "TEXT" }]
    });
    assert.equal(created.name, "Function service");
    assert.equal(created.inputFields.length, 1);
    assert.equal(created.inputFields[0].displayOrder, 1);

    await assert.rejects(
        catalog.createService(actorAccountId, { billerId, name: "Function service", category: "WATER" }),
        (error) => error.statusCode === 409
    );
    await assert.rejects(
        catalog.createService(actorAccountId, { billerId: "99999999-9999-4999-8999-999999999999", name: "Ghost", category: "WATER" }),
        (error) => error.statusCode === 404
    );
    await assert.rejects(
        catalog.createService(actorAccountId, { billerId, name: "Bad cat", category: "GAS" }),
        (error) => error.statusCode === 400
    );

    const updated = await catalog.updateService(actorAccountId, created.serviceId, { description: "fn updated" });
    assert.equal(updated.description, "fn updated");
    assert.equal(updated.inputFields.length, 1);

    await assert.rejects(
        catalog.updateService(actorAccountId, "99999999-9999-4999-8999-999999999999", { name: "Ghost" }),
        (error) => error.statusCode === 404
    );
});
