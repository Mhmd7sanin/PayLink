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
const Decimal = require("decimal.js");

const request = require("supertest");

const appPool = require("../../src/db/pool");
const { createApp } = require("../../src/app");
const { createTestPool, resetTestDb } = require("../support/testDb");
const fees = require("../../src/modules/fees");
const { formatEGP } = require("../../src/domain/money");

const SEED = {
    electrocoBillerId: "10000000-0000-4000-8000-000000000001",
    aquacoBillerId: "10000000-0000-4000-8000-000000000002",
    topupnetBillerId: "10000000-0000-4000-8000-000000000003",
    electrocoServiceId: "20000000-0000-4000-8000-000000000001",
    aquacoServiceId: "20000000-0000-4000-8000-000000000002",
    topupnetServiceId: "20000000-0000-4000-8000-000000000003",
    electrocoRuleId: "40000000-0000-4000-8000-000000000001",
    aquacoRuleId: "40000000-0000-4000-8000-000000000002",
    topupnetRuleId: "40000000-0000-4000-8000-000000000003",
    seedLimitPolicyId: "90000000-0000-4000-8000-000000000001"
};

const NOW = new Date("2026-12-10T12:00:00Z");

let app;
let testPool;
let sequence = 0;
let userSequence = 0;
let createdFeeRuleIds = [];
let createdPromotionIds = [];
let createdPolicyIds = [];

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
    // resetTestDb's TRUNCATE ... CASCADE also wipes payment_limit_policy
    // (updated_by_account_id references the truncated account table), so
    // re-upsert the exact seed policy before every test.
    await cleanupPaymentLimitPolicies();
});

afterEach(async () => {
    // resetTestDb intentionally preserves fee/catalog seeds; remove every
    // fee rule and promotion these tests created, plus TESTCO_ billers
    // (CASCADE cleans their services).
    if (createdFeeRuleIds.length > 0) {
        await testPool.query("DELETE FROM fee_rule WHERE rule_id = ANY($1)", [createdFeeRuleIds]);
        createdFeeRuleIds = [];
    }
    if (createdPromotionIds.length > 0) {
        await testPool.query("DELETE FROM promotion WHERE promotion_id = ANY($1)", [createdPromotionIds]);
        createdPromotionIds = [];
    }
    await testPool.query("DELETE FROM biller WHERE biller_code LIKE 'TESTCO_%'");
    // M3 admin tests may update seeded rules; always restore seed values.
    await restoreSeedFeeRules();
    // M4 tests create new policy versions; delete only test-created rows and
    // restore the seeded policy, leaving exactly one active seed policy.
    await cleanupPaymentLimitPolicies();
});

// Deletes test-created payment-limit versions and restores the seeded policy
// row to its exact 002_seed.sql values with is_active = TRUE.
async function cleanupPaymentLimitPolicies() {
    if (createdPolicyIds.length > 0) {
        await testPool.query("DELETE FROM payment_limit_policy WHERE limit_policy_id = ANY($1)", [
            createdPolicyIds
        ]);
        createdPolicyIds = [];
    }
    // resetTestDb truncates `account ... CASCADE`, which also wipes
    // payment_limit_policy (its updated_by_account_id FK references account).
    // Upsert re-creates the exact seed row when the truncation removed it.
    await testPool.query(
        `INSERT INTO payment_limit_policy
            (limit_policy_id, min_single_payment, max_single_payment, basic_daily_limit,
             verified_daily_limit, max_payments_in_window, velocity_window_seconds,
             block_duration_minutes, is_active, updated_by_account_id)
         VALUES ($1, 5.00, 10000.00, 5000.00, 30000.00, 5, 60, 10, TRUE, NULL)
         ON CONFLICT (limit_policy_id) DO UPDATE
         SET min_single_payment = EXCLUDED.min_single_payment,
             max_single_payment = EXCLUDED.max_single_payment,
             basic_daily_limit = EXCLUDED.basic_daily_limit,
             verified_daily_limit = EXCLUDED.verified_daily_limit,
             max_payments_in_window = EXCLUDED.max_payments_in_window,
             velocity_window_seconds = EXCLUDED.velocity_window_seconds,
             block_duration_minutes = EXCLUDED.block_duration_minutes,
             is_active = TRUE,
             updated_by_account_id = NULL,
             updated_at = now()`,
        [SEED.seedLimitPolicyId]
    );
}

// A complete, valid PUT body matching the seeded values (overridable).
function validPolicy(overrides = {}) {
    return {
        minSinglePaymentEGP: "5.00",
        maxSinglePaymentEGP: "10000.00",
        basicDailyLimitEGP: "5000.00",
        verifiedDailyLimitEGP: "30000.00",
        maxPaymentsInWindow: 5,
        velocityWindowSeconds: 60,
        blockDurationMinutes: 10,
        isActive: true,
        ...overrides
    };
}

async function getPolicyRow(policyId) {
    const result = await testPool.query(
        `SELECT limit_policy_id, min_single_payment, max_single_payment, basic_daily_limit,
                verified_daily_limit, max_payments_in_window, velocity_window_seconds,
                block_duration_minutes, is_active, updated_by_account_id
         FROM payment_limit_policy WHERE limit_policy_id = $1`,
        [policyId]
    );
    return result.rows[0] || null;
}

async function countPolicies() {
    const total = await testPool.query("SELECT COUNT(*)::int AS count FROM payment_limit_policy");
    const active = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM payment_limit_policy WHERE is_active = TRUE"
    );
    return { total: total.rows[0].count, active: active.rows[0].count };
}

async function assertPolicyDbUnchanged() {
    const counts = await countPolicies();
    assert.equal(counts.total, 1);
    assert.equal(counts.active, 1);
    const seedRow = await getPolicyRow(SEED.seedLimitPolicyId);
    assert.ok(seedRow);
    assert.equal(seedRow.is_active, true);
    assert.equal(seedRow.min_single_payment, "5.00");
    assert.equal(seedRow.max_single_payment, "10000.00");
    assert.equal(seedRow.basic_daily_limit, "5000.00");
    assert.equal(seedRow.verified_daily_limit, "30000.00");
    assert.equal(seedRow.max_payments_in_window, 5);
    assert.equal(seedRow.velocity_window_seconds, 60);
    assert.equal(seedRow.block_duration_minutes, 10);
}

// Restores the three seeded fee rules to their 002_seed.sql values.
async function restoreSeedFeeRules() {
    await testPool.query(
        `UPDATE fee_rule
         SET calculation_type = 'FIXED', fixed_amount = 2.50, percentage = NULL,
             minimum_fee = NULL, effective_from = '2026-01-01T00:00:00Z',
             effective_to = NULL, is_active = TRUE
         WHERE rule_id = $1`,
        [SEED.electrocoRuleId]
    );
    await testPool.query(
        `UPDATE fee_rule
         SET calculation_type = 'FIXED', fixed_amount = 2.50, percentage = NULL,
             minimum_fee = NULL, effective_from = '2026-01-01T00:00:00Z',
             effective_to = NULL, is_active = TRUE
         WHERE rule_id = $1`,
        [SEED.aquacoRuleId]
    );
    await testPool.query(
        `UPDATE fee_rule
         SET calculation_type = 'PERCENTAGE', fixed_amount = NULL, percentage = 1.5000,
             minimum_fee = 1.00, effective_from = '2026-01-01T00:00:00Z',
             effective_to = NULL, is_active = TRUE
         WHERE rule_id = $1`,
        [SEED.topupnetRuleId]
    );
}

async function registerUser(role = "CUSTOMER") {
    userSequence += 1;
    const response = await request(app)
        .post("/auth/register")
        .send({
            fullName: `Fees User ${userSequence}`,
            phone: `0120000${String(userSequence).padStart(4, "0")}`,
            password: "password123",
            role
        })
        .expect(201);

    return response.body;
}

function authHeader(body) {
    return { Authorization: `Bearer ${body.accessToken}` };
}

async function getFeeRuleRow(ruleId) {
    const result = await testPool.query(
        `SELECT rule_id, service_id, calculation_type, fixed_amount, percentage,
                minimum_fee, effective_from, effective_to, is_active
         FROM fee_rule WHERE rule_id = $1`,
        [ruleId]
    );
    return result.rows[0] || null;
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
    sequence += 1;
    const result = await testPool.query(
        "INSERT INTO service (biller_id, name, category, status, description) VALUES ($1, $2, 'WATER', $3, 'test') RETURNING service_id",
        [billerId, `${name} ${sequence}`, status]
    );
    return result.rows[0].service_id;
}

async function insertFeeRule({
    ruleId,
    serviceId,
    calculationType = "FIXED",
    fixedAmount = null,
    percentage = null,
    minimumFee = null,
    effectiveFrom = null,
    effectiveTo = null,
    isActive = true
}) {
    const result = ruleId
        ? await testPool.query(
            `INSERT INTO fee_rule
                (rule_id, service_id, calculation_type, fixed_amount, percentage, minimum_fee, effective_from, effective_to, is_active)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             RETURNING rule_id`,
            [
                ruleId,
                serviceId,
                calculationType,
                fixedAmount,
                percentage,
                minimumFee,
                effectiveFrom,
                effectiveTo,
                isActive
            ]
        )
        : await testPool.query(
            `INSERT INTO fee_rule
                (service_id, calculation_type, fixed_amount, percentage, minimum_fee, effective_from, effective_to, is_active)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING rule_id`,
            [
                serviceId,
                calculationType,
                fixedAmount,
                percentage,
                minimumFee,
                effectiveFrom,
                effectiveTo,
                isActive
            ]
        );
    const id = result.rows[0].rule_id;
    createdFeeRuleIds.push(id);
    return id;
}

async function insertPromotion({
    promotionId,
    billerId,
    name = "Test promotion",
    startDate,
    endDate,
    isActive = true
}) {
    const result = promotionId
        ? await testPool.query(
            `INSERT INTO promotion (promotion_id, biller_id, name, start_date, end_date, is_active)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING promotion_id`,
            [promotionId, billerId, name, startDate, endDate, isActive]
        )
        : await testPool.query(
            `INSERT INTO promotion (biller_id, name, start_date, end_date, is_active)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING promotion_id`,
            [billerId, name, startDate, endDate, isActive]
        );
    const id = result.rows[0].promotion_id;
    createdPromotionIds.push(id);
    return id;
}

function assertFee(result, expectedEGP) {
    assert.equal(Decimal.isDecimal(result.serviceFeeEGP), true);
    assert.equal(formatEGP(result.serviceFeeEGP), expectedEGP);
    assert.equal(result.serviceFeeEGP.toFixed(2), expectedEGP);
}

// --- Seeded rules ------------------------------------------------------------

test("ElectroCo fixed fee: 350.00 yields 2.50 with the seeded rule reference", async () => {
    const quote = await fees.getFeeQuote({
        serviceId: SEED.electrocoServiceId,
        billAmountEGP: "350.00",
        at: NOW
    });

    assertFee(quote, "2.50");
    assert.equal(quote.feeRule.ruleId, SEED.electrocoRuleId);
    assert.equal(quote.feeRule.serviceId, SEED.electrocoServiceId);
    assert.equal(quote.feeRule.calculationType, "FIXED");
    assert.equal(quote.feeRule.fixedAmountEGP, "2.50");
    assert.equal(quote.feeRule.percentage, null);
    assert.equal(quote.feeRule.minimumFeeEGP, null);
    assert.equal(quote.feeRule.effectiveFrom, "2026-01-01T00:00:00.000Z");
    assert.equal(quote.feeRule.effectiveTo, null);
    assert.equal(quote.feeRule.isActive, true);
    assert.equal(quote.promotion, null);
});

test("AquaCo fixed fee yields 2.50 with the seeded rule reference", async () => {
    const quote = await fees.getFeeQuote({
        serviceId: SEED.aquacoServiceId,
        billAmountEGP: "120.00",
        at: NOW
    });

    assertFee(quote, "2.50");
    assert.equal(quote.feeRule.ruleId, SEED.aquacoRuleId);
    assert.equal(quote.promotion, null);
});

test("TopUpNet percentage fee: 200.00 yields 3.00 (1.5%)", async () => {
    const quote = await fees.getFeeQuote({
        serviceId: SEED.topupnetServiceId,
        billAmountEGP: "200.00",
        at: NOW
    });

    assertFee(quote, "3.00");
    assert.equal(quote.feeRule.ruleId, SEED.topupnetRuleId);
    assert.equal(quote.feeRule.calculationType, "PERCENTAGE");
    assert.equal(quote.feeRule.fixedAmountEGP, null);
    assert.equal(quote.feeRule.percentage, "1.5000");
    assert.equal(quote.feeRule.minimumFeeEGP, "1.00");
});

test("TopUpNet minimum fee: 50.00 yields 1.00, not 0.75", async () => {
    const quote = await fees.getFeeQuote({
        serviceId: SEED.topupnetServiceId,
        billAmountEGP: "50.00",
        at: NOW
    });

    assertFee(quote, "1.00");
    assert.equal(quote.feeRule.ruleId, SEED.topupnetRuleId);
});

test("getFeeQuote defaults `at` to the current time for seeded rules", async () => {
    const quote = await fees.getFeeQuote({
        serviceId: SEED.electrocoServiceId,
        billAmountEGP: "350.00"
    });

    assertFee(quote, "2.50");
    assert.equal(quote.feeRule.ruleId, SEED.electrocoRuleId);
});

// --- Promotions ---------------------------------------------------------------

test("active promotion zeroes the fee and returns the promotion reference", async () => {
    const promotionId = await insertPromotion({
        billerId: SEED.electrocoBillerId,
        name: "December promo",
        startDate: "2026-12-01T00:00:00Z",
        endDate: "2026-12-31T00:00:00Z",
        isActive: true
    });

    const quote = await fees.getFeeQuote({
        serviceId: SEED.electrocoServiceId,
        billAmountEGP: "350.00",
        at: NOW
    });

    assertFee(quote, "0.00");
    assert.equal(quote.feeRule.ruleId, SEED.electrocoRuleId);
    assert.equal(quote.promotion.promotionId, promotionId);
    assert.equal(quote.promotion.billerId, SEED.electrocoBillerId);
    assert.equal(quote.promotion.name, "December promo");
    assert.equal(quote.promotion.startDate, "2026-12-01T00:00:00.000Z");
    assert.equal(quote.promotion.endDate, "2026-12-31T00:00:00.000Z");
    assert.equal(quote.promotion.isActive, true);
});

test("inactive promotion is ignored", async () => {
    await insertPromotion({
        billerId: SEED.electrocoBillerId,
        startDate: "2026-12-01T00:00:00Z",
        endDate: "2026-12-31T00:00:00Z",
        isActive: false
    });

    const quote = await fees.getFeeQuote({
        serviceId: SEED.electrocoServiceId,
        billAmountEGP: "350.00",
        at: NOW
    });

    assertFee(quote, "2.50");
    assert.equal(quote.promotion, null);
});

test("expired promotion is ignored", async () => {
    await insertPromotion({
        billerId: SEED.electrocoBillerId,
        startDate: "2026-11-01T00:00:00Z",
        endDate: "2026-11-30T00:00:00Z",
        isActive: true
    });

    const quote = await fees.getFeeQuote({
        serviceId: SEED.electrocoServiceId,
        billAmountEGP: "350.00",
        at: NOW
    });

    assertFee(quote, "2.50");
    assert.equal(quote.promotion, null);
});

test("future promotion is ignored", async () => {
    await insertPromotion({
        billerId: SEED.electrocoBillerId,
        startDate: "2027-01-01T00:00:00Z",
        endDate: "2027-01-31T00:00:00Z",
        isActive: true
    });

    const quote = await fees.getFeeQuote({
        serviceId: SEED.electrocoServiceId,
        billAmountEGP: "350.00",
        at: NOW
    });

    assertFee(quote, "2.50");
    assert.equal(quote.promotion, null);
});

test("promotion belonging to another biller is ignored", async () => {
    await insertPromotion({
        billerId: SEED.aquacoBillerId,
        startDate: "2026-12-01T00:00:00Z",
        endDate: "2026-12-31T00:00:00Z",
        isActive: true
    });

    const quote = await fees.getFeeQuote({
        serviceId: SEED.electrocoServiceId,
        billAmountEGP: "350.00",
        at: NOW
    });

    assertFee(quote, "2.50");
    assert.equal(quote.promotion, null);
});

test("promotion start and end instants are inclusive", async () => {
    const start = new Date("2026-12-10T12:00:00Z");
    const end = new Date("2026-12-20T12:00:00Z");
    const promotionId = await insertPromotion({
        billerId: SEED.electrocoBillerId,
        startDate: start,
        endDate: end,
        isActive: true
    });

    const atStart = await fees.getFeeQuote({
        serviceId: SEED.electrocoServiceId,
        billAmountEGP: "350.00",
        at: start
    });
    assertFee(atStart, "0.00");
    assert.equal(atStart.promotion.promotionId, promotionId);

    const atEnd = await fees.getFeeQuote({
        serviceId: SEED.electrocoServiceId,
        billAmountEGP: "350.00",
        at: end
    });
    assertFee(atEnd, "0.00");
    assert.equal(atEnd.promotion.promotionId, promotionId);

    const afterEnd = await fees.getFeeQuote({
        serviceId: SEED.electrocoServiceId,
        billAmountEGP: "350.00",
        at: new Date(end.getTime() + 1)
    });
    assertFee(afterEnd, "2.50");
    assert.equal(afterEnd.promotion, null);
});

test("overlapping promotions: most recent start_date wins", async () => {
    await insertPromotion({
        billerId: SEED.electrocoBillerId,
        name: "Earlier start",
        startDate: "2026-12-01T00:00:00Z",
        endDate: "2026-12-31T00:00:00Z",
        isActive: true
    });
    const latestId = await insertPromotion({
        billerId: SEED.electrocoBillerId,
        name: "Later start",
        startDate: "2026-12-05T00:00:00Z",
        endDate: "2026-12-31T00:00:00Z",
        isActive: true
    });

    const quote = await fees.getFeeQuote({
        serviceId: SEED.electrocoServiceId,
        billAmountEGP: "350.00",
        at: NOW
    });

    assertFee(quote, "0.00");
    assert.equal(quote.promotion.promotionId, latestId);
    assert.equal(quote.promotion.name, "Later start");
});

// --- Effective fee rule selection ----------------------------------------------

test("latest effective_from fee rule is selected", async () => {
    const { billerId } = await insertTestBiller();
    const serviceId = await insertTestService(billerId);
    await insertFeeRule({
        serviceId,
        fixedAmount: "3.00",
        effectiveFrom: "2026-01-01T00:00:00Z"
    });
    const latestRuleId = await insertFeeRule({
        serviceId,
        fixedAmount: "4.25",
        effectiveFrom: "2026-06-01T00:00:00Z"
    });

    const quote = await fees.getFeeQuote({ serviceId, billAmountEGP: "100.00", at: NOW });

    assertFee(quote, "4.25");
    assert.equal(quote.feeRule.ruleId, latestRuleId);
});

test("deterministic tie-breaking: equal effective_from picks the smaller rule_id", async () => {
    const { billerId } = await insertTestBiller();
    const serviceId = await insertTestService(billerId);
    // Insert the LARGER id first so insertion order cannot explain the result.
    await insertFeeRule({
        ruleId: "40000000-0000-4000-8000-000000000102",
        serviceId,
        fixedAmount: "9.99",
        effectiveFrom: "2026-03-01T00:00:00Z"
    });
    const smallerRuleId = await insertFeeRule({
        ruleId: "40000000-0000-4000-8000-000000000101",
        serviceId,
        fixedAmount: "1.25",
        effectiveFrom: "2026-03-01T00:00:00Z"
    });

    const quote = await fees.getFeeQuote({ serviceId, billAmountEGP: "100.00", at: NOW });

    assertFee(quote, "1.25");
    assert.equal(quote.feeRule.ruleId, smallerRuleId);
});

test("NULL effective_from is valid alone but loses to a dated rule (NULLS LAST)", async () => {
    const { billerId } = await insertTestBiller();
    const onlyNullServiceId = await insertTestService(billerId);
    await insertFeeRule({
        serviceId: onlyNullServiceId,
        fixedAmount: "9.99",
        effectiveFrom: null
    });

    const nullOnlyQuote = await fees.getFeeQuote({
        serviceId: onlyNullServiceId,
        billAmountEGP: "100.00",
        at: NOW
    });
    assertFee(nullOnlyQuote, "9.99");
    assert.equal(nullOnlyQuote.feeRule.effectiveFrom, null);

    const datedServiceId = await insertTestService(billerId);
    await insertFeeRule({
        serviceId: datedServiceId,
        fixedAmount: "9.99",
        effectiveFrom: null
    });
    const datedRuleId = await insertFeeRule({
        serviceId: datedServiceId,
        fixedAmount: "1.25",
        effectiveFrom: "2026-02-01T00:00:00Z"
    });

    const quote = await fees.getFeeQuote({
        serviceId: datedServiceId,
        billAmountEGP: "100.00",
        at: NOW
    });
    assertFee(quote, "1.25");
    assert.equal(quote.feeRule.ruleId, datedRuleId);
});

test("future, expired and inactive fee rules are ignored", async () => {
    const { billerId } = await insertTestBiller();
    const serviceId = await insertTestService(billerId);
    await insertFeeRule({
        serviceId,
        fixedAmount: "8.00",
        effectiveFrom: "2026-01-01T00:00:00Z",
        effectiveTo: "2026-06-01T00:00:00Z"
    });
    await insertFeeRule({
        serviceId,
        fixedAmount: "9.00",
        effectiveFrom: "2027-01-01T00:00:00Z"
    });
    await insertFeeRule({
        serviceId,
        fixedAmount: "7.00",
        effectiveFrom: "2026-11-01T00:00:00Z",
        isActive: false
    });
    const currentRuleId = await insertFeeRule({
        serviceId,
        fixedAmount: "2.00",
        effectiveFrom: "2026-07-01T00:00:00Z"
    });

    const quote = await fees.getFeeQuote({ serviceId, billAmountEGP: "100.00", at: NOW });

    assertFee(quote, "2.00");
    assert.equal(quote.feeRule.ruleId, currentRuleId);
});

// --- Missing rule / no fallback --------------------------------------------------

test("missing fee rule without promotion throws FEE_RULE_NOT_FOUND (500), never a hardcoded fallback", async () => {
    const { billerId } = await insertTestBiller();
    const serviceId = await insertTestService(billerId);

    await assert.rejects(
        fees.getFeeQuote({ serviceId, billAmountEGP: "100.00", at: NOW }),
        (error) => {
            assert.equal(error.statusCode, 500);
            assert.equal(error.code, "FEE_RULE_NOT_FOUND");
            return true;
        }
    );
});

test("active promotion without a fee rule returns zero fee and feeRule null", async () => {
    const { billerId } = await insertTestBiller();
    const serviceId = await insertTestService(billerId);
    const promotionId = await insertPromotion({
        billerId,
        startDate: "2026-12-01T00:00:00Z",
        endDate: "2026-12-31T00:00:00Z",
        isActive: true
    });

    const quote = await fees.getFeeQuote({ serviceId, billAmountEGP: "100.00", at: NOW });

    assertFee(quote, "0.00");
    assert.equal(quote.feeRule, null);
    assert.equal(quote.promotion.promotionId, promotionId);
    assert.equal(quote.promotion.billerId, billerId);
});

// --- Catalog errors and input validation -----------------------------------------

test("unknown service returns Catalog's 404 SERVICE_NOT_FOUND", async () => {
    await assert.rejects(
        fees.getFeeQuote({
            serviceId: "99999999-9999-4999-8999-999999999999",
            billAmountEGP: "100.00",
            at: NOW
        }),
        (error) => error.statusCode === 404 && error.code === "SERVICE_NOT_FOUND"
    );
});

test("disabled service and service of a disabled biller return 404, not a quote", async () => {
    const activeBiller = await insertTestBiller("ACTIVE");
    const disabledServiceId = await insertTestService(activeBiller.billerId, { status: "DISABLED" });
    await assert.rejects(
        fees.getFeeQuote({ serviceId: disabledServiceId, billAmountEGP: "100.00", at: NOW }),
        (error) => error.statusCode === 404 && error.code === "SERVICE_NOT_FOUND"
    );

    const disabledBiller = await insertTestBiller("DISABLED");
    const orphanServiceId = await insertTestService(disabledBiller.billerId, { status: "ACTIVE" });
    await assert.rejects(
        fees.getFeeQuote({ serviceId: orphanServiceId, billAmountEGP: "100.00", at: NOW }),
        (error) => error.statusCode === 404 && error.code === "SERVICE_NOT_FOUND"
    );
});

test("invalid and negative amounts are rejected with 400", async () => {
    for (const billAmountEGP of ["-1.00", "not-money", "1.234", "", null]) {
        await assert.rejects(
            fees.getFeeQuote({ serviceId: SEED.electrocoServiceId, billAmountEGP, at: NOW }),
            (error) => error.statusCode === 400 && error.code === "INVALID_AMOUNT",
            `amount ${String(billAmountEGP)} should be 400 INVALID_AMOUNT`
        );
    }
});

test("invalid dates are rejected with 400", async () => {
    for (const at of ["not-a-date", new Date("bogus"), null]) {
        await assert.rejects(
            fees.getFeeQuote({ serviceId: SEED.electrocoServiceId, billAmountEGP: "100.00", at }),
            (error) => error.statusCode === 400 && error.code === "VALIDATION_ERROR",
            `date ${String(at)} should be 400 VALIDATION_ERROR`
        );
    }
});

test("M1 commission export remains available through the fees public interface", async () => {
    assert.equal(typeof fees.getFeeQuote, "function");
    assert.equal(typeof fees.calculateCommission, "function");

    const commission = fees.calculateCommission({
        serviceFeeEGP: "2.50",
        agentAccountId: "agent-account-1"
    });
    assert.equal(Decimal.isDecimal(commission.commissionAmountEGP), true);
    assert.equal(formatEGP(commission.commissionAmountEGP), "1.00");
});

// --- Milestone 3: fee-rule administration -------------------------------------

test("ADMIN can list all seeded fee rules with correct DTO fields and money formatting", async () => {
    const admin = await registerUser("ADMIN");

    const response = await request(app)
        .get("/admin/fee-rules")
        .set(authHeader(admin))
        .expect(200);

    assert.ok(Array.isArray(response.body));
    assert.ok(response.body.length >= 3);

    const electro = response.body.find((r) => r.ruleId === SEED.electrocoRuleId);
    assert.ok(electro);
    assert.equal(electro.serviceId, SEED.electrocoServiceId);
    assert.equal(electro.calculationType, "FIXED");
    assert.equal(electro.fixedAmountEGP, "2.50");
    assert.equal(electro.percentage, null);
    assert.equal(electro.minimumFeeEGP, null);
    assert.equal(electro.effectiveFrom, "2026-01-01T00:00:00.000Z");
    assert.equal(electro.effectiveTo, null);
    assert.equal(electro.isActive, true);

    const topup = response.body.find((r) => r.ruleId === SEED.topupnetRuleId);
    assert.ok(topup);
    assert.equal(topup.calculationType, "PERCENTAGE");
    assert.equal(topup.fixedAmountEGP, null);
    assert.equal(topup.percentage, "1.5000");
    assert.equal(topup.minimumFeeEGP, "1.00");
    assert.equal(topup.isActive, true);

    // Deterministic relative order of the seeded rules: service_id ASC.
    const seededOrder = response.body
        .map((r) => r.ruleId)
        .filter((id) => [SEED.electrocoRuleId, SEED.aquacoRuleId, SEED.topupnetRuleId].includes(id));
    assert.deepEqual(seededOrder, [SEED.electrocoRuleId, SEED.aquacoRuleId, SEED.topupnetRuleId]);
});

test("inactive fee rules are included in the ADMIN list", async () => {
    const { billerId } = await insertTestBiller();
    const serviceId = await insertTestService(billerId);
    const inactiveRuleId = await insertFeeRule({
        serviceId,
        fixedAmount: "5.00",
        effectiveFrom: "2026-01-01T00:00:00Z",
        isActive: false
    });

    const admin = await registerUser("ADMIN");
    const response = await request(app)
        .get("/admin/fee-rules")
        .set(authHeader(admin))
        .expect(200);

    const found = response.body.find((r) => r.ruleId === inactiveRuleId);
    assert.ok(found);
    assert.equal(found.isActive, false);
    assert.equal(found.fixedAmountEGP, "5.00");
});

test("CUSTOMER, AGENT and SUPPORT cannot list or update fee rules; anonymous gets 401", async () => {
    for (const role of ["CUSTOMER", "AGENT", "SUPPORT_EMPLOYEE"]) {
        const user = await registerUser(role);

        await request(app)
            .get("/admin/fee-rules")
            .set(authHeader(user))
            .expect(403);

        await request(app)
            .patch(`/admin/fee-rules/${SEED.electrocoRuleId}`)
            .set(authHeader(user))
            .send({ fixedAmountEGP: "9.99" })
            .expect(403);
    }

    await request(app).get("/admin/fee-rules").expect(401);
    await request(app)
        .patch(`/admin/fee-rules/${SEED.electrocoRuleId}`)
        .send({ fixedAmountEGP: "9.99" })
        .expect(401);
    await request(app)
        .get("/admin/fee-rules")
        .set("Authorization", "Bearer invalid")
        .expect(401);

    const row = await getFeeRuleRow(SEED.electrocoRuleId);
    assert.equal(row.fixed_amount, "2.50");
    assert.equal(row.is_active, true);
});

test("ADMIN can update a FIXED rule's fixedAmountEGP (DB row, audit and quote all reflect it)", async () => {
    const admin = await registerUser("ADMIN");

    const response = await request(app)
        .patch(`/admin/fee-rules/${SEED.electrocoRuleId}`)
        .set(authHeader(admin))
        .send({ fixedAmountEGP: "3.25" })
        .expect(200);

    assert.equal(response.body.ruleId, SEED.electrocoRuleId);
    assert.equal(response.body.fixedAmountEGP, "3.25");
    assert.equal(response.body.calculationType, "FIXED");

    const row = await getFeeRuleRow(SEED.electrocoRuleId);
    assert.equal(row.fixed_amount, "3.25");

    const audit = await testPool.query(
        "SELECT actor_account_id, target_type, target_id, reason FROM audit_log WHERE action = 'FEE_RULE_UPDATED'"
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].actor_account_id, admin.account.accountId);
    assert.equal(audit.rows[0].target_type, "FeeRule");
    assert.equal(audit.rows[0].target_id, SEED.electrocoRuleId);
    assert.match(audit.rows[0].reason, /2\.50/);
    assert.match(audit.rows[0].reason, /3\.25/);

    const quote = await fees.getFeeQuote({
        serviceId: SEED.electrocoServiceId,
        billAmountEGP: "350.00",
        at: NOW
    });
    assertFee(quote, "3.25");
    assert.equal(quote.feeRule.ruleId, SEED.electrocoRuleId);
});

test("ADMIN can update a PERCENTAGE rule's percentage and minimumFeeEGP", async () => {
    const admin = await registerUser("ADMIN");

    const percentageResponse = await request(app)
        .patch(`/admin/fee-rules/${SEED.topupnetRuleId}`)
        .set(authHeader(admin))
        .send({ percentage: "2.0000" })
        .expect(200);
    assert.equal(percentageResponse.body.percentage, "2.0000");

    const minimumResponse = await request(app)
        .patch(`/admin/fee-rules/${SEED.topupnetRuleId}`)
        .set(authHeader(admin))
        .send({ minimumFeeEGP: "1.50" })
        .expect(200);
    assert.equal(minimumResponse.body.percentage, "2.0000");
    assert.equal(minimumResponse.body.minimumFeeEGP, "1.50");

    const row = await getFeeRuleRow(SEED.topupnetRuleId);
    assert.equal(row.percentage, "2.0000");
    assert.equal(row.minimum_fee, "1.50");
    assert.equal(row.fixed_amount, null);

    // 100.00 at 2% = 2.00, above the 1.50 minimum; 50.00 at 2% = 1.00, raised to 1.50.
    const quote = await fees.getFeeQuote({
        serviceId: SEED.topupnetServiceId,
        billAmountEGP: "100.00",
        at: NOW
    });
    assertFee(quote, "2.00");
    const minimumQuote = await fees.getFeeQuote({
        serviceId: SEED.topupnetServiceId,
        billAmountEGP: "50.00",
        at: NOW
    });
    assertFee(minimumQuote, "1.50");
});

test("ADMIN can clear minimumFeeEGP using null", async () => {
    const admin = await registerUser("ADMIN");

    const response = await request(app)
        .patch(`/admin/fee-rules/${SEED.topupnetRuleId}`)
        .set(authHeader(admin))
        .send({ minimumFeeEGP: null })
        .expect(200);

    assert.equal(response.body.minimumFeeEGP, null);

    const row = await getFeeRuleRow(SEED.topupnetRuleId);
    assert.equal(row.minimum_fee, null);

    // 50.00 at 1.5% = 0.75, no longer raised to a minimum.
    const quote = await fees.getFeeQuote({
        serviceId: SEED.topupnetServiceId,
        billAmountEGP: "50.00",
        at: NOW
    });
    assertFee(quote, "0.75");
});

test("updating isActive changes the rule's active status and quote behavior", async () => {
    const admin = await registerUser("ADMIN");

    const response = await request(app)
        .patch(`/admin/fee-rules/${SEED.electrocoRuleId}`)
        .set(authHeader(admin))
        .send({ isActive: false })
        .expect(200);
    assert.equal(response.body.isActive, false);

    const row = await getFeeRuleRow(SEED.electrocoRuleId);
    assert.equal(row.is_active, false);

    await assert.rejects(
        fees.getFeeQuote({
            serviceId: SEED.electrocoServiceId,
            billAmountEGP: "350.00",
            at: NOW
        }),
        (error) => error.statusCode === 500 && error.code === "FEE_RULE_NOT_FOUND"
    );

    const reactivated = await request(app)
        .patch(`/admin/fee-rules/${SEED.electrocoRuleId}`)
        .set(authHeader(admin))
        .send({ isActive: true })
        .expect(200);
    assert.equal(reactivated.body.isActive, true);
});

test("empty patch, unknown fields and forbidden fields return 400 and leave the row unchanged", async () => {
    const admin = await registerUser("ADMIN");
    const badPatches = [
        {},
        { bogusField: "x" },
        { calculationType: "PERCENTAGE" },
        { serviceId: SEED.aquacoServiceId },
        { ruleId: SEED.aquacoRuleId },
        { effectiveFrom: "2027-01-01T00:00:00Z" },
        { effectiveTo: "2027-01-01T00:00:00Z" }
    ];

    for (const patch of badPatches) {
        const response = await request(app)
            .patch(`/admin/fee-rules/${SEED.electrocoRuleId}`)
            .set(authHeader(admin))
            .send(patch)
            .expect(400);
        assert.equal(response.body.error.code, "VALIDATION_ERROR");
    }

    const row = await getFeeRuleRow(SEED.electrocoRuleId);
    assert.equal(row.calculation_type, "FIXED");
    assert.equal(row.fixed_amount, "2.50");
    assert.equal(row.service_id, SEED.electrocoServiceId);
});

test("irrelevant fields for the rule's calculationType return 400 and leave rows unchanged", async () => {
    const admin = await registerUser("ADMIN");

    // FIXED ElectroCo rule: percentage and minimumFeeEGP are irrelevant.
    for (const patch of [{ percentage: "2.0000" }, { percentage: null }, { minimumFeeEGP: "1.00" }, { minimumFeeEGP: null }]) {
        const response = await request(app)
            .patch(`/admin/fee-rules/${SEED.electrocoRuleId}`)
            .set(authHeader(admin))
            .send(patch)
            .expect(400);
        assert.equal(response.body.error.code, "VALIDATION_ERROR");
    }

    // PERCENTAGE TopUpNet rule: fixedAmountEGP is irrelevant.
    const pctResponse = await request(app)
        .patch(`/admin/fee-rules/${SEED.topupnetRuleId}`)
        .set(authHeader(admin))
        .send({ fixedAmountEGP: "3.00" })
        .expect(400);
    assert.equal(pctResponse.body.error.code, "VALIDATION_ERROR");

    const electro = await getFeeRuleRow(SEED.electrocoRuleId);
    assert.equal(electro.fixed_amount, "2.50");
    assert.equal(electro.percentage, null);
    assert.equal(electro.minimum_fee, null);

    const topup = await getFeeRuleRow(SEED.topupnetRuleId);
    assert.equal(topup.percentage, "1.5000");
    assert.equal(topup.minimum_fee, "1.00");
    assert.equal(topup.fixed_amount, null);
});

test("clearing the required amount for the rule type returns 400 (resulting configuration validated)", async () => {
    const admin = await registerUser("ADMIN");

    await request(app)
        .patch(`/admin/fee-rules/${SEED.electrocoRuleId}`)
        .set(authHeader(admin))
        .send({ fixedAmountEGP: null })
        .expect(400);

    await request(app)
        .patch(`/admin/fee-rules/${SEED.topupnetRuleId}`)
        .set(authHeader(admin))
        .send({ percentage: null })
        .expect(400);

    assert.equal((await getFeeRuleRow(SEED.electrocoRuleId)).fixed_amount, "2.50");
    assert.equal((await getFeeRuleRow(SEED.topupnetRuleId)).percentage, "1.5000");
});

test("negative money, >2dp money, invalid percentage and non-boolean isActive return 400 unchanged", async () => {
    const admin = await registerUser("ADMIN");

    const badElectroPatches = [
        { fixedAmountEGP: "-1.00" },
        { fixedAmountEGP: "1.234" },
        { fixedAmountEGP: "not-money" },
        { fixedAmountEGP: 2.5 },
        { isActive: "yes" },
        { isActive: 1 }
    ];
    for (const patch of badElectroPatches) {
        const response = await request(app)
            .patch(`/admin/fee-rules/${SEED.electrocoRuleId}`)
            .set(authHeader(admin))
            .send(patch)
            .expect(400);
        assert.equal(response.body.error.code, "VALIDATION_ERROR");
    }

    const badTopupPatches = [
        { minimumFeeEGP: "-0.50" },
        { minimumFeeEGP: "1.234" },
        { percentage: "-1.5000" },
        { percentage: "1.00001" },
        { percentage: "abc" },
        { percentage: 1.5 }
    ];
    for (const patch of badTopupPatches) {
        const response = await request(app)
            .patch(`/admin/fee-rules/${SEED.topupnetRuleId}`)
            .set(authHeader(admin))
            .send(patch)
            .expect(400);
        assert.equal(response.body.error.code, "VALIDATION_ERROR");
    }

    const electro = await getFeeRuleRow(SEED.electrocoRuleId);
    assert.equal(electro.fixed_amount, "2.50");
    assert.equal(electro.is_active, true);

    const topup = await getFeeRuleRow(SEED.topupnetRuleId);
    assert.equal(topup.percentage, "1.5000");
    assert.equal(topup.minimum_fee, "1.00");
});

test("unknown rule UUID returns 404 FEE_RULE_NOT_FOUND and malformed UUID returns 400", async () => {
    const admin = await registerUser("ADMIN");

    const notFound = await request(app)
        .patch("/admin/fee-rules/99999999-9999-4999-8999-999999999999")
        .set(authHeader(admin))
        .send({ fixedAmountEGP: "3.00" })
        .expect(404);
    assert.equal(notFound.body.error.code, "FEE_RULE_NOT_FOUND");

    const malformed = await request(app)
        .patch("/admin/fee-rules/not-a-uuid")
        .set(authHeader(admin))
        .send({ fixedAmountEGP: "3.00" })
        .expect(400);
    assert.equal(malformed.body.error.code, "VALIDATION_ERROR");

    await assert.rejects(
        fees.updateFeeRule(admin.account.accountId, "not-a-uuid", { fixedAmountEGP: "3.00" }),
        (error) => error.statusCode === 400 && error.code === "VALIDATION_ERROR"
    );
});

test("public listFeeRules/updateFeeRule functions work and map errors", async () => {
    const admin = await registerUser("ADMIN");
    const actorAccountId = admin.account.accountId;

    const rules = await fees.listFeeRules();
    assert.ok(Array.isArray(rules));
    assert.ok(rules.some((r) => r.ruleId === SEED.electrocoRuleId));

    const updated = await fees.updateFeeRule(actorAccountId, SEED.electrocoRuleId, {
        fixedAmountEGP: "6.00"
    });
    assert.equal(updated.fixedAmountEGP, "6.00");
    assert.equal((await getFeeRuleRow(SEED.electrocoRuleId)).fixed_amount, "6.00");

    await assert.rejects(
        fees.updateFeeRule(actorAccountId, SEED.electrocoRuleId, {}),
        (error) => error.statusCode === 400
    );
    await assert.rejects(
        fees.updateFeeRule(actorAccountId, "99999999-9999-4999-8999-999999999999", { isActive: true }),
        (error) => error.statusCode === 404 && error.code === "FEE_RULE_NOT_FOUND"
    );
});

test("fee-rule update rolls back completely when the audit write fails", async () => {
    // Nonexistent actor -> audit_log FK violation inside the transaction,
    // after the rule would have been updated: everything must roll back.
    await assert.rejects(
        fees.updateFeeRule("99999999-9999-4999-8999-999999999999", SEED.electrocoRuleId, {
            fixedAmountEGP: "7.77"
        })
    );

    const row = await getFeeRuleRow(SEED.electrocoRuleId);
    assert.equal(row.fixed_amount, "2.50");

    const audit = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM audit_log WHERE action = 'FEE_RULE_UPDATED'"
    );
    assert.equal(audit.rows[0].count, 0);
});

// --- Milestone 4: payment limits administration --------------------------------

test("ADMIN can GET the seeded active payment limit policy including limitPolicyId", async () => {
    const admin = await registerUser("ADMIN");

    const response = await request(app)
        .get("/admin/payment-limits")
        .set(authHeader(admin))
        .expect(200);

    assert.equal(response.body.limitPolicyId, SEED.seedLimitPolicyId);
    assert.equal(response.body.minSinglePaymentEGP, "5.00");
    assert.equal(response.body.maxSinglePaymentEGP, "10000.00");
    assert.equal(response.body.basicDailyLimitEGP, "5000.00");
    assert.equal(response.body.verifiedDailyLimitEGP, "30000.00");
    assert.equal(response.body.maxPaymentsInWindow, 5);
    assert.equal(response.body.velocityWindowSeconds, 60);
    assert.equal(response.body.blockDurationMinutes, 10);
    assert.equal(response.body.isActive, true);
});

test("CUSTOMER, AGENT and SUPPORT receive 403 on payment limits; anonymous receives 401", async () => {
    for (const role of ["CUSTOMER", "AGENT", "SUPPORT_EMPLOYEE"]) {
        const user = await registerUser(role);

        await request(app)
            .get("/admin/payment-limits")
            .set(authHeader(user))
            .expect(403);

        await request(app)
            .put("/admin/payment-limits")
            .set(authHeader(user))
            .send(validPolicy({ minSinglePaymentEGP: "6.00" }))
            .expect(403);
    }

    await request(app).get("/admin/payment-limits").expect(401);
    await request(app).put("/admin/payment-limits").send(validPolicy()).expect(401);
    await request(app)
        .get("/admin/payment-limits")
        .set("Authorization", "Bearer invalid")
        .expect(401);

    await assertPolicyDbUnchanged();
});

test("ADMIN PUT creates a new versioned policy: old row inactive, new row sole active, GET and service reflect it", async () => {
    const admin = await registerUser("ADMIN");

    const response = await request(app)
        .put("/admin/payment-limits")
        .set(authHeader(admin))
        .send(validPolicy({
            minSinglePaymentEGP: "10.00",
            maxSinglePaymentEGP: "20000.00",
            basicDailyLimitEGP: "8000.00",
            verifiedDailyLimitEGP: "40000.00",
            maxPaymentsInWindow: 7,
            velocityWindowSeconds: 90,
            blockDurationMinutes: 15
        }))
        .expect(200);

    const newPolicyId = response.body.limitPolicyId;
    createdPolicyIds.push(newPolicyId);
    assert.ok(newPolicyId);
    assert.notEqual(newPolicyId, SEED.seedLimitPolicyId);
    assert.equal(response.body.isActive, true);
    assert.equal(response.body.minSinglePaymentEGP, "10.00");
    assert.equal(response.body.maxSinglePaymentEGP, "20000.00");
    assert.equal(response.body.basicDailyLimitEGP, "8000.00");
    assert.equal(response.body.verifiedDailyLimitEGP, "40000.00");
    assert.equal(response.body.maxPaymentsInWindow, 7);
    assert.equal(response.body.velocityWindowSeconds, 90);
    assert.equal(response.body.blockDurationMinutes, 15);

    // Historical row preserved but inactive.
    const oldRow = await getPolicyRow(SEED.seedLimitPolicyId);
    assert.ok(oldRow);
    assert.equal(oldRow.is_active, false);

    const newRow = await getPolicyRow(newPolicyId);
    assert.ok(newRow);
    assert.equal(newRow.is_active, true);
    assert.equal(newRow.min_single_payment, "10.00");
    assert.equal(newRow.max_single_payment, "20000.00");
    assert.equal(newRow.updated_by_account_id, admin.account.accountId);

    const counts = await countPolicies();
    assert.equal(counts.total, 2);
    assert.equal(counts.active, 1);

    const getResponse = await request(app)
        .get("/admin/payment-limits")
        .set(authHeader(admin))
        .expect(200);
    assert.equal(getResponse.body.limitPolicyId, newPolicyId);
    assert.equal(getResponse.body.minSinglePaymentEGP, "10.00");

    const active = await fees.getActivePaymentLimitPolicy();
    assert.equal(active.limitPolicyId, newPolicyId);
    assert.deepEqual(active, getResponse.body);
});

test("PUT with isActive:false returns 400 and leaves the DB unchanged", async () => {
    const admin = await registerUser("ADMIN");

    const response = await request(app)
        .put("/admin/payment-limits")
        .set(authHeader(admin))
        .send(validPolicy({ isActive: false }))
        .expect(400);
    assert.equal(response.body.error.code, "VALIDATION_ERROR");

    await assertPolicyDbUnchanged();
});

test("PUT with missing or unexpected fields returns 400 and leaves the DB unchanged", async () => {
    const admin = await registerUser("ADMIN");

    const requiredFields = [
        "minSinglePaymentEGP",
        "maxSinglePaymentEGP",
        "basicDailyLimitEGP",
        "verifiedDailyLimitEGP",
        "maxPaymentsInWindow",
        "velocityWindowSeconds",
        "blockDurationMinutes",
        "isActive"
    ];
    for (const field of requiredFields) {
        const body = validPolicy();
        delete body[field];
        const response = await request(app)
            .put("/admin/payment-limits")
            .set(authHeader(admin))
            .send(body)
            .expect(400);
        assert.equal(response.body.error.code, "VALIDATION_ERROR", `missing ${field}`);
    }

    for (const body of [
        validPolicy({ unexpectedField: 1 }),
        validPolicy({ limitPolicyId: SEED.seedLimitPolicyId }),
        validPolicy({ minSinglePaymentEGP: null }),
        validPolicy({ maxPaymentsInWindow: null }),
        null,
        [1, 2, 3],
        "not-an-object"
    ]) {
        const response = await request(app)
            .put("/admin/payment-limits")
            .set(authHeader(admin))
            .send(body)
            .expect(400);
        assert.equal(response.body.error.code, "VALIDATION_ERROR");
    }

    await assertPolicyDbUnchanged();
});

test("negative or >2dp money values return 400 and leave the DB unchanged", async () => {
    const admin = await registerUser("ADMIN");

    const moneyFields = [
        "minSinglePaymentEGP",
        "maxSinglePaymentEGP",
        "basicDailyLimitEGP",
        "verifiedDailyLimitEGP"
    ];
    for (const field of moneyFields) {
        for (const value of ["-1.00", "1.234", "not-money", 5]) {
            const response = await request(app)
                .put("/admin/payment-limits")
                .set(authHeader(admin))
                .send(validPolicy({ [field]: value }))
                .expect(400);
            assert.equal(response.body.error.code, "VALIDATION_ERROR", `${field}=${String(value)}`);
        }
    }

    await assertPolicyDbUnchanged();
});

test("cross-field rules are enforced: min<=max, daily limits positive, verified>=basic", async () => {
    const admin = await registerUser("ADMIN");

    const badBodies = [
        validPolicy({ minSinglePaymentEGP: "10000.01" }),
        validPolicy({ basicDailyLimitEGP: "0.00" }),
        validPolicy({ verifiedDailyLimitEGP: "0.00" }),
        validPolicy({ basicDailyLimitEGP: "5000.00", verifiedDailyLimitEGP: "4999.99" })
    ];
    for (const body of badBodies) {
        const response = await request(app)
            .put("/admin/payment-limits")
            .set(authHeader(admin))
            .send(body)
            .expect(400);
        assert.equal(response.body.error.code, "VALIDATION_ERROR");
    }

    await assertPolicyDbUnchanged();
});

test("invalid integer fields return 400 and leave the DB unchanged", async () => {
    const admin = await registerUser("ADMIN");

    const integerFields = ["maxPaymentsInWindow", "velocityWindowSeconds", "blockDurationMinutes"];
    for (const field of integerFields) {
        for (const value of [0, -1, 1.5, "5", true]) {
            const response = await request(app)
                .put("/admin/payment-limits")
                .set(authHeader(admin))
                .send(validPolicy({ [field]: value }))
                .expect(400);
            assert.equal(response.body.error.code, "VALIDATION_ERROR", `${field}=${String(value)}`);
        }
    }

    await assertPolicyDbUnchanged();
});

test("successful PUT creates a PAYMENT_LIMIT_POLICY_UPDATED audit record with previous policy reference", async () => {
    const admin = await registerUser("ADMIN");

    const response = await request(app)
        .put("/admin/payment-limits")
        .set(authHeader(admin))
        .send(validPolicy({ minSinglePaymentEGP: "6.00" }))
        .expect(200);
    createdPolicyIds.push(response.body.limitPolicyId);

    const audit = await testPool.query(
        `SELECT actor_account_id, target_type, target_id, reason, details
         FROM audit_log WHERE action = 'PAYMENT_LIMIT_POLICY_UPDATED'`
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].actor_account_id, admin.account.accountId);
    assert.equal(audit.rows[0].target_type, "PaymentLimitPolicy");
    assert.equal(audit.rows[0].target_id, response.body.limitPolicyId);
    assert.match(audit.rows[0].reason, new RegExp(SEED.seedLimitPolicyId.replace(/-/g, "\\-")));
    assert.match(audit.rows[0].details, /previousPolicyId/);
    assert.match(audit.rows[0].details, new RegExp(SEED.seedLimitPolicyId.replace(/-/g, "\\-")));
    assert.match(audit.rows[0].details, /"minSinglePaymentEGP":"6\.00"/);
});

test("audit failure rolls back both deactivation and insertion", async () => {
    // Nonexistent actor -> audit/update FK failure inside the transaction:
    // the seeded policy must remain the sole active row, with no new version.
    await assert.rejects(
        fees.updatePaymentLimitPolicy(
            "99999999-9999-4999-8999-999999999999",
            validPolicy({ minSinglePaymentEGP: "9.00" })
        )
    );

    await assertPolicyDbUnchanged();

    const audit = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM audit_log WHERE action = 'PAYMENT_LIMIT_POLICY_UPDATED'"
    );
    assert.equal(audit.rows[0].count, 0);
});

test("GET with no active policy returns 500 PAYMENT_LIMIT_POLICY_NOT_FOUND", async () => {
    const admin = await registerUser("ADMIN");
    await testPool.query(
        "UPDATE payment_limit_policy SET is_active = FALSE WHERE limit_policy_id = $1",
        [SEED.seedLimitPolicyId]
    );

    const response = await request(app)
        .get("/admin/payment-limits")
        .set(authHeader(admin))
        .expect(500);
    assert.equal(response.body.error.code, "PAYMENT_LIMIT_POLICY_NOT_FOUND");

    await assert.rejects(
        fees.getActivePaymentLimitPolicy(),
        (error) => error.statusCode === 500 && error.code === "PAYMENT_LIMIT_POLICY_NOT_FOUND"
    );
});

test("PUT restores an active policy when none exists", async () => {
    const admin = await registerUser("ADMIN");
    await testPool.query(
        "UPDATE payment_limit_policy SET is_active = FALSE WHERE limit_policy_id = $1",
        [SEED.seedLimitPolicyId]
    );

    const response = await request(app)
        .put("/admin/payment-limits")
        .set(authHeader(admin))
        .send(validPolicy({ minSinglePaymentEGP: "7.50" }))
        .expect(200);
    createdPolicyIds.push(response.body.limitPolicyId);
    assert.equal(response.body.isActive, true);
    assert.equal(response.body.minSinglePaymentEGP, "7.50");

    const counts = await countPolicies();
    assert.equal(counts.active, 1);

    const getResponse = await request(app)
        .get("/admin/payment-limits")
        .set(authHeader(admin))
        .expect(200);
    assert.equal(getResponse.body.limitPolicyId, response.body.limitPolicyId);
    assert.equal(getResponse.body.minSinglePaymentEGP, "7.50");
});

test("concurrent PUT operations leave exactly one active policy", async () => {
    const admin = await registerUser("ADMIN");
    const firstBody = validPolicy({ minSinglePaymentEGP: "11.00" });
    const secondBody = validPolicy({ minSinglePaymentEGP: "12.00" });

    const [first, second] = await Promise.all([
        request(app).put("/admin/payment-limits").set(authHeader(admin)).send(firstBody),
        request(app).put("/admin/payment-limits").set(authHeader(admin)).send(secondBody)
    ]);

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    createdPolicyIds.push(first.body.limitPolicyId, second.body.limitPolicyId);

    const counts = await countPolicies();
    assert.equal(counts.active, 1);

    const active = await fees.getActivePaymentLimitPolicy();
    assert.ok([first.body.limitPolicyId, second.body.limitPolicyId].includes(active.limitPolicyId));

    const loserId = active.limitPolicyId === first.body.limitPolicyId
        ? second.body.limitPolicyId
        : first.body.limitPolicyId;
    const loserRow = await getPolicyRow(loserId);
    assert.ok(loserRow);
    assert.equal(loserRow.is_active, false);
});

test("public updatePaymentLimitPolicy validates and maps errors directly", async () => {
    const admin = await registerUser("ADMIN");

    await assert.rejects(
        fees.updatePaymentLimitPolicy(admin.account.accountId, validPolicy({ isActive: false })),
        (error) => error.statusCode === 400 && error.code === "VALIDATION_ERROR"
    );
    await assert.rejects(
        fees.updatePaymentLimitPolicy(admin.account.accountId, { minSinglePaymentEGP: "5.00" }),
        (error) => error.statusCode === 400 && error.code === "VALIDATION_ERROR"
    );

    const updated = await fees.updatePaymentLimitPolicy(
        admin.account.accountId,
        validPolicy({ blockDurationMinutes: 20 })
    );
    createdPolicyIds.push(updated.limitPolicyId);
    assert.equal(updated.blockDurationMinutes, 20);
    assert.equal(updated.isActive, true);
});

// --- Milestone 5: promotions administration ------------------------------------

const SEED_PROMOTION_ID = "50000000-0000-4000-8000-000000000001";

function validPromotion(overrides = {}) {
    return {
        billerId: SEED.electrocoBillerId,
        name: "December promo",
        startDate: "2026-12-01T00:00:00Z",
        endDate: "2026-12-31T00:00:00Z",
        isActive: true,
        ...overrides
    };
}

async function countPromotions() {
    const result = await testPool.query("SELECT COUNT(*)::int AS count FROM promotion");
    return result.rows[0].count;
}

async function getPromotionRow(promotionId) {
    const result = await testPool.query(
        `SELECT promotion_id, biller_id, name, start_date, end_date, is_active
         FROM promotion WHERE promotion_id = $1`,
        [promotionId]
    );
    return result.rows[0] || null;
}

test("ADMIN can create an active promotion (201, correct DTO, persisted row)", async () => {
    const admin = await registerUser("ADMIN");

    const response = await request(app)
        .post("/admin/promotions")
        .set(authHeader(admin))
        .send(validPromotion())
        .expect(201);

    assert.ok(response.body.promotionId);
    createdPromotionIds.push(response.body.promotionId);
    assert.equal(response.body.billerId, SEED.electrocoBillerId);
    assert.equal(response.body.name, "December promo");
    assert.equal(response.body.startDate, "2026-12-01T00:00:00.000Z");
    assert.equal(response.body.endDate, "2026-12-31T00:00:00.000Z");
    assert.equal(response.body.isActive, true);

    const row = await getPromotionRow(response.body.promotionId);
    assert.ok(row);
    assert.equal(row.biller_id, SEED.electrocoBillerId);
    assert.equal(row.name, "December promo");
    assert.equal(new Date(row.start_date).toISOString(), "2026-12-01T00:00:00.000Z");
    assert.equal(new Date(row.end_date).toISOString(), "2026-12-31T00:00:00.000Z");
    assert.equal(row.is_active, true);
    assert.equal(await countPromotions(), 2);
});

test("ADMIN can create an inactive promotion, and omitted isActive defaults to true", async () => {
    const admin = await registerUser("ADMIN");

    const inactive = await request(app)
        .post("/admin/promotions")
        .set(authHeader(admin))
        .send(validPromotion({ name: "Inactive promo", isActive: false }))
        .expect(201);
    createdPromotionIds.push(inactive.body.promotionId);
    assert.equal(inactive.body.isActive, false);
    assert.equal((await getPromotionRow(inactive.body.promotionId)).is_active, false);

    const body = validPromotion({ name: "Default active promo" });
    delete body.isActive;
    const defaulted = await request(app)
        .post("/admin/promotions")
        .set(authHeader(admin))
        .send(body)
        .expect(201);
    createdPromotionIds.push(defaulted.body.promotionId);
    assert.equal(defaulted.body.isActive, true);
    assert.equal((await getPromotionRow(defaulted.body.promotionId)).is_active, true);
});

test("newly created active promotion zeroes getFeeQuote and returns its reference", async () => {
    const admin = await registerUser("ADMIN");

    const created = await request(app)
        .post("/admin/promotions")
        .set(authHeader(admin))
        .send(validPromotion())
        .expect(201);
    createdPromotionIds.push(created.body.promotionId);

    const quote = await fees.getFeeQuote({
        serviceId: SEED.electrocoServiceId,
        billAmountEGP: "350.00",
        at: NOW
    });
    assertFee(quote, "0.00");
    assert.equal(quote.promotion.promotionId, created.body.promotionId);
    assert.equal(quote.feeRule.ruleId, SEED.electrocoRuleId);
});

test("inactive, future and expired API-created promotions do not affect the normal fee", async () => {
    const admin = await registerUser("ADMIN");

    const inactive = await request(app)
        .post("/admin/promotions")
        .set(authHeader(admin))
        .send(validPromotion({ name: "Inactive", isActive: false }))
        .expect(201);
    createdPromotionIds.push(inactive.body.promotionId);

    const future = await request(app)
        .post("/admin/promotions")
        .set(authHeader(admin))
        .send(validPromotion({
            name: "Future",
            startDate: "2027-01-01T00:00:00Z",
            endDate: "2027-01-31T00:00:00Z"
        }))
        .expect(201);
    createdPromotionIds.push(future.body.promotionId);

    const expired = await request(app)
        .post("/admin/promotions")
        .set(authHeader(admin))
        .send(validPromotion({
            name: "Expired",
            startDate: "2026-11-01T00:00:00Z",
            endDate: "2026-11-30T00:00:00Z"
        }))
        .expect(201);
    createdPromotionIds.push(expired.body.promotionId);

    const quote = await fees.getFeeQuote({
        serviceId: SEED.electrocoServiceId,
        billAmountEGP: "350.00",
        at: NOW
    });
    assertFee(quote, "2.50");
    assert.equal(quote.promotion, null);
});

test("promotion boundaries created via API are inclusive at exact start and end", async () => {
    const admin = await registerUser("ADMIN");
    const start = new Date("2026-12-10T12:00:00Z");
    const end = new Date("2026-12-20T12:00:00Z");

    const created = await request(app)
        .post("/admin/promotions")
        .set(authHeader(admin))
        .send(validPromotion({ startDate: start.toISOString(), endDate: end.toISOString() }))
        .expect(201);
    createdPromotionIds.push(created.body.promotionId);

    const atStart = await fees.getFeeQuote({
        serviceId: SEED.electrocoServiceId,
        billAmountEGP: "350.00",
        at: start
    });
    assertFee(atStart, "0.00");
    assert.equal(atStart.promotion.promotionId, created.body.promotionId);

    const atEnd = await fees.getFeeQuote({
        serviceId: SEED.electrocoServiceId,
        billAmountEGP: "350.00",
        at: end
    });
    assertFee(atEnd, "0.00");
    assert.equal(atEnd.promotion.promotionId, created.body.promotionId);
});

test("promotion for another biller does not affect this biller's quote", async () => {
    const admin = await registerUser("ADMIN");

    const created = await request(app)
        .post("/admin/promotions")
        .set(authHeader(admin))
        .send(validPromotion({ billerId: SEED.aquacoBillerId }))
        .expect(201);
    createdPromotionIds.push(created.body.promotionId);

    const quote = await fees.getFeeQuote({
        serviceId: SEED.electrocoServiceId,
        billAmountEGP: "350.00",
        at: NOW
    });
    assertFee(quote, "2.50");
    assert.equal(quote.promotion, null);
});

test("overlapping API-created promotions keep M2 selection: latest start_date wins", async () => {
    const admin = await registerUser("ADMIN");

    const earlier = await request(app)
        .post("/admin/promotions")
        .set(authHeader(admin))
        .send(validPromotion({ name: "Earlier start", startDate: "2026-12-01T00:00:00Z" }))
        .expect(201);
    createdPromotionIds.push(earlier.body.promotionId);

    const later = await request(app)
        .post("/admin/promotions")
        .set(authHeader(admin))
        .send(validPromotion({ name: "Later start", startDate: "2026-12-05T00:00:00Z" }))
        .expect(201);
    createdPromotionIds.push(later.body.promotionId);

    const quote = await fees.getFeeQuote({
        serviceId: SEED.electrocoServiceId,
        billAmountEGP: "350.00",
        at: NOW
    });
    assertFee(quote, "0.00");
    assert.equal(quote.promotion.promotionId, later.body.promotionId);
    assert.equal(quote.promotion.name, "Later start");
});

test("only ADMIN can create promotions: other roles 403, anonymous 401, nothing inserted", async () => {
    for (const role of ["CUSTOMER", "AGENT", "SUPPORT_EMPLOYEE"]) {
        const user = await registerUser(role);
        const response = await request(app)
            .post("/admin/promotions")
            .set(authHeader(user))
            .send(validPromotion({ name: `Forbidden ${role}` }))
            .expect(403);
        assert.equal(response.body.error.code, "FORBIDDEN");
    }

    await request(app).post("/admin/promotions").send(validPromotion()).expect(401);
    await request(app)
        .post("/admin/promotions")
        .set("Authorization", "Bearer invalid")
        .send(validPromotion())
        .expect(401);

    assert.equal(await countPromotions(), 1);
});

test("promotion validation: missing/malformed billerId is 400, nonexistent biller is 404, nothing inserted", async () => {
    const admin = await registerUser("ADMIN");

    const missing = validPromotion();
    delete missing.billerId;
    for (const body of [missing, validPromotion({ billerId: "not-a-uuid" }), validPromotion({ billerId: 42 })]) {
        const response = await request(app)
            .post("/admin/promotions")
            .set(authHeader(admin))
            .send(body)
            .expect(400);
        assert.equal(response.body.error.code, "VALIDATION_ERROR");
    }

    const notFound = await request(app)
        .post("/admin/promotions")
        .set(authHeader(admin))
        .send(validPromotion({ billerId: "99999999-9999-4999-8999-999999999999" }))
        .expect(404);
    assert.equal(notFound.body.error.code, "BILLER_NOT_FOUND");

    assert.equal(await countPromotions(), 1);
});

test("promotion for an existing DISABLED biller is accepted (dormant until reactivated)", async () => {
    const admin = await registerUser("ADMIN");
    const { billerId } = await insertTestBiller("DISABLED");

    const response = await request(app)
        .post("/admin/promotions")
        .set(authHeader(admin))
        .send(validPromotion({ billerId }))
        .expect(201);
    createdPromotionIds.push(response.body.promotionId);
    assert.equal(response.body.billerId, billerId);

    const row = await getPromotionRow(response.body.promotionId);
    assert.ok(row);
    assert.equal(row.biller_id, billerId);
});

test("promotion validation: name, dates, window, isActive and unexpected fields are 400, nothing inserted", async () => {
    const admin = await registerUser("ADMIN");

    const missingName = validPromotion();
    delete missingName.name;

    const badBodies = [
        missingName,
        validPromotion({ name: "" }),
        validPromotion({ name: "   " }),
        validPromotion({ name: 42 }),
        validPromotion({ startDate: "not-a-date" }),
        validPromotion({ startDate: "" }),
        validPromotion({ endDate: "not-a-date" }),
        validPromotion({ startDate: "2026-12-10T00:00:00Z", endDate: "2026-12-10T00:00:00Z" }),
        validPromotion({ startDate: "2026-12-20T00:00:00Z", endDate: "2026-12-10T00:00:00Z" }),
        validPromotion({ isActive: "true" }),
        validPromotion({ isActive: 1 }),
        validPromotion({ isActive: null }),
        validPromotion({ unexpectedField: true }),
        validPromotion({ promotionId: SEED_PROMOTION_ID }),
        { name: "Only name" }
    ];

    for (const body of badBodies) {
        const response = await request(app)
            .post("/admin/promotions")
            .set(authHeader(admin))
            .send(body)
            .expect(400);
        assert.equal(response.body.error.code, "VALIDATION_ERROR", JSON.stringify(body));
    }

    assert.equal(await countPromotions(), 1);
});

test("successful creation writes a PROMOTION_CREATED audit record for the actor and new promotion", async () => {
    const admin = await registerUser("ADMIN");

    const created = await request(app)
        .post("/admin/promotions")
        .set(authHeader(admin))
        .send(validPromotion())
        .expect(201);
    createdPromotionIds.push(created.body.promotionId);

    const audit = await testPool.query(
        `SELECT actor_account_id, target_type, target_id, reason, details
         FROM audit_log WHERE action = 'PROMOTION_CREATED'`
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].actor_account_id, admin.account.accountId);
    assert.equal(audit.rows[0].target_type, "Promotion");
    assert.equal(audit.rows[0].target_id, created.body.promotionId);
    assert.match(audit.rows[0].reason, /December promo/);
    assert.match(audit.rows[0].details, new RegExp(SEED.electrocoBillerId.replace(/-/g, "\\-")));
});

test("public createPromotion works directly and audit failure rolls back the insertion", async () => {
    const admin = await registerUser("ADMIN");

    const created = await fees.createPromotion(admin.account.accountId, validPromotion({ name: "Direct promo" }));
    createdPromotionIds.push(created.promotionId);
    assert.equal(created.name, "Direct promo");
    assert.equal(created.isActive, true);
    assert.ok(await getPromotionRow(created.promotionId));

    await assert.rejects(
        fees.createPromotion(
            "99999999-9999-4999-8999-999999999999",
            validPromotion({ name: "Rollback promo" })
        )
    );

    const rollbackRows = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM promotion WHERE name = 'Rollback promo'"
    );
    assert.equal(rollbackRows.rows[0].count, 0);

    const audit = await testPool.query(
        "SELECT COUNT(*)::int AS count FROM audit_log WHERE action = 'PROMOTION_CREATED'"
    );
    assert.equal(audit.rows[0].count, 1);
});

test("seed promotion remains untouched after promotion administration tests", async () => {
    const row = await getPromotionRow(SEED_PROMOTION_ID);
    assert.ok(row);
    assert.equal(row.biller_id, SEED.electrocoBillerId);
    assert.equal(row.name, "Seed promotion (inactive)");
    assert.equal(row.is_active, false);
    assert.equal(new Date(row.start_date).toISOString(), "2026-01-01T00:00:00.000Z");
    assert.equal(new Date(row.end_date).toISOString(), "2026-12-31T00:00:00.000Z");
});

test("POST /admin/fee-rules creates a rule for a service (ADMIN), with validation and audit", async () => {
    const admin = await registerUser("ADMIN");
    const customer = await registerUser("CUSTOMER");

    // An inactive rule for a seeded service: created + audited, quotes unchanged.
    const created = await request(app)
        .post("/admin/fee-rules")
        .set(authHeader(admin))
        .send({ serviceId: SEED.electrocoServiceId, calculationType: "FIXED", fixedAmountEGP: "3.25", isActive: false })
        .expect(201);
    assert.equal(created.body.calculationType, "FIXED");
    assert.equal(created.body.fixedAmountEGP, "3.25");
    assert.equal(created.body.isActive, false);
    const audit = await testPool.query(
        "SELECT count(*)::int AS n FROM audit_log WHERE action = 'FEE_RULE_CREATED' AND target_id = $1",
        [created.body.ruleId]
    );
    assert.equal(audit.rows[0].n, 1);

    // Percentage rules keep their minimum fee.
    const percentage = await request(app)
        .post("/admin/fee-rules")
        .set(authHeader(admin))
        .send({ serviceId: SEED.topupnetServiceId, calculationType: "PERCENTAGE", percentage: "2.5", minimumFeeEGP: "2.00", isActive: false })
        .expect(201);
    assert.equal(percentage.body.percentage, "2.5000");
    assert.equal(percentage.body.minimumFeeEGP, "2.00");

    // Validation: bad type, missing required amount, irrelevant field, bad id.
    await request(app).post("/admin/fee-rules").set(authHeader(admin))
        .send({ serviceId: SEED.electrocoServiceId, calculationType: "BOTH", fixedAmountEGP: "1.00" }).expect(400);
    await request(app).post("/admin/fee-rules").set(authHeader(admin))
        .send({ serviceId: SEED.electrocoServiceId, calculationType: "FIXED" }).expect(400);
    await request(app).post("/admin/fee-rules").set(authHeader(admin))
        .send({ serviceId: SEED.electrocoServiceId, calculationType: "FIXED", fixedAmountEGP: "1.00", percentage: "1" }).expect(400);
    await request(app).post("/admin/fee-rules").set(authHeader(admin))
        .send({ serviceId: "not-a-uuid", calculationType: "FIXED", fixedAmountEGP: "1.00" }).expect(400);

    // Unknown service is a clear 404 (foreign key), never a 500.
    await request(app).post("/admin/fee-rules").set(authHeader(admin))
        .send({ serviceId: "99999999-9999-4999-8999-999999999999", calculationType: "FIXED", fixedAmountEGP: "1.00" })
        .expect(404);

    // Roles: only ADMIN writes.
    await request(app).post("/admin/fee-rules").set(authHeader(customer))
        .send({ serviceId: SEED.electrocoServiceId, calculationType: "FIXED", fixedAmountEGP: "1.00" }).expect(403);
    await request(app).post("/admin/fee-rules")
        .send({ serviceId: SEED.electrocoServiceId, calculationType: "FIXED", fixedAmountEGP: "1.00" }).expect(401);

    // Keep the shared test database clean for the other suites.
    await testPool.query("DELETE FROM fee_rule WHERE rule_id IN ($1, $2)", [created.body.ruleId, percentage.body.ruleId]);
});


test("electricity and water services accept FIXED fee rules only (brief section 2.6)", async () => {
    const admin = await registerUser("ADMIN");

    for (const serviceId of [SEED.electrocoServiceId, SEED.aquacoServiceId]) {
        const res = await request(app)
            .post("/admin/fee-rules")
            .set(authHeader(admin))
            .send({ serviceId, calculationType: "PERCENTAGE", percentage: "1.5", isActive: false })
            .expect(400);
        assert.equal(res.body.error.code, "VALIDATION_ERROR");
        assert.match(res.body.error.message, /FIXED fee only/);
    }

    // Mobile top-up keeps percentage + minimum fee.
    await request(app)
        .post("/admin/fee-rules")
        .set(authHeader(admin))
        .send({ serviceId: SEED.topupnetServiceId, calculationType: "PERCENTAGE", percentage: "1.5", minimumFeeEGP: "1.00", isActive: false })
        .expect(201);

    // Even a rule that already exists cannot take a percentage on a utility.
    const inserted = await testPool.query(
        "INSERT INTO fee_rule (service_id, calculation_type, percentage, is_active) VALUES ($1, 'PERCENTAGE', 1.5, FALSE) RETURNING rule_id",
        [SEED.aquacoServiceId]
    );
    await request(app)
        .patch(`/admin/fee-rules/${inserted.rows[0].rule_id}`)
        .set(authHeader(admin))
        .send({ percentage: "2.0" })
        .expect(400);

    // Keep the shared test database clean for the other suites.
    await testPool.query("DELETE FROM fee_rule WHERE service_id = $1 AND calculation_type = 'PERCENTAGE' AND is_active = FALSE AND rule_id <> '40000000-0000-4000-8000-000000000003'", [SEED.topupnetServiceId]);
    await testPool.query("DELETE FROM fee_rule WHERE rule_id = $1", [inserted.rows[0].rule_id]);
});
