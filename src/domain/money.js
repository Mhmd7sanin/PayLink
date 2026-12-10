const Decimal = require("decimal.js");

// Exact EGP money handling. All amounts are decimal.js values,
// never JavaScript floating-point numbers.
const MONEY_PLACES = 2;

function toDecimal(value) {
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

    return amount;
}

function parseEGP(value) {
    const amount = toDecimal(value);

    if (amount.decimalPlaces() > MONEY_PLACES) {
        throw new RangeError(`Money amount must have at most 2 decimal places: ${String(value)}`);
    }

    return amount;
}

function roundEGP(value) {
    return toDecimal(value).toDecimalPlaces(MONEY_PLACES, Decimal.ROUND_HALF_UP);
}

function formatEGP(value) {
    return roundEGP(value).toFixed(MONEY_PLACES);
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
