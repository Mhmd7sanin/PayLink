const Decimal = require("decimal.js");
const { parseEGP, roundEGP } = require("./money");

// Fee calculation (brief section 2.6). Rule values come from configuration
// (the fee_rule table), never from constants hardcoded here.
// Supported rule types: FIXED and PERCENTAGE. An active promotion for the
// biller makes the fee zero for payments inside its date window.

function toNonNegativeDecimal(value, label) {
    if (
        value === null ||
        value === undefined ||
        value === "" ||
        typeof value === "boolean" ||
        (typeof value === "object" && !Decimal.isDecimal(value))
    ) {
        throw new TypeError(`Invalid ${label}: ${String(value)}`);
    }

    let amount;
    try {
        amount = new Decimal(value);
    } catch {
        throw new TypeError(`Invalid ${label}: ${String(value)}`);
    }

    if (!amount.isFinite()) {
        throw new TypeError(`Invalid ${label}: ${String(value)}`);
    }

    if (amount.isNegative()) {
        throw new RangeError(`${label} cannot be negative: ${String(value)}`);
    }

    return amount;
}

function toDate(value, label) {
    const date = value instanceof Date ? value : new Date(value);

    if (Number.isNaN(date.getTime())) {
        throw new TypeError(`Invalid ${label}: ${String(value)}`);
    }

    return date;
}

function isPromotionActive(promotion, billerId, at = new Date()) {
    if (!promotion || promotion.isActive !== true || billerId === null || billerId === undefined) {
        return false;
    }

    if (String(promotion.billerId) !== String(billerId)) {
        return false;
    }

    const moment = toDate(at, "promotion check date");
    const startDate = toDate(promotion.startDate, "promotion start date");
    const endDate = toDate(promotion.endDate, "promotion end date");

    return moment >= startDate && moment <= endDate;
}

function calculateFee({ amountEGP, feeRule, promotion = null, billerId = null, at = new Date() } = {}) {
    const amount = parseEGP(amountEGP);

    if (amount.isNegative()) {
        throw new RangeError(`Fee calculation amount cannot be negative: ${String(amountEGP)}`);
    }

    if (isPromotionActive(promotion, billerId, at)) {
        return new Decimal(0);
    }

    if (!feeRule) {
        throw new TypeError("Fee rule is required");
    }

    if (feeRule.isActive === false) {
        throw new Error("Fee rule is not active");
    }

    switch (feeRule.calculationType) {
        case "FIXED": {
            const fee = parseEGP(feeRule.fixedAmount);

            if (fee.isNegative()) {
                throw new RangeError(`Fee amount cannot be negative: ${String(feeRule.fixedAmount)}`);
            }

            return fee;
        }

        case "PERCENTAGE": {
            const percentage = toNonNegativeDecimal(feeRule.percentage, "Percentage");
            let fee = roundEGP(amount.times(percentage).div(100));

            if (feeRule.minimumFee !== null && feeRule.minimumFee !== undefined) {
                const minimumFee = parseEGP(feeRule.minimumFee);

                if (minimumFee.isNegative()) {
                    throw new RangeError(`Fee amount cannot be negative: ${String(feeRule.minimumFee)}`);
                }

                fee = Decimal.max(fee, minimumFee);
            }

            return fee;
        }

        default:
            throw new Error(`Unsupported fee calculation type: ${String(feeRule.calculationType)}`);
    }
}

module.exports = {
    calculateFee,
    isPromotionActive
};
