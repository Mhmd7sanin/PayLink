const test = require("node:test");
const assert = require("node:assert/strict");

const { parseSoapResponse } = require("../../src/modules/integrations/aquaco/xml");
const {
    mapInquireBillResponse,
    mapPayBillResponse,
    mapQueryPaymentStatusResponse
} = require("../../src/modules/integrations/aquaco/mapping");
const { BillerError } = require("../../src/modules/integrations/aquaco/errors");

test("BillerError carries a typed code and is an Error", () => {
    const err = new BillerError("BILLER_TIMEOUT", "timed out");

    assert.ok(err instanceof Error);
    assert.equal(err.name, "BillerError");
    assert.equal(err.code, "BILLER_TIMEOUT");
    assert.equal(err.message, "timed out");
});

test("pay success maps to SUCCEEDED with the biller reference", () => {
    assert.deepEqual(
        mapPayBillResponse({ outcome: "SUCCEEDED", billerReference: "AQ-2026-0002" }),
        { outcome: "SUCCEEDED", billerReference: "AQ-2026-0002" }
    );
});

test("pay success without a biller reference is accepted (reference is optional)", () => {
    const result = mapPayBillResponse({ outcome: "SUCCEEDED" });

    assert.deepEqual(result, { outcome: "SUCCEEDED" });
    assert.ok(!("billerReference" in result));
});

test("queryStatus success works with paymentReference alone (no biller reference)", () => {
    const result = mapQueryPaymentStatusResponse({ outcome: "SUCCEEDED" });

    assert.deepEqual(result, { outcome: "SUCCEEDED" });
    assert.ok(!("billerReference" in result));
});

test("over-amount refusal maps to REFUSED with a clear customer reason", () => {
    const result = mapPayBillResponse({
        outcome: "REFUSED",
        reasonCode: "AMOUNT_EXCEEDS_BILL",
        reasonMessage: "raw biller text that must not leak"
    });

    assert.equal(result.outcome, "REFUSED");
    assert.match(result.reason, /exceeds the outstanding bill amount/i);
    assert.doesNotMatch(result.reason, /raw biller text/);
});

test("under-amount refusal explains that partial payments are not allowed", () => {
    const result = mapPayBillResponse({
        outcome: "REFUSED",
        reasonCode: "AMOUNT_BELOW_BILL",
        reasonMessage: "too low"
    });

    assert.equal(result.outcome, "REFUSED");
    assert.match(result.reason, /exact bill amount/i);
    assert.match(result.reason, /partial/i);
});

test("unknown meter and unknown refusal codes still produce safe clear reasons", () => {
    const meter = mapPayBillResponse({ outcome: "REFUSED", reasonCode: "METER_NOT_FOUND" });
    assert.match(meter.reason, /meter number/i);

    const unknown = mapPayBillResponse({
        outcome: "REFUSED",
        reasonCode: "SOME_INTERNAL_X7",
        reasonMessage: "stack trace at internal.host:1234"
    });
    assert.equal(unknown.outcome, "REFUSED");
    assert.match(unknown.reason, /refused/i);
    assert.doesNotMatch(unknown.reason, /internal\.host|SOME_INTERNAL_X7/);
});

test("PENDING after a payment submission is a non-final BILLER_STATUS_PENDING signal", () => {
    assert.throws(
        () => mapPayBillResponse({ outcome: "PENDING" }),
        (err) => err instanceof BillerError && err.code === "BILLER_STATUS_PENDING"
    );
});

test("unknown or missing outcomes are protocol errors, never REFUSED", () => {
    for (const parsed of [{ outcome: "MAYBE" }, {}, { outcome: "succeeded" }]) {
        assert.throws(
            () => mapPayBillResponse(parsed),
            (err) => err instanceof BillerError && err.code === "BILLER_PROTOCOL"
        );
    }
});

test("queryStatus maps confirmed outcomes like pay", () => {
    assert.deepEqual(
        mapQueryPaymentStatusResponse({ outcome: "SUCCEEDED", billerReference: "AQ-9" }),
        { outcome: "SUCCEEDED", billerReference: "AQ-9" }
    );
    assert.equal(
        mapQueryPaymentStatusResponse({ outcome: "REFUSED", reasonCode: "AMOUNT_EXCEEDS_BILL" }).outcome,
        "REFUSED"
    );
});

test("queryStatus PENDING stays non-final and is never converted to REFUSED", () => {
    assert.throws(
        () => mapQueryPaymentStatusResponse({ outcome: "PENDING" }),
        (err) => err instanceof BillerError && err.code === "BILLER_STATUS_PENDING"
    );
});

test("inquire success returns the exact formatted bill amount", () => {
    assert.deepEqual(
        mapInquireBillResponse({
            outcome: "SUCCEEDED",
            billAmountEGP: "350.0",
            billerReference: "AQ-2026-0001"
        }),
        { billAmountEGP: "350.00", billerReference: "AQ-2026-0001" }
    );

    const noRef = mapInquireBillResponse({ outcome: "SUCCEEDED", billAmountEGP: "12.50" });
    assert.deepEqual(noRef, { billAmountEGP: "12.50" });
    assert.ok(!("billerReference" in noRef));
});

test("inquire refusal throws BILLER_REFUSED with a clear reason", () => {
    assert.throws(
        () => mapInquireBillResponse({ outcome: "REFUSED", reasonCode: "METER_NOT_FOUND" }),
        (err) =>
            err instanceof BillerError &&
            err.code === "BILLER_REFUSED" &&
            /meter number/i.test(err.message)
    );
});

test("inquire with an invalid biller amount is a protocol error", () => {
    for (const billAmountEGP of ["350.005", "abc", "", undefined]) {
        assert.throws(
            () => mapInquireBillResponse({ outcome: "SUCCEEDED", billAmountEGP }),
            (err) => err instanceof BillerError && err.code === "BILLER_PROTOCOL"
        );
    }
    assert.throws(
        () => mapInquireBillResponse({ outcome: "PENDING" }),
        (err) => err instanceof BillerError && err.code === "BILLER_PROTOCOL"
    );
});

test("parsed SOAP responses flow through mapping end to end", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>` +
        `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aquaco="urn:paylink:aquaco:v1">` +
        `<soap:Body><aquaco:PayBillResponse>` +
        `<aquaco:Outcome>REFUSED</aquaco:Outcome>` +
        `<aquaco:ReasonCode>AMOUNT_BELOW_BILL</aquaco:ReasonCode>` +
        `<aquaco:ReasonMessage>partial not accepted</aquaco:ReasonMessage>` +
        `</aquaco:PayBillResponse></soap:Body></soap:Envelope>`;

    const result = mapPayBillResponse(parseSoapResponse(xml, "PayBill"));

    assert.equal(result.outcome, "REFUSED");
    assert.match(result.reason, /exact bill amount/i);
});
