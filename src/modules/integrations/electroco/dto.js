const Decimal = require("decimal.js");
const { parseEGP } = require("../../../domain/money");
const { BillerProtocolError } = require("./errors");

// Pure translation between ElectroCo's wire format and PayLink's internal
// integration contract.
//
// v2 wire format (this file is the ONLY place it is known):
//   Inquiry:  GET  /v2/bills/{meterId}
//             -> { meterId, amountPiasters }
//   Pay:      POST /v2/payments { payRef, meterId, amountPiasters }
//             -> { payRef, meterId, amountPiasters, state: "SETTLED"|"REJECTED", txRef?, reason? }
//   Status:   GET  /v2/payments/{payRef} -> same shape; 202 while processing
// Amounts are integer piasters (1 EGP = 100). Internal callers always use
// EGP Decimals; conversion happens only here.

// Throws a BillerProtocolError for a malformed ElectroCo v2 response.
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

// Converts integer piasters from the wire into an exact EGP Decimal.
function piastersToEGP(value, fieldName) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw protocolError(`ElectroCo response field ${fieldName} must be a non-negative integer (piasters)`);
    }
    return new Decimal(value).div(100);
}

// Converts an exact EGP Decimal into integer piasters for the wire.
function egpToPiasters(amountEGP) {
    const amount = parseEGP(amountEGP);
    if (amount.isNegative()) {
        throw new RangeError(`amountEGP must not be negative: ${amountEGP}`);
    }
    // parseEGP guarantees at most 2dp, so x100 is always integral here.
    return amount.times(100).toNumber();
}

// Extracts and validates meter_number from an internal inquiry/payment input.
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

// Maps a v2 bill-inquiry response to the internal inquiry result.
function toInquiryResult(body) {
    assertResponseObject(body, "bill inquiry");
    return { billAmountEGP: piastersToEGP(body.amountPiasters, "amountPiasters") };
}

// Maps a v2 payment/status response to the internal outcome:
// SETTLED -> SUCCEEDED (txRef preserved), REJECTED -> REFUSED (reason preserved).
function toPaymentResult(body) {
    assertResponseObject(body, "payment");
    piastersToEGP(body.amountPiasters, "amountPiasters");

    if (body.state === "SETTLED") {
        if (typeof body.txRef !== "string" || body.txRef.trim() === "") {
            throw protocolError("ElectroCo SETTLED response must include a txRef");
        }
        return { outcome: "SUCCEEDED", billerReference: body.txRef };
    }
    if (body.state === "REJECTED") {
        if (typeof body.reason !== "string" || body.reason.trim() === "") {
            throw protocolError("ElectroCo REJECTED response must include a reason");
        }
        return { outcome: "REFUSED", reason: body.reason };
    }
    throw protocolError(`ElectroCo payment response has unexpected state: ${String(body.state)}`);
}

// Builds the v2 POST /payments request body from internal values.
function toPaymentRequest({ paymentReference, meterNumber, amountEGP }) {
    return {
        payRef: paymentReference,
        meterId: meterNumber,
        amountPiasters: egpToPiasters(amountEGP)
    };
}

// Reads the biller's error code from a v2 error response body, if present.
function externalErrorCode(body) {
    if (body && typeof body === "object" && body.error && typeof body.error.code === "string") {
        return body.error.code;
    }
    return undefined;
}

// v2 paths (centralized so adapter + tests share one definition).
const PATHS = Object.freeze({
    inquiry: (meterId) => `/v2/bills/${encodeURIComponent(meterId)}`,
    pay: () => "/v2/payments",
    status: (payRef) => `/v2/payments/${encodeURIComponent(payRef)}`
});

module.exports = {
    extractMeterNumber,
    toInquiryResult,
    toPaymentResult,
    toPaymentRequest,
    externalErrorCode,
    egpToPiasters,
    piastersToEGP,
    PATHS
};
