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

const ELECTROCO = {
    billerId: "10000000-0000-4000-8000-000000000001",
    serviceId: "20000000-0000-4000-8000-000000000001"
};
const SETTLEMENT_DATE = "2026-12-10";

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
            fullName: `Recon User ${sequence}`,
            phone: `0120000${String(sequence).padStart(4, "0")}`,
            password: "password123",
            role
        })
        .expect(201);
    return response.body;
}

function authHeader(body) {
    return { Authorization: `Bearer ${body.accessToken}` };
}

async function insertPayment({
    paymentReference,
    billerReference = "EC-000001",
    billAmount = "350.00",
    serviceFee = "2.50",
    status = "COMPLETED",
    createdAt = "2026-12-10T10:00:00Z",
    customer
}) {
    const wallet = await testPool.query(
        "SELECT wallet_id FROM wallet WHERE account_id = $1",
        [customer.account.accountId]
    );
    const inquiry = await testPool.query(
        `INSERT INTO bill_inquiry (customer_account_id, service_id, bill_amount, service_fee, total_amount)
         VALUES ($1, $2, $3, $4, $3::numeric + $4::numeric) RETURNING inquiry_id`,
        [customer.account.accountId, ELECTROCO.serviceId, billAmount, serviceFee]
    );
    const payment = await testPool.query(
        `INSERT INTO payment
             (inquiry_id, customer_account_id, wallet_id, service_id, payment_reference,
              biller_reference, bill_amount, service_fee, total_amount, status, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $7::numeric + $8::numeric, $9, $10)
         RETURNING payment_id`,
        [
            inquiry.rows[0].inquiry_id,
            customer.account.accountId,
            wallet.rows[0].wallet_id,
            ELECTROCO.serviceId,
            paymentReference,
            billerReference,
            billAmount,
            serviceFee,
            status,
            createdAt
        ]
    );
    return payment.rows[0].payment_id;
}

async function countRows(table) {
    const result = await testPool.query(`SELECT COUNT(*)::int AS count FROM ${table}`);
    return result.rows[0].count;
}

async function submitEntries(admin, entries, { billerId = ELECTROCO.billerId, settlementDate = SETTLEMENT_DATE } = {}) {
    const response = await request(app)
        .post("/reconciliation/settlements")
        .set(authHeader(admin))
        .send({ billerId, settlementDate, entries })
        .expect(201);
    return response.body;
}

function entryFor(paymentReference, billerReference, amountEGP = "350.00", extra = {}) {
    return { paymentReference, billerReference, amountEGP, paymentResult: "PAID", ...extra };
}

test("POST /reconciliation/settlements matches a payment and persists batch, entry, report and audit", async () => {
    const admin = await registerUser("ADMIN");
    const customer = await registerUser("CUSTOMER");
    const paymentId = await insertPayment({ paymentReference: "PAY-20261210-100001", customer });

    const response = await request(app)
        .post("/reconciliation/settlements")
        .set(authHeader(admin))
        .send({
            billerId: ELECTROCO.billerId,
            settlementDate: SETTLEMENT_DATE,
            fileName: "electroco-2026-12-10.csv",
            entries: [
                {
                    paymentReference: "PAY-20261210-100001",
                    billerReference: "EC-000001",
                    amountEGP: "350.00",
                    paymentResult: "PAID"
                }
            ]
        })
        .expect(201);

    assert.ok(response.body.reportId);
    assert.ok(response.body.batchId);
    assert.equal(response.body.reportDate, SETTLEMENT_DATE);
    assert.equal(response.body.status, "GENERATED");
    assert.deepEqual(response.body.discrepancies, []);

    const batch = await testPool.query(
        "SELECT biller_id, settlement_date::text AS settlement_date, status, file_name FROM settlement_batch WHERE batch_id = $1",
        [response.body.batchId]
    );
    assert.equal(batch.rows.length, 1);
    assert.equal(batch.rows[0].biller_id, ELECTROCO.billerId);
    assert.equal(batch.rows[0].settlement_date, SETTLEMENT_DATE);
    assert.equal(batch.rows[0].status, "PROCESSED");
    assert.equal(batch.rows[0].file_name, "electroco-2026-12-10.csv");

    const entry = await testPool.query(
        `SELECT payment_reference, biller_reference, amount::text AS amount, payment_result,
                matched_payment_id, match_status
         FROM settlement_entry WHERE batch_id = $1`,
        [response.body.batchId]
    );
    assert.equal(entry.rows.length, 1);
    assert.equal(entry.rows[0].payment_reference, "PAY-20261210-100001");
    assert.equal(entry.rows[0].biller_reference, "EC-000001");
    assert.equal(entry.rows[0].amount, "350.00");
    assert.equal(entry.rows[0].payment_result, "PAID");
    assert.equal(entry.rows[0].matched_payment_id, paymentId);
    assert.equal(entry.rows[0].match_status, "MATCHED");

    const report = await testPool.query(
        "SELECT generated_by_account_id FROM reconciliation_report WHERE report_id = $1",
        [response.body.reportId]
    );
    assert.equal(report.rows.length, 1);
    assert.equal(report.rows[0].generated_by_account_id, admin.account.accountId);
    assert.equal(await countRows("reconciliation_discrepancy"), 0);

    const audit = await testPool.query(
        "SELECT target_id FROM audit_log WHERE action = 'SETTLEMENT_PROCESSED'"
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].target_id, response.body.batchId);
});

test("GET /reconciliation/reports/:reportId returns a persisted report to SUPPORT/ADMIN, 403 customer, 401 anon, 404 unknown", async () => {
    const admin = await registerUser("ADMIN");
    const support = await registerUser("SUPPORT_EMPLOYEE");
    const customer = await registerUser("CUSTOMER");
    await insertPayment({ paymentReference: "PAY-20261210-100002", customer });

    const submitted = await request(app)
        .post("/reconciliation/settlements")
        .set(authHeader(admin))
        .send({
            billerId: ELECTROCO.billerId,
            settlementDate: SETTLEMENT_DATE,
            entries: [
                { paymentReference: "PAY-20261210-100002", billerReference: "EC-000001", amountEGP: "340.00" }
            ]
        })
        .expect(201);

    const fetched = await request(app)
        .get(`/reconciliation/reports/${submitted.body.reportId}`)
        .set(authHeader(support))
        .expect(200);
    assert.equal(fetched.body.reportId, submitted.body.reportId);
    assert.equal(fetched.body.discrepancies.length, 1);
    assert.equal(fetched.body.discrepancies[0].discrepancyType, "AMOUNT_MISMATCH");
    assert.equal(fetched.body.discrepancies[0].expectedAmountEGP, "350.00");
    assert.equal(fetched.body.discrepancies[0].actualAmountEGP, "340.00");
    assert.equal(fetched.body.discrepancies[0].status, "OPEN");

    await request(app)
        .get(`/reconciliation/reports/${submitted.body.reportId}`)
        .set(authHeader(customer))
        .expect(403);
    await request(app).get(`/reconciliation/reports/${submitted.body.reportId}`).expect(401);
    await request(app)
        .get("/reconciliation/reports/99999999-9999-4999-8999-999999999999")
        .set(authHeader(admin))
        .expect(404);
});

test("amount mismatch, unknown payment and missing settlement entries are persisted as discrepancies", async () => {
    const admin = await registerUser("ADMIN");
    const customer = await registerUser("CUSTOMER");
    const matchedRefPayment = await insertPayment({
        paymentReference: "PAY-20261210-100003",
        createdAt: "2026-12-10T09:00:00Z",
        customer
    });
    const missingPayment = await insertPayment({
        paymentReference: "PAY-20261210-100004",
        billerReference: "EC-000004",
        billAmount: "100.00",
        createdAt: "2026-12-10T11:00:00Z",
        customer
    });

    const response = await request(app)
        .post("/reconciliation/settlements")
        .set(authHeader(admin))
        .send({
            billerId: ELECTROCO.billerId,
            settlementDate: SETTLEMENT_DATE,
            entries: [
                { paymentReference: "PAY-20261210-100003", billerReference: "EC-000001", amountEGP: "340.00" },
                { paymentReference: "PAY-20261210-999999", billerReference: "EC-999999", amountEGP: "10.00" }
            ]
        })
        .expect(201);

    const byType = Object.fromEntries(response.body.discrepancies.map((d) => [d.discrepancyType, d]));
    assert.equal(byType.AMOUNT_MISMATCH.paymentId, matchedRefPayment);
    assert.equal(byType.PAYMENT_NOT_FOUND.paymentId, null);
    assert.equal(byType.PAYMENT_NOT_FOUND.paymentReference, "PAY-20261210-999999");
    assert.equal(byType.MISSING_SETTLEMENT_ENTRY.paymentId, missingPayment);
    assert.equal(byType.MISSING_SETTLEMENT_ENTRY.settlementEntryId, null);

    const persisted = await testPool.query(
        "SELECT discrepancy_type, payment_id, settlement_entry_id FROM reconciliation_discrepancy ORDER BY discrepancy_type"
    );
    assert.equal(persisted.rows.length, 3);
    const amountRow = persisted.rows.find((r) => r.discrepancy_type === "AMOUNT_MISMATCH");
    assert.ok(amountRow.settlement_entry_id);
    const entry = await testPool.query(
        "SELECT matched_payment_id, match_status FROM settlement_entry WHERE payment_reference = 'PAY-20261210-100003'"
    );
    assert.equal(entry.rows[0].matched_payment_id, null);
    assert.equal(entry.rows[0].match_status, "DIFFERENCE");
});

test("an entry without paymentReference follows Option B: no fallback matching, MISSING_PAYMENT_REFERENCE plus MISSING_SETTLEMENT_ENTRY", async () => {
    const admin = await registerUser("ADMIN");
    const customer = await registerUser("CUSTOMER");
    await insertPayment({ paymentReference: "PAY-20261210-100005", customer });

    const response = await request(app)
        .post("/reconciliation/settlements")
        .set(authHeader(admin))
        .send({
            billerId: ELECTROCO.billerId,
            settlementDate: SETTLEMENT_DATE,
            // Frontend demo shape: billerReference + amount + paymentResult only.
            entries: [{ billerReference: "EC-000001", amountEGP: "350.00", paymentResult: "PAID" }]
        })
        .expect(201);

    const types = response.body.discrepancies.map((d) => d.discrepancyType).sort();
    assert.deepEqual(types, ["MISSING_PAYMENT_REFERENCE", "MISSING_SETTLEMENT_ENTRY"]);

    const entry = await testPool.query(
        "SELECT payment_reference, matched_payment_id, match_status FROM settlement_entry"
    );
    assert.equal(entry.rows[0].payment_reference, null);
    assert.equal(entry.rows[0].matched_payment_id, null);
    assert.equal(entry.rows[0].match_status, "DIFFERENCE");
});

test("duplicate settlement entries for one payment are all flagged DUPLICATE_SETTLEMENT_ENTRY and none is matched", async () => {
    const admin = await registerUser("ADMIN");
    const customer = await registerUser("CUSTOMER");
    const paymentId = await insertPayment({ paymentReference: "PAY-20261210-100006", customer });

    const entry = { paymentReference: "PAY-20261210-100006", billerReference: "EC-000001", amountEGP: "350.00" };
    const response = await request(app)
        .post("/reconciliation/settlements")
        .set(authHeader(admin))
        .send({ billerId: ELECTROCO.billerId, settlementDate: SETTLEMENT_DATE, entries: [entry, entry] })
        .expect(201);

    assert.equal(response.body.discrepancies.length, 2);
    assert.ok(response.body.discrepancies.every((d) => d.discrepancyType === "DUPLICATE_SETTLEMENT_ENTRY"));
    assert.ok(response.body.discrepancies.every((d) => d.paymentId === paymentId));

    const entries = await testPool.query(
        "SELECT matched_payment_id, match_status FROM settlement_entry ORDER BY settlement_entry_id"
    );
    assert.equal(entries.rows.length, 2);
    assert.ok(entries.rows.every((r) => r.matched_payment_id === null && r.match_status === "DIFFERENCE"));

    const payment = await testPool.query("SELECT status FROM payment WHERE payment_id = $1", [paymentId]);
    assert.equal(payment.rows[0].status, "COMPLETED");
});

test("GET /admin/reconciliation/batches lists batches newest first with reportId and discrepancyCount (SUPPORT/ADMIN)", async () => {
    const admin = await registerUser("ADMIN");
    const support = await registerUser("SUPPORT_EMPLOYEE");
    const customer = await registerUser("CUSTOMER");
    await insertPayment({ paymentReference: "PAY-20261210-100007", customer });

    const first = await request(app)
        .post("/reconciliation/settlements")
        .set(authHeader(admin))
        .send({
            billerId: ELECTROCO.billerId,
            settlementDate: SETTLEMENT_DATE,
            entries: [{ paymentReference: "PAY-20261210-100007", billerReference: "EC-000001", amountEGP: "350.00" }]
        })
        .expect(201);
    const second = await request(app)
        .post("/reconciliation/settlements")
        .set(authHeader(admin))
        .send({
            billerId: ELECTROCO.billerId,
            settlementDate: SETTLEMENT_DATE,
            entries: [{ paymentReference: "PAY-20261210-999998", billerReference: "EC-999998", amountEGP: "5.00" }]
        })
        .expect(201);

    const listed = await request(app)
        .get("/admin/reconciliation/batches")
        .set(authHeader(support))
        .expect(200);
    assert.equal(listed.body.length, 2);
    assert.equal(listed.body[0].batchId, second.body.batchId);
    assert.equal(listed.body[0].reportId, second.body.reportId);
    assert.ok(listed.body[0].discrepancyCount >= 1);
    assert.equal(listed.body[1].batchId, first.body.batchId);
    assert.equal(listed.body[1].reportId, first.body.reportId);
    assert.equal(listed.body[1].discrepancyCount, 0);
    assert.equal(listed.body[1].settlementDate, SETTLEMENT_DATE);
    assert.equal(listed.body[1].status, "PROCESSED");

    await request(app).get("/admin/reconciliation/batches").set(authHeader(customer)).expect(403);
    await request(app).get("/admin/reconciliation/batches").expect(401);
});

test("GET /admin/reports/daily-summary aggregates fees/commissions/failures per biller for the date (ADMIN only)", async () => {
    const admin = await registerUser("ADMIN");
    const support = await registerUser("SUPPORT_EMPLOYEE");
    const customer = await registerUser("CUSTOMER");
    const agent = await registerUser("AGENT");

    const completed = await insertPayment({ paymentReference: "PAY-20261210-100008", customer });
    await insertPayment({
        paymentReference: "PAY-20261210-100009",
        billerReference: "EC-000009",
        billAmount: "100.00",
        status: "FAILED",
        customer
    });
    await insertPayment({
        paymentReference: "PAY-20261211-100010",
        billerReference: "EC-000010",
        createdAt: "2026-12-11T10:00:00Z",
        customer
    });
    await testPool.query(
        `INSERT INTO commission (payment_id, agent_account_id, rate, amount, status)
         VALUES ($1, $2, 1.5000, 5.00, 'CREDITED')`,
        [completed, agent.account.accountId]
    );

    // 22:30 UTC on the 10th is 00:30 on the 11th in Africa/Cairo: the
    // business day (not the UTC day) decides which summary owns it.
    await insertPayment({
        paymentReference: "PAY-20261210-100011",
        billerReference: "EC-000011",
        createdAt: "2026-12-10T22:30:00Z",
        customer
    });

    const summary = await request(app)
        .get(`/admin/reports/daily-summary?date=${SETTLEMENT_DATE}`)
        .set(authHeader(admin))
        .expect(200);
    assert.equal(summary.body.reportDate, SETTLEMENT_DATE);
    const electroco = summary.body.billers.find((b) => b.billerCode === "ELECTROCO");
    assert.ok(electroco);
    assert.equal(electroco.billerId, ELECTROCO.billerId);
    assert.equal(electroco.paymentCount, 2);
    assert.equal(electroco.totalFeesEGP, "2.50");
    assert.equal(electroco.totalCommissionsEGP, "5.00");
    // Net fee income = fees - agent commissions (exact decimal, may be negative).
    assert.equal(electroco.netFeeIncomeEGP, "-2.50");
    assert.equal(electroco.failureCount, 1);
    assert.equal(summary.body.totals.totalFeesEGP, "2.50");
    assert.equal(summary.body.totals.totalCommissionsEGP, "5.00");
    assert.equal(summary.body.totals.netFeeIncomeEGP, "-2.50");
    assert.equal(summary.body.totals.paymentCount, electroco.paymentCount);

    // The Cairo day: the 11th owns the 00:30-local payment (plus the one
    // created at 10:00Z on the 11th); the 10th's count is unchanged.
    const eleventh = await request(app)
        .get("/admin/reports/daily-summary?date=2026-12-11")
        .set(authHeader(admin))
        .expect(200);
    assert.equal(eleventh.body.billers.find((b) => b.billerCode === "ELECTROCO").paymentCount, 2);

    await request(app)
        .get(`/admin/reports/daily-summary?date=${SETTLEMENT_DATE}`)
        .set(authHeader(support))
        .expect(403);

    const defaulted = await request(app)
        .get("/admin/reports/daily-summary")
        .set(authHeader(admin))
        .expect(200);
    assert.match(defaulted.body.reportDate, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(Array.isArray(defaulted.body.billers));

    await request(app)
        .get("/admin/reports/daily-summary?date=not-a-date")
        .set(authHeader(admin))
        .expect(400);
});

test("invalid settlement batches return 400/404 and persist nothing (transaction rollback)", async () => {
    const admin = await registerUser("ADMIN");
    const customer = await registerUser("CUSTOMER");
    await insertPayment({ paymentReference: "PAY-20261210-100011", customer });

    const base = { billerId: ELECTROCO.billerId, settlementDate: SETTLEMENT_DATE };
    for (const body of [
        { ...base, entries: [{ paymentReference: "PAY-20261210-100011", billerReference: "EC-000001", amountEGP: "10.001" }] },
        { ...base, entries: [{ paymentReference: "PAY-20261210-100011", amountEGP: "350.00" }] },
        { ...base, entries: [{ paymentReference: "PAY-20261210-100011", billerReference: "EC-000001", amountEGP: "-1.00" }] },
        { ...base, entries: "not-an-array" },
        { billerId: ELECTROCO.billerId, settlementDate: "10/12/2026", entries: [] },
        { settlementDate: SETTLEMENT_DATE, entries: [] }
    ]) {
        await request(app).post("/reconciliation/settlements").set(authHeader(admin)).send(body).expect(400);
    }

    await request(app)
        .post("/reconciliation/settlements")
        .set(authHeader(admin))
        .send({ billerId: "99999999-9999-4999-8999-999999999999", settlementDate: SETTLEMENT_DATE, entries: [] })
        .expect(404);

    assert.equal(await countRows("settlement_batch"), 0);
    assert.equal(await countRows("settlement_entry"), 0);
    assert.equal(await countRows("reconciliation_report"), 0);
    assert.equal(await countRows("reconciliation_discrepancy"), 0);
});

test("settlement submission rolls back batch/report when the audit write fails inside the transaction", async () => {
    const reconciliation = require("../../src/modules/reconciliation");
    const customer = await registerUser("CUSTOMER");
    await insertPayment({ paymentReference: "PAY-20261210-100012", customer });

    await assert.rejects(
        reconciliation.submitSettlement(
            {
                billerId: ELECTROCO.billerId,
                settlementDate: SETTLEMENT_DATE,
                entries: [
                    { paymentReference: "PAY-20261210-100012", billerReference: "EC-000001", amountEGP: "350.00" }
                ]
            },
            { actorAccountId: "99999999-9999-4999-8999-999999999999" }
        )
    );

    assert.equal(await countRows("settlement_batch"), 0);
    assert.equal(await countRows("settlement_entry"), 0);
    assert.equal(await countRows("reconciliation_report"), 0);
});

test("settlement submission and reporting are restricted to SUPPORT_EMPLOYEE/ADMIN", async () => {
    const customer = await registerUser("CUSTOMER");
    const agent = await registerUser("AGENT");
    const body = { billerId: ELECTROCO.billerId, settlementDate: SETTLEMENT_DATE, entries: [] };

    for (const user of [customer, agent]) {
        await request(app).post("/reconciliation/settlements").set(authHeader(user)).send(body).expect(403);
    }
    await request(app).post("/reconciliation/settlements").send(body).expect(401);
    await request(app)
        .post("/reconciliation/settlements")
        .set("Authorization", "Bearer invalid")
        .send(body)
        .expect(401);

    assert.equal(await countRows("settlement_batch"), 0);
});

test("public service functions submitSettlement/getReport/getDailySummary/listSettlementBatches work directly", async () => {
    const reconciliation = require("../../src/modules/reconciliation");
    const customer = await registerUser("CUSTOMER");
    await insertPayment({ paymentReference: "PAY-20261210-100013", customer });

    const report = await reconciliation.submitSettlement({
        billerId: ELECTROCO.billerId,
        settlementDate: SETTLEMENT_DATE,
        entries: [{ paymentReference: "PAY-20261210-100013", billerReference: "EC-000001", amountEGP: "350.00" }]
    });
    assert.equal(report.status, "GENERATED");
    assert.deepEqual(report.discrepancies, []);

    const fetched = await reconciliation.getReport(report.reportId);
    assert.equal(fetched.reportId, report.reportId);

    const batches = await reconciliation.listSettlementBatches();
    assert.equal(batches.length, 1);
    assert.equal(batches[0].reportId, report.reportId);

    const summary = await reconciliation.getDailySummary(SETTLEMENT_DATE);
    assert.equal(summary.reportDate, SETTLEMENT_DATE);
    assert.ok(summary.billers.some((b) => b.billerCode === "ELECTROCO"));

    await assert.rejects(
        reconciliation.getReport("99999999-9999-4999-8999-999999999999"),
        (error) => error.statusCode === 404
    );
});

test("repeated API submission with the same submissionId returns the same report and creates one batch only", async () => {
    const admin = await registerUser("ADMIN");
    const customer = await registerUser("CUSTOMER");
    await insertPayment({ paymentReference: "PAY-20261210-100014", customer });

    const body = {
        billerId: ELECTROCO.billerId,
        settlementDate: SETTLEMENT_DATE,
        submissionId: "api-dedup-0001",
        entries: [{ paymentReference: "PAY-20261210-100014", billerReference: "EC-000001", amountEGP: "340.00" }]
    };

    const first = await request(app).post("/reconciliation/settlements").set(authHeader(admin)).send(body).expect(201);
    const second = await request(app).post("/reconciliation/settlements").set(authHeader(admin)).send(body).expect(201);

    assert.equal(second.body.reportId, first.body.reportId);
    assert.equal(second.body.batchId, first.body.batchId);
    assert.equal(second.body.submissionId, "api-dedup-0001");
    assert.deepEqual(second.body.discrepancies, first.body.discrepancies);

    assert.equal(await countRows("settlement_batch"), 1);
    assert.equal(await countRows("settlement_entry"), 1);
    assert.equal(await countRows("reconciliation_report"), 1);
    assert.equal(await countRows("reconciliation_discrepancy"), 1);
});

test("different submissionIds for otherwise identical settlements remain independently processable", async () => {
    const admin = await registerUser("ADMIN");
    const customer = await registerUser("CUSTOMER");
    await insertPayment({ paymentReference: "PAY-20261210-100015", customer });

    const makeBody = (submissionId) => ({
        billerId: ELECTROCO.billerId,
        settlementDate: SETTLEMENT_DATE,
        submissionId,
        entries: [{ paymentReference: "PAY-20261210-100015", billerReference: "EC-999999", amountEGP: "350.00" }]
    });

    const first = await request(app)
        .post("/reconciliation/settlements").set(authHeader(admin)).send(makeBody("dedup-a-0001")).expect(201);
    const second = await request(app)
        .post("/reconciliation/settlements").set(authHeader(admin)).send(makeBody("dedup-b-0002")).expect(201);

    assert.notEqual(second.body.reportId, first.body.reportId);
    assert.equal(await countRows("settlement_batch"), 2);
    assert.equal(await countRows("reconciliation_report"), 2);
});

test("concurrent duplicate submissions (same explicit or derived submissionId) create one batch and one report", async () => {
    const reconciliation = require("../../src/modules/reconciliation");
    const customer = await registerUser("CUSTOMER");
    await insertPayment({ paymentReference: "PAY-20261210-100016", customer });

    const explicit = {
        billerId: ELECTROCO.billerId,
        settlementDate: SETTLEMENT_DATE,
        submissionId: "concurrent-dedup-0001",
        entries: [{ paymentReference: "PAY-20261210-100016", billerReference: "EC-000001", amountEGP: "350.00" }]
    };
    const explicitResults = await Promise.all([
        reconciliation.submitSettlement(explicit),
        reconciliation.submitSettlement(explicit),
        reconciliation.submitSettlement(explicit)
    ]);
    assert.ok(explicitResults.every((r) => r.reportId === explicitResults[0].reportId));
    assert.equal(await countRows("settlement_batch"), 1);
    assert.equal(await countRows("reconciliation_report"), 1);

    // No explicit submissionId: the stable content-derived id deduplicates retries too.
    const derived = {
        billerId: ELECTROCO.billerId,
        settlementDate: SETTLEMENT_DATE,
        entries: [{ paymentReference: "PAY-20261210-999916", billerReference: "EC-999916", amountEGP: "12.00" }]
    };
    const derivedResults = await Promise.all([
        reconciliation.submitSettlement(derived),
        reconciliation.submitSettlement(derived)
    ]);
    assert.ok(derivedResults.every((r) => r.reportId === derivedResults[0].reportId));
    assert.ok(derivedResults[0].submissionId);
    assert.equal(await countRows("settlement_batch"), 2);
    assert.equal(await countRows("reconciliation_report"), 2);
});

test("reconciliation access matrix: agents view, support resolves and reopens a discrepancy, customers cannot", async () => {
    const admin = await registerUser("ADMIN");
    const support = await registerUser("SUPPORT_EMPLOYEE");
    const agent = await registerUser("AGENT");
    const customer = await registerUser("CUSTOMER");

    // A settlement entry for an unknown payment creates an OPEN discrepancy.
    const submitted = await request(app)
        .post("/reconciliation/settlements")
        .set(authHeader(support))
        .send({
            billerId: ELECTROCO.billerId,
            settlementDate: SETTLEMENT_DATE,
            entries: [{ paymentReference: "PAY-20261210-999999", billerReference: "EC-999999", amountEGP: "10.00", paymentResult: "PAID" }]
        })
        .expect(201);
    const reportId = submitted.body.reportId;
    const discrepancyId = submitted.body.discrepancies[0].discrepancyId;
    assert.equal(submitted.body.discrepancies[0].status, "OPEN");

    // Agents, support and admin can view reports and batches; customers cannot.
    for (const who of [agent, support, admin]) {
        const report = await request(app).get(`/reconciliation/reports/${reportId}`).set(authHeader(who)).expect(200);
        assert.equal(report.body.reportId, reportId);
        // The settlement file's entries are shown, unmatched ones with a null payment.
        assert.equal(report.body.entries.length, 1);
        assert.equal(report.body.entries[0].paymentReference, "PAY-20261210-999999");
        assert.equal(report.body.entries[0].amountEGP, "10.00");
        assert.equal(report.body.entries[0].payment, null);
        assert.equal(report.body.entries[0].matchStatus, "DIFFERENCE");
        await request(app).get("/admin/reconciliation/batches").set(authHeader(who)).expect(200);
    }
    await request(app).get(`/reconciliation/reports/${reportId}`).set(authHeader(customer)).expect(403);
    await request(app).get(`/reconciliation/reports/${reportId}`).expect(401);

    // Only support/admin resolve: the agent is forbidden.
    await request(app)
        .patch(`/reconciliation/discrepancies/${discrepancyId}`)
        .set(authHeader(agent))
        .send({ resolution: "RESOLVED" })
        .expect(403);

    // Invalid resolution and unknown id are rejected.
    await request(app)
        .patch(`/reconciliation/discrepancies/${discrepancyId}`)
        .set(authHeader(support))
        .send({ resolution: "DONE" })
        .expect(400);
    await request(app)
        .patch("/reconciliation/discrepancies/99999999-9999-4999-8999-999999999999")
        .set(authHeader(support))
        .send({ resolution: "RESOLVED" })
        .expect(404);

    // Support closes it: status + note + who/when persisted, audit written.
    const resolved = await request(app)
        .patch(`/reconciliation/discrepancies/${discrepancyId}`)
        .set(authHeader(support))
        .send({ resolution: "RESOLVED", note: "Unknown reference confirmed as a biller typo" })
        .expect(200);
    assert.equal(resolved.body.status, "RESOLVED");
    assert.equal(resolved.body.resolutionNote, "Unknown reference confirmed as a biller typo");
    assert.ok(resolved.body.resolvedAt);
    assert.equal(resolved.body.resolvedByAccountId, support.account.accountId);

    const row = await testPool.query(
        "SELECT status, resolved_by, resolved_at, resolution_note FROM reconciliation_discrepancy WHERE discrepancy_id = $1",
        [discrepancyId]
    );
    assert.equal(row.rows[0].status, "RESOLVED");
    assert.equal(row.rows[0].resolved_by, support.account.accountId);
    assert.ok(row.rows[0].resolved_at);
    const audit = await testPool.query(
        "SELECT count(*)::int AS n FROM audit_log WHERE action = 'RECONCILIATION_DISCREPANCY_CLOSED' AND target_id = $1",
        [discrepancyId]
    );
    assert.equal(audit.rows[0].n, 1);

    // And it can be reopened, which clears the resolution trail.
    const reopened = await request(app)
        .patch(`/reconciliation/discrepancies/${discrepancyId}`)
        .set(authHeader(admin))
        .send({ resolution: "OPEN", note: "needs a second look" })
        .expect(200);
    assert.equal(reopened.body.status, "OPEN");
    assert.equal(reopened.body.resolvedAt, null);
});

// --- Incremental settlement batches: biller mocks send only the payments
// recorded since their previous file (every N successes), so a later batch
// for the same biller/date must not re-flag payments an earlier PROCESSED
// batch already settled. Genuinely missing payments are still flagged.

test("incremental batches same day: payments matched in the first batch are not re-flagged MISSING in the second", async () => {
    const admin = await registerUser("ADMIN");
    const customer = await registerUser("CUSTOMER");

    const firstRefs = ["PAY-20261210-200001", "PAY-20261210-200002", "PAY-20261210-200003"];
    for (const [index, ref] of firstRefs.entries()) {
        await insertPayment({
            paymentReference: ref,
            billerReference: `EC-20000${index + 1}`,
            createdAt: `2026-12-10T0${index + 1}:00:00Z`,
            customer
        });
    }
    const first = await submitEntries(admin, firstRefs.map((ref, i) => entryFor(ref, `EC-20000${i + 1}`)));
    assert.deepEqual(first.discrepancies, []);

    const secondRefs = ["PAY-20261210-200004", "PAY-20261210-200005", "PAY-20261210-200006"];
    for (const [index, ref] of secondRefs.entries()) {
        await insertPayment({
            paymentReference: ref,
            billerReference: `EC-20000${index + 4}`,
            createdAt: `2026-12-10T1${index}:00:00Z`,
            customer
        });
    }
    const second = await submitEntries(admin, secondRefs.map((ref, i) => entryFor(ref, `EC-20000${i + 4}`)));

    assert.deepEqual(second.discrepancies, []);
    assert.equal(await countRows("reconciliation_discrepancy"), 0);
    const matched = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM settlement_entry WHERE match_status = 'MATCHED'"
    );
    assert.equal(matched.rows[0].count, 6);
});

test("seed clean-batch payment is not flagged missing in a later incremental batch for the same biller/date", async () => {
    const admin = await registerUser("ADMIN");
    const customer = await registerUser("CUSTOMER");

    await insertPayment({
        paymentReference: "PAY-DEMO-SEED1",
        billerReference: "EC-DEMO01",
        createdAt: "2026-12-10T09:00:00Z",
        customer
    });
    const clean = await submitEntries(admin, [entryFor("PAY-DEMO-SEED1", "EC-DEMO01")]);
    assert.deepEqual(clean.discrepancies, []);

    await insertPayment({
        paymentReference: "PAY-20261210-200101",
        billerReference: "EC-200101",
        createdAt: "2026-12-10T12:00:00Z",
        customer
    });
    const incremental = await submitEntries(admin, [entryFor("PAY-20261210-200101", "EC-200101")]);
    assert.deepEqual(incremental.discrepancies, []);
    assert.equal(await countRows("reconciliation_discrepancy"), 0);
});

test("genuine missing payment is still flagged MISSING in a later incremental batch", async () => {
    const admin = await registerUser("ADMIN");
    const customer = await registerUser("CUSTOMER");

    await insertPayment({ paymentReference: "PAY-20261210-300001", billerReference: "EC-300001", customer });
    const first = await submitEntries(admin, [entryFor("PAY-20261210-300001", "EC-300001")]);
    assert.deepEqual(first.discrepancies, []);

    const missingId = await insertPayment({
        paymentReference: "PAY-20261210-300002",
        billerReference: "EC-300002",
        billAmount: "100.00",
        createdAt: "2026-12-10T12:00:00Z",
        customer
    });
    await insertPayment({
        paymentReference: "PAY-20261210-300003",
        billerReference: "EC-300003",
        createdAt: "2026-12-10T13:00:00Z",
        customer
    });
    const second = await submitEntries(admin, [entryFor("PAY-20261210-300003", "EC-300003")]);

    assert.equal(second.discrepancies.length, 1);
    assert.equal(second.discrepancies[0].discrepancyType, "MISSING_SETTLEMENT_ENTRY");
    assert.equal(second.discrepancies[0].paymentReference, "PAY-20261210-300002");
    assert.equal(second.discrepancies[0].paymentId, missingId);
    assert.equal(await countRows("reconciliation_discrepancy"), 1);
});

test("a settlement entry in another biller's batch does not count as reconciled for this biller", async () => {
    const AQUACO_BILLER_ID = "10000000-0000-4000-8000-000000000002";
    const admin = await registerUser("ADMIN");
    const customer = await registerUser("CUSTOMER");

    await insertPayment({
        paymentReference: "PAY-20261210-300101",
        billerReference: "EC-300101",
        createdAt: "2026-12-10T09:00:00Z",
        customer
    });
    // The same reference appears (forward-matched by reference) in an AquaCo
    // batch. That must not settle it for ElectroCo, its own biller.
    const aquaco = await submitEntries(
        admin,
        [entryFor("PAY-20261210-300101", "EC-300101")],
        { billerId: AQUACO_BILLER_ID }
    );
    assert.deepEqual(aquaco.discrepancies, []);

    await insertPayment({
        paymentReference: "PAY-20261210-300102",
        billerReference: "EC-300102",
        createdAt: "2026-12-10T10:00:00Z",
        customer
    });
    const electroco = await submitEntries(admin, [entryFor("PAY-20261210-300102", "EC-300102")]);
    assert.equal(electroco.discrepancies.length, 1);
    assert.equal(electroco.discrepancies[0].discrepancyType, "MISSING_SETTLEMENT_ENTRY");
    assert.equal(electroco.discrepancies[0].paymentReference, "PAY-20261210-300101");
});

test("a settlement on another date does not exclude payments, and explicitly referenced payments are still judged on other dates", async () => {
    const admin = await registerUser("ADMIN");
    const customer = await registerUser("CUSTOMER");
    const DAY_TWO = "2026-12-11";

    await insertPayment({
        paymentReference: "PAY-20261210-400001",
        billerReference: "EC-400001",
        createdAt: "2026-12-10T10:00:00Z",
        customer
    });
    const dayOne = await submitEntries(admin, [entryFor("PAY-20261210-400001", "EC-400001")]);
    assert.deepEqual(dayOne.discrepancies, []);

    await insertPayment({
        paymentReference: "PAY-20261211-400002",
        billerReference: "EC-400002",
        createdAt: "2026-12-11T10:00:00Z",
        customer
    });
    await insertPayment({
        paymentReference: "PAY-20261211-400003",
        billerReference: "EC-400003",
        createdAt: "2026-12-11T11:00:00Z",
        customer
    });
    const dayTwo = await submitEntries(
        admin,
        [entryFor("PAY-20261211-400003", "EC-400003")],
        { settlementDate: DAY_TWO }
    );
    // Only the never-settled day-two payment is missing: the day-one payment
    // is outside this date's scope and does not shield it.
    assert.deepEqual(
        dayTwo.discrepancies.map((d) => [d.discrepancyType, d.paymentReference]),
        [["MISSING_SETTLEMENT_ENTRY", "PAY-20261211-400002"]]
    );

    // Explicitly referencing the day-one payment in a day-two batch still
    // judges it on its merits (amount mismatch), and the payment settled in
    // the first day-two batch is not re-flagged.
    const referenced = await submitEntries(
        admin,
        [entryFor("PAY-20261210-400001", "EC-400001", "340.00")],
        { settlementDate: DAY_TWO }
    );
    const byType = Object.fromEntries(referenced.discrepancies.map((d) => [d.discrepancyType, d]));
    assert.equal(byType.AMOUNT_MISMATCH.paymentReference, "PAY-20261210-400001");
    assert.equal(byType.MISSING_SETTLEMENT_ENTRY.paymentReference, "PAY-20261211-400002");
    assert.ok(!referenced.discrepancies.some((d) => d.paymentReference === "PAY-20261211-400003"));
});

test("previously settled payments explicitly referenced again still report amount, biller-reference and PAID_AT_BILLER_MARKED_FAILED discrepancies", async () => {
    const admin = await registerUser("ADMIN");
    const customer = await registerUser("CUSTOMER");

    const failedId = await insertPayment({
        paymentReference: "PAY-20261210-500001",
        billerReference: "EC-500001",
        status: "FAILED",
        createdAt: "2026-12-10T09:00:00Z",
        customer
    });
    const first = await submitEntries(admin, [entryFor("PAY-20261210-500001", "EC-500001")]);
    assert.deepEqual(first.discrepancies.map((d) => d.discrepancyType), ["PAID_AT_BILLER_MARKED_FAILED"]);
    assert.equal(first.discrepancies[0].paymentId, failedId);

    await insertPayment({
        paymentReference: "PAY-20261210-500002",
        billerReference: "EC-500002",
        createdAt: "2026-12-10T10:00:00Z",
        customer
    });
    const second = await submitEntries(admin, [
        entryFor("PAY-20261210-500001", "EC-500001"),
        entryFor("PAY-20261210-500002", "EC-WRONG1")
    ]);
    const types = second.discrepancies.map((d) => `${d.discrepancyType}:${d.paymentReference}`).sort();
    assert.deepEqual(types, [
        "BILLER_REFERENCE_MISMATCH:PAY-20261210-500002",
        "PAID_AT_BILLER_MARKED_FAILED:PAY-20261210-500001"
    ]);
});

test("later incremental batches do not rewrite historical reports or discrepancies", async () => {
    const admin = await registerUser("ADMIN");
    const customer = await registerUser("CUSTOMER");

    await insertPayment({ paymentReference: "PAY-20261210-600001", billerReference: "EC-600001", customer });
    const first = await submitEntries(admin, [entryFor("PAY-20261210-600001", "EC-600001", "340.00")]);
    assert.equal(first.discrepancies.length, 1);
    assert.equal(first.discrepancies[0].discrepancyType, "AMOUNT_MISMATCH");
    const historical = first.discrepancies[0];

    await insertPayment({
        paymentReference: "PAY-20261210-600002",
        billerReference: "EC-600002",
        createdAt: "2026-12-10T12:00:00Z",
        customer
    });
    const second = await submitEntries(admin, [entryFor("PAY-20261210-600002", "EC-600002")]);
    assert.deepEqual(second.discrepancies, []);

    const fetched = await request(app)
        .get(`/reconciliation/reports/${first.reportId}`)
        .set(authHeader(admin))
        .expect(200);
    assert.equal(fetched.body.discrepancies.length, 1);
    assert.equal(fetched.body.discrepancies[0].discrepancyId, historical.discrepancyId);
    assert.equal(fetched.body.discrepancies[0].status, "OPEN");
    assert.equal(fetched.body.discrepancies[0].expectedAmountEGP, "350.00");
    assert.equal(fetched.body.discrepancies[0].actualAmountEGP, "340.00");
    assert.equal(await countRows("reconciliation_discrepancy"), 1);
    assert.equal(await countRows("settlement_batch"), 2);
    assert.equal(await countRows("reconciliation_report"), 2);
});

test("a payment settled in an earlier batch is flagged PAYMENT_ALREADY_SETTLED, never matched twice or re-flagged missing", async () => {
    const support = await registerUser("SUPPORT_EMPLOYEE");
    const customer = await registerUser("CUSTOMER");
    await insertPayment({ paymentReference: "PAY-20261210-300001", billerReference: "EC-300001", customer });

    const entry = { paymentReference: "PAY-20261210-300001", billerReference: "EC-300001", amountEGP: "350.00", paymentResult: "PAID" };
    const first = await request(app)
        .post("/reconciliation/settlements")
        .set(authHeader(support))
        .send({ billerId: ELECTROCO.billerId, settlementDate: SETTLEMENT_DATE, submissionId: "double-settle-0", entries: [entry] })
        .expect(201);
    assert.equal(first.body.discrepancies.length, 0);

    const second = await request(app)
        .post("/reconciliation/settlements")
        .set(authHeader(support))
        .send({ billerId: ELECTROCO.billerId, settlementDate: SETTLEMENT_DATE, submissionId: "double-settle-1", entries: [entry] })
        .expect(201);
    assert.deepEqual(second.body.discrepancies.map((d) => d.discrepancyType), ["PAYMENT_ALREADY_SETTLED"]);

    // The payment was matched exactly once across both batches.
    const matchedRows = await testPool.query(
        "SELECT count(*)::int AS n FROM settlement_entry WHERE matched_payment_id IS NOT NULL"
    );
    assert.equal(matchedRows.rows[0].n, 1);
});
