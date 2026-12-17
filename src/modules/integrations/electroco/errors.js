// Typed errors for the ElectroCo adapter. Payments distinguishes them by
// class/code: BillerTimeoutError means the outcome is unknown (the hold
// must stay in place), BillerProtocolError means the biller's response
// did not match the agreed wire contract.

// Thrown when the biller did not answer definitively: timeout, transport
// failure, HTTP 5xx, or a still-processing status. The payment outcome is
// ambiguous and must be resolved later via queryStatus — never treated
// as a confirmed success or refusal.
class BillerTimeoutError extends Error {
    constructor(message, options = {}) {
        super(message);
        this.name = "BillerTimeoutError";
        this.code = "BILLER_TIMEOUT";
        if (options.cause !== undefined) {
            this.cause = options.cause;
        }
    }
}

// Thrown when the biller's response is malformed or unexpected: invalid
// JSON, missing/invalid fields, an unknown status value, or an unexpected
// HTTP status. Carries the biller's own error code as externalCode when
// one was present (e.g. METER_NOT_FOUND on inquiry).
class BillerProtocolError extends Error {
    constructor(message, options = {}) {
        super(message);
        this.name = "BillerProtocolError";
        this.code = "BILLER_PROTOCOL_ERROR";
        if (options.externalCode !== undefined) {
            this.externalCode = options.externalCode;
        }
        if (options.cause !== undefined) {
            this.cause = options.cause;
        }
    }
}

module.exports = { BillerTimeoutError, BillerProtocolError };
