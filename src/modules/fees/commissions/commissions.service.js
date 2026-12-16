const Decimal = require("decimal.js");
const config = require("../../../config");
const { parseEGP, roundEGP } = require("../../../domain/money");

// Agent commission calculation (fees module). The commission is a percentage
// of the service fee charged on an agent-assisted payment: the rate is in
// percentage points (40 means 40%, later stored as 40.0000 in
// commission.rate), never a fraction. This module only calculates — payments
// creates the commission record on completion and accounts credits the
// agent wallet. All math is Decimal.js; no floats touch money.

const RATE_MAX_DECIMAL_PLACES = 4;
const ONE_HUNDRED = new Decimal(100);

// Parses and validates a commission rate (percentage points, 0 to 100, at
// most 4 decimal places) into a Decimal.
function parseCommissionRate(value) {
    if (
        value === null ||
        value === undefined ||
        value === "" ||
        typeof value === "boolean" ||
        (typeof value === "object" && !Decimal.isDecimal(value)) ||
        (typeof value === "string" && value.trim() === "")
    ) {
        throw new TypeError(`Invalid commission rate: ${String(value)}`);
    }

    let rate;
    try {
        rate = new Decimal(value);
    } catch {
        throw new TypeError(`Invalid commission rate: ${String(value)}`);
    }

    if (!rate.isFinite()) {
        throw new TypeError(`Invalid commission rate: ${String(value)}`);
    }

    if (rate.isNegative()) {
        throw new RangeError(`Commission rate cannot be negative: ${String(value)}`);
    }

    if (rate.greaterThan(ONE_HUNDRED)) {
        throw new RangeError(`Commission rate must not exceed 100: ${String(value)}`);
    }

    if (rate.decimalPlaces() > RATE_MAX_DECIMAL_PLACES) {
        throw new RangeError(`Commission rate must have at most 4 decimal places: ${String(value)}`);
    }

    return rate;
}

/**
 * Calculates the agent commission for a completed, agent-assisted payment.
 *
 * @param {object} input
 * @param {string|Decimal} input.serviceFeeEGP - Exact service fee charged.
 * @param {string|null} [input.agentAccountId] - Agent who assisted; missing,
 *   null, empty or whitespace-only means the payment earns no commission.
 *   Non-string, non-null values are rejected with a TypeError.
 * @param {string|Decimal} [input.commissionRatePercent] - Percentage-point
 *   rate override for tests/callers; defaults to the configured
 *   AGENT_COMMISSION_RATE (40).
 * @returns {{ commissionRatePercent: Decimal, commissionAmountEGP: Decimal,
 *   isEligible: boolean }} Amount is rounded half-up to 2dp exactly once;
 *   ineligible payments return a zero amount at the configured rate.
 */
function calculateCommission({ serviceFeeEGP, agentAccountId = null, commissionRatePercent } = {}) {
    const serviceFee = parseEGP(serviceFeeEGP);

    if (serviceFee.isNegative()) {
        throw new RangeError(`Service fee cannot be negative: ${String(serviceFeeEGP)}`);
    }

    const rate = parseCommissionRate(
        commissionRatePercent === undefined ? config.agentCommissionRate : commissionRatePercent
    );

    if (
        agentAccountId !== null &&
        agentAccountId !== undefined &&
        typeof agentAccountId !== "string"
    ) {
        throw new TypeError(`Invalid agentAccountId: ${String(agentAccountId)}`);
    }

    const isEligible = typeof agentAccountId === "string" && agentAccountId.trim() !== "";

    const commissionAmountEGP = isEligible
        ? roundEGP(serviceFee.times(rate).div(ONE_HUNDRED))
        : new Decimal(0);

    return {
        commissionRatePercent: rate,
        commissionAmountEGP,
        isEligible
    };
}

module.exports = { calculateCommission };
