const test = require("node:test");
const assert = require("node:assert/strict");

const {
    parseEGP,
    formatEGP,
    roundEGP,
    addEGP,
    subtractEGP,
    sumEGP
} = require("../../src/domain/money");

test("parseEGP accepts valid EGP amounts", () => {
    assert.equal(formatEGP(parseEGP("350.00")), "350.00");
    assert.equal(formatEGP(parseEGP(350)), "350.00");
    assert.equal(formatEGP(parseEGP("2.5")), "2.50");
});

test("money arithmetic is exact decimal, never floating point", () => {
    // 0.1 + 0.2 is 0.30000000000000004 in binary floating point.
    assert.equal(formatEGP(addEGP("0.10", "0.20")), "0.30");
    assert.equal(formatEGP(subtractEGP("352.50", "2.50")), "350.00");
    assert.equal(formatEGP(sumEGP(["0.10", "0.20", "0.30"])), "0.60");
    assert.equal(formatEGP(sumEGP([])), "0.00");
});

test("roundEGP rounds half-up to two decimal places", () => {
    assert.equal(formatEGP(roundEGP("1.005")), "1.01");
    assert.equal(formatEGP(roundEGP("1.004")), "1.00");
    // 2.675 is notoriously 2.67 in floating point; exact decimal gives 2.68.
    assert.equal(formatEGP(roundEGP("2.675")), "2.68");
});

test("parseEGP rejects amounts with more than two decimal places", () => {
    assert.throws(() => parseEGP("1.234"), /at most 2 decimal places/);
    assert.throws(() => parseEGP("0.001"), /at most 2 decimal places/);
});

test("parseEGP rejects invalid money values", () => {
    const invalidValues = ["", null, undefined, "abc", Number.NaN, Infinity, true, [], {}];

    for (const value of invalidValues) {
        assert.throws(
            () => parseEGP(value),
            /Invalid money amount/,
            `expected rejection for: ${String(value)}`
        );
    }
});
