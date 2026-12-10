const test = require("node:test");
const assert = require("node:assert/strict");

const { formatEGP } = require("../../src/domain/money");
const { calculateFee, isPromotionActive } = require("../../src/domain/fees");

const ELECTRO_BILLER_ID = "10000000-0000-4000-8000-000000000001";
const TOPUP_BILLER_ID = "10000000-0000-4000-8000-000000000003";

const fixedRule = {
    calculationType: "FIXED",
    fixedAmount: "2.50",
    isActive: true
};

const percentageRule = {
    calculationType: "PERCENTAGE",
    percentage: "1.5",
    minimumFee: "1.00",
    isActive: true
};

function activePromotion(overrides = {}) {
    return {
        billerId: ELECTRO_BILLER_ID,
        isActive: true,
        startDate: new Date("2026-12-01T00:00:00Z"),
        endDate: new Date("2026-12-31T23:59:59Z"),
        ...overrides
    };
}

const NOW = new Date("2026-12-10T12:00:00Z");

test("fixed fee is 2.50 EGP regardless of the bill amount", () => {
    assert.equal(formatEGP(calculateFee({ amountEGP: "350.00", feeRule: fixedRule })), "2.50");
    assert.equal(formatEGP(calculateFee({ amountEGP: "5.00", feeRule: fixedRule })), "2.50");
    assert.equal(formatEGP(calculateFee({ amountEGP: "9999.99", feeRule: fixedRule })), "2.50");
});

test("percentage fee is 1.5% of the amount with a 1 EGP minimum", () => {
    assert.equal(formatEGP(calculateFee({ amountEGP: "100.00", feeRule: percentageRule })), "1.50");
    assert.equal(formatEGP(calculateFee({ amountEGP: "200.00", feeRule: percentageRule })), "3.00");
    // 50.00 * 1.5% = 0.75, raised to the 1.00 minimum.
    assert.equal(formatEGP(calculateFee({ amountEGP: "50.00", feeRule: percentageRule })), "1.00");
    // 33.33 * 1.5% = 0.49995 -> rounds half-up to 0.50 -> raised to the minimum.
    assert.equal(formatEGP(calculateFee({ amountEGP: "33.33", feeRule: percentageRule })), "1.00");
    // 200.33 * 1.5% = 3.00495 -> rounds half-up to 3.00.
    assert.equal(formatEGP(calculateFee({ amountEGP: "200.33", feeRule: percentageRule })), "3.00");
});

test("an active promotion for this biller makes the fee zero", () => {
    const fee = calculateFee({
        amountEGP: "350.00",
        feeRule: fixedRule,
        promotion: activePromotion(),
        billerId: ELECTRO_BILLER_ID,
        at: NOW
    });

    assert.equal(formatEGP(fee), "0.00");
});

test("promotion does not apply when inactive, for another biller, or outside its dates", () => {
    const base = { amountEGP: "350.00", feeRule: fixedRule, billerId: ELECTRO_BILLER_ID, at: NOW };

    assert.equal(
        formatEGP(calculateFee({ ...base, promotion: activePromotion({ isActive: false }) })),
        "2.50"
    );
    assert.equal(
        formatEGP(calculateFee({ ...base, promotion: activePromotion(), billerId: TOPUP_BILLER_ID })),
        "2.50"
    );
    assert.equal(
        formatEGP(calculateFee({ ...base, promotion: activePromotion(), at: new Date("2026-11-30T23:59:59Z") })),
        "2.50"
    );
    assert.equal(
        formatEGP(calculateFee({ ...base, promotion: activePromotion(), at: new Date("2027-01-01T00:00:00Z") })),
        "2.50"
    );
    // No promotion at all: normal fee.
    assert.equal(formatEGP(calculateFee(base)), "2.50");
});

test("promotion start and end instants are inclusive", () => {
    const promotion = activePromotion();

    assert.equal(isPromotionActive(promotion, ELECTRO_BILLER_ID, promotion.startDate), true);
    assert.equal(isPromotionActive(promotion, ELECTRO_BILLER_ID, promotion.endDate), true);
    assert.equal(isPromotionActive(promotion, ELECTRO_BILLER_ID, NOW), true);
    assert.equal(isPromotionActive(null, ELECTRO_BILLER_ID, NOW), false);
});

test("missing, inactive or unknown fee rules are rejected", () => {
    assert.throws(() => calculateFee({ amountEGP: "100.00", feeRule: null }), /Fee rule is required/);
    assert.throws(
        () => calculateFee({ amountEGP: "100.00", feeRule: { ...fixedRule, isActive: false } }),
        /Fee rule is not active/
    );
    assert.throws(
        () => calculateFee({ amountEGP: "100.00", feeRule: { calculationType: "TIERED", isActive: true } }),
        /Unsupported fee calculation type/
    );
    assert.throws(
        () => calculateFee({ amountEGP: "100.00", feeRule: { calculationType: "FIXED", isActive: true } }),
        /Invalid money amount/
    );
});

test("negative amounts, fees and percentages are rejected", () => {
    assert.throws(
        () => calculateFee({ amountEGP: "-1.00", feeRule: fixedRule }),
        /Fee calculation amount cannot be negative/
    );
    assert.throws(
        () => calculateFee({ amountEGP: "10.00", feeRule: { ...fixedRule, fixedAmount: "-2.50" } }),
        /Fee amount cannot be negative/
    );
    assert.throws(
        () => calculateFee({ amountEGP: "10.00", feeRule: { ...percentageRule, percentage: "-1.5" } }),
        /Percentage cannot be negative/
    );
});
