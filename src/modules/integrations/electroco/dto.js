const { parseEGP, formatEGP } = require("../../../domain/money");
const { BillerProtocolError } = require("./errors");

// Pure translation between ElectroCo's wire format (v1: REST/JSON, EGP
// decimal strings, PAID/REFUSED statuses) and PayLink's internal
// integration contract. Every ElectroCo-specific field name lives here,
// so the future v2 change is confined to this file, the adapter's
// request construction, and the mock.

// Throws a BillerProtocolError for a malformed ElectroCo response.
function protocolError(message, externalCode) {
    return new BillerProtocolError(message, externalCode === undefined ? {} : { externalCode });
}

// Validates that a response body is a JSON object (not null/array/scalar).
function assertResponseObject(body, context) {
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
        throw protocolError(`ElectroCo ${context} response must be a JSON object`);
    }
    return body;
}

// Validates a wire amount: a non-negative decimal string, at most two places.
// Returns the amount as a Decimal; anything else is a protocol error.
function parseWireAmount(value, fieldName) {
    if (typeof value !== "string") {
        throw protocolError(`ElectroCo response field ${fieldName} must be a decimal string`);
    }
    let amount;
    try {
        amount = parseEGP(value);
    } catch (error) {
        throw new BillerProtocolError(
            `ElectroCo response field ${fieldName} is not a valid EGP amount: ${value}`,
            { cause: error }
        );
    }
    if (amount.isNegative()) {
        throw protocolError(`ElectroCo response field ${fieldName} must not be negative: ${value}`);
    }
    return amount;
}

// Extracts and validates meter_number from an internal inquiry/payment
// input object. Throws TypeError before any HTTP request is made.
function extractMeterNumber(input) {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
        throw new TypeError("input must be an object containing meter_number");
    }
    const meterNumber = input.meter_number;
    if (typeof meterNumber !== "string" || meterNumber.trim() === "") {
        throw new TypeError("input.meter_number must be a non-empty string");
    }
    return meterNumber.trim();
}

// Maps an ElectroCo bill-inquiry response to the internal inquiry result.
function toInquiryResult(body) {
    assertResponseObject(body, "bill inquiry");
    return { billAmountEGP: parseWireAmount(body.amountEGP, "amountEGP") };
}

// Maps an ElectroCo payment/status response to the internal outcome:
// PAID -> SUCCEEDED (billerReference preserved), REFUSED -> REFUSED
// (reason preserved). Anything else is a protocol error.
function toPaymentResult(body) {
    assertResponseObject(body, "payment");
    parseWireAmount(body.amountEGP, "amountEGP");

    if (body.status === "PAID") {
        if (typeof body.billerReference !== "string" || body.billerReference.trim() === "") {
            throw protocolError("ElectroCo PAID response must include a billerReference");
        }
        return { outcome: "SUCCEEDED", billerReference: body.billerReference };
    }
    if (body.status === "REFUSED") {
        if (typeof body.reason !== "string" || body.reason.trim() === "") {
            throw protocolError("ElectroCo REFUSED response must include a reason");
        }
        return { outcome: "REFUSED", reason: body.reason };
    }
    throw protocolError(`ElectroCo payment response has unexpected status: ${String(body.status)}`);
}

// Builds the ElectroCo POST /payments request body from internal values.
// amountEGP is the bill amount only (a Decimal), sent as a decimal string.
function toPaymentRequest({ paymentReference, meterNumber, amountEGP }) {
    return {
        paymentReference,
        meterNumber,
        amountEGP: formatEGP(amountEGP)
    };
}

// Reads the biller's error code from an error response body, if present.
function externalErrorCode(body) {
    if (body && typeof body === "object" && body.error && typeof body.error.code === "string") {
        return body.error.code;
    }
    return undefined;
}

module.exports = {
    extractMeterNumber,
    toInquiryResult,
    toPaymentResult,
    toPaymentRequest,
    externalErrorCode
};
