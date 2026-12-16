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

const appPool = require("../../src/db/pool");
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
    topupnetRuleId: "40000000-0000-4000-8000-000000000003"
};

const NOW = new Date("2026-12-10T12:00:00Z");

let testPool;
let sequence = 0;
let createdFeeRuleIds = [];
let createdPromotionIds = [];

before(async () => {
    testPool = await createTestPool();
});

after(async () => {
    await appPool.end();
    if (testPool) await testPool.end();
});

beforeEach(async () => {
    await resetTestDb(testPool);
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
});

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
