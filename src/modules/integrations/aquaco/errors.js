// Typed errors for the AquaCo adapter. Payments maps these codes:
// - BILLER_TIMEOUT / BILLER_UNAVAILABLE / BILLER_PROTOCOL after a payment
//   submission mean "unconfirmed" (UNKNOWN) - never a confirmed refusal.
// - BILLER_STATUS_PENDING is an explicit non-final signal (status inquiry).
// - BILLER_REFUSED is inquiry-only: AquaCo confirmed the meter is invalid.
const ERROR_CODES = Object.freeze({
    TIMEOUT: "BILLER_TIMEOUT",
    UNAVAILABLE: "BILLER_UNAVAILABLE",
    PROTOCOL: "BILLER_PROTOCOL",
    STATUS_PENDING: "BILLER_STATUS_PENDING",
    REFUSED: "BILLER_REFUSED"
});

class BillerError extends Error {
    constructor(code, message, cause) {
        super(message);
        this.name = "BillerError";
        this.code = code;
        if (cause !== undefined) {
            this.cause = cause;
        }
    }
}

module.exports = { BillerError, ERROR_CODES };
