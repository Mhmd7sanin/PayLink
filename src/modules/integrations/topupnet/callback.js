const crypto = require("node:crypto");

const { TopUpNetAdapterError } = require("./adapter");

// TopUpNet asynchronous callback helpers. These only authenticate and
// normalize the incoming callback payload; applying the result to a
// payment (state transition, wallet, ledger, dedup) belongs to the
// Payments module, which consumes this normalized shape.
//
// Callback payload (as sent by the biller/mock):
//   { paymentReference, billerReference, result: "SUCCESS" | "FAILED",
//     externalEventId, reason: string | null }

function malformedCallback(message) {
    return new TopUpNetAdapterError("BILLER_MALFORMED_CALLBACK", message);
}

function requireIdentifier(body, field) {
    const value = body[field];

    if (typeof value !== "string" || value.trim() === "") {
        throw malformedCallback(`TopUpNet callback ${field} is required`);
    }

    return value.trim();
}

function parseTopUpNetCallback(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw malformedCallback("TopUpNet callback must be a JSON object");
    }

    const paymentReference = requireIdentifier(body, "paymentReference");
    const billerReference = requireIdentifier(body, "billerReference");
    const externalEventId = requireIdentifier(body, "externalEventId");

    if (body.result === undefined || body.result === null || body.result === "") {
        throw malformedCallback("TopUpNet callback result is required");
    }

    let outcome;
    if (body.result === "SUCCESS") {
        outcome = "SUCCEEDED";
    } else if (body.result === "FAILED") {
        outcome = "REFUSED";
    } else {
        throw malformedCallback("Unsupported callback result");
    }

    let reason = null;
    if (body.reason !== undefined && body.reason !== null) {
        if (typeof body.reason !== "string") {
            throw malformedCallback("TopUpNet callback reason must be a string or null");
        }
        reason = body.reason.trim() === "" ? null : body.reason;
    }

    return { paymentReference, billerReference, outcome, externalEventId, reason };
}

// Constant-time shared-secret check for the X-TopUpNet-Secret header.
// Fails closed: any missing/non-string input is simply not authenticated.
// Never throws and never logs either value.
function verifyTopUpNetSecret(headerValue, expectedSecret) {
    if (typeof headerValue !== "string" || headerValue === "") {
        return false;
    }

    if (typeof expectedSecret !== "string" || expectedSecret === "") {
        return false;
    }

    const provided = Buffer.from(headerValue, "utf8");
    const expected = Buffer.from(expectedSecret, "utf8");

    if (provided.length !== expected.length) {
        return false;
    }

    try {
        return crypto.timingSafeEqual(provided, expected);
    } catch {
        return false;
    }
}

module.exports = { parseTopUpNetCallback, verifyTopUpNetSecret };
