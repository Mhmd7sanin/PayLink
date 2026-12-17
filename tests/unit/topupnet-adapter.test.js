const test = require("node:test");
const assert = require("node:assert/strict");
const Decimal = require("decimal.js");

const { formatEGP } = require("../../src/domain/money");
const { createTopUpNetAdapter } = require("../../src/modules/integrations/topupnet");

const adapter = createTopUpNetAdapter();

function inquireWith(phoneNumber, amountEGP) {
    return adapter.inquire({ phone_number: phoneNumber }, { amountEGP });
}

test("(adapter factory) creates an adapter exposing inquire()", () => {
    assert.equal(typeof adapter.inquire, "function");
});

test("inquire accepts a valid Egyptian mobile number and amount", () => {
    const result = inquireWith("01012345678", "350.00");

    assert.equal(Decimal.isDecimal(result.billAmountEGP), true);
    assert.equal(formatEGP(result.billAmountEGP), "350.00");
});

test("inquire accepts all Egyptian mobile prefixes 010, 011, 012 and 015", () => {
    for (const phone of ["01012345678", "01112345678", "01212345678", "01512345678"]) {
        assert.equal(formatEGP(inquireWith(phone, "100.00").billAmountEGP), "100.00");
    }
});

test("inquire returns the amount as an exact decimal via domain money handling", () => {
    assert.equal(formatEGP(inquireWith("01012345678", "33.33").billAmountEGP), "33.33");
    assert.equal(formatEGP(inquireWith("01012345678", "0.10").billAmountEGP), "0.10");
    assert.equal(formatEGP(inquireWith("01012345678", "9999.99").billAmountEGP), "9999.99");
    assert.equal(formatEGP(inquireWith("01012345678", "2.5").billAmountEGP), "2.50");
    assert.equal(formatEGP(inquireWith("01012345678", 350).billAmountEGP), "350.00");
});

test("inquire rejects a missing phone number", () => {
    for (const input of [{}, { phone_number: undefined }, { phone_number: null }, { phone_number: "" }]) {
        assert.throws(
            () => adapter.inquire(input, { amountEGP: "100.00" }),
            /phone_number is required/,
            `expected rejection for input: ${JSON.stringify(input)}`
        );
    }

    assert.throws(() => adapter.inquire(null, { amountEGP: "100.00" }), /phone_number is required/);
    assert.throws(() => adapter.inquire(undefined, { amountEGP: "100.00" }), /phone_number is required/);
    assert.throws(() => adapter.inquire(), /phone_number is required/);
});

test("inquire rejects invalid Egyptian mobile numbers", () => {
    const invalidPhones = [
        "123",
        "02012345678",
        "01312345678",
        "0101234567",
        "010123456789",
        "+201012345678",
        "0101234567a",
        "010 12345678",
        1012345678
    ];

    for (const phone of invalidPhones) {
        assert.throws(
            () => inquireWith(phone, "100.00"),
            /Invalid Egyptian mobile phone number/,
            `expected rejection for phone: ${String(phone)}`
        );
    }
});

test("inquire rejects a missing or empty amountEGP", () => {
    const phone = { phone_number: "01012345678" };

    for (const options of [undefined, {}, { amountEGP: undefined }, { amountEGP: null }, { amountEGP: "" }, { amountEGP: "   " }]) {
        assert.throws(
            () => adapter.inquire(phone, options),
            /amountEGP is required/,
            `expected rejection for options: ${JSON.stringify(options)}`
        );
    }
});

test("inquire rejects non-numeric amounts", () => {
    for (const amount of ["abc", "12a", Number.NaN, Infinity, true, [], {}]) {
        assert.throws(
            () => inquireWith("01012345678", amount),
            /Invalid money amount/,
            `expected rejection for amount: ${String(amount)}`
        );
    }
});

test("inquire rejects zero and negative amounts", () => {
    for (const amount of ["0.00", "0", "-1.00", "-0.01"]) {
        assert.throws(
            () => inquireWith("01012345678", amount),
            /Top-up amount must be greater than zero/,
            `expected rejection for amount: ${amount}`
        );
    }
});

test("inquire rejects amounts with more than two decimal places", () => {
    for (const amount of ["10.999", "0.001", "1.005"]) {
        assert.throws(
            () => inquireWith("01012345678", amount),
            /at most 2 decimal places/,
            `expected rejection for amount: ${amount}`
        );
    }
});
