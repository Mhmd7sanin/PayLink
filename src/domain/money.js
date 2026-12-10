const Decimal = require("decimal.js");

// Exact EGP money handling. All amounts are decimal.js values,
// never JavaScript floating-point numbers.

function parseEGP(value) {
    if (
        value === null ||
        value === undefined ||
        value === "" ||
        typeof value === "boolean" ||
        (typeof value === "object" && !Decimal.isDecimal(value))
    ) {
        throw new TypeError(`Invalid money amount: ${String(value)}`);
    }

    let amount;
    try {
        amount = new Decimal(value);
    } catch {
        throw new TypeError(`Invalid money amount: ${String(value)}`);
    }

    if (!amount.isFinite()) {
        throw new TypeError(`Invalid money amount: ${String(value)}`);
    }

    if (amount.decimalPlaces() > 2) {
        throw new RangeError(`Money amount must have at most 2 decimal places: ${String(value)}`);
    }

    return amount;
}

function roundEGP(value) {
    if (
        value === null ||
        value === undefined ||
        value === "" ||
        typeof value === "boolean" ||
        (typeof value === "object" && !Decimal.isDecimal(value))
    ) {
        throw new TypeError(`Invalid money amount: ${String(value)}`);
    }

    let amount;
    try {
        amount = new Decimal(value);
    } catch {
        throw new TypeError(`Invalid money amount: ${String(value)}`);
    }

    if (!amount.isFinite()) {
        throw new TypeError(`Invalid money amount: ${String(value)}`);
    }

    return amount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

function formatEGP(value) {
    return roundEGP(value).toFixed(2);
}

function addEGP(left, right) {
    return parseEGP(left).plus(parseEGP(right));
}

function subtractEGP(left, right) {
    return parseEGP(left).minus(parseEGP(right));
}

function sumEGP(values) {
    if (!Array.isArray(values)) {
        throw new TypeError("Money amounts must be provided as a list");
    }

    return values.reduce((total, value) => total.plus(parseEGP(value)), new Decimal(0));
}

module.exports = {
    parseEGP,
    formatEGP,
    roundEGP,
    addEGP,
    subtractEGP,
    sumEGP
};
