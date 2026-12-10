// Payment lifecycle from the brief (section 2.5).
// Only the transitions listed here are ever allowed.
// COMPLETED, REJECTED and REFUNDED are final states.
// UNKNOWN is never refunded directly: it must first resolve to
// COMPLETED (biller received it) or FAILED (biller did not).

const PAYMENT_STATUSES = Object.freeze([
    "INITIATED",
    "FUNDS_HELD",
    "SENT_TO_BILLER",
    "COMPLETED",
    "FAILED",
    "UNKNOWN",
    "REJECTED",
    "REFUNDED"
]);

const FINAL_PAYMENT_STATUSES = Object.freeze(["COMPLETED", "REJECTED", "REFUNDED"]);

const ALLOWED_TRANSITIONS = Object.freeze({
    INITIATED: Object.freeze(["FUNDS_HELD", "REJECTED"]),
    FUNDS_HELD: Object.freeze(["SENT_TO_BILLER"]),
    SENT_TO_BILLER: Object.freeze(["COMPLETED", "FAILED", "UNKNOWN"]),
    COMPLETED: Object.freeze([]),
    FAILED: Object.freeze(["REFUNDED"]),
    UNKNOWN: Object.freeze(["COMPLETED", "FAILED"]),
    REJECTED: Object.freeze([]),
    REFUNDED: Object.freeze([])
});

function validateStatus(status) {
    if (typeof status !== "string" || !PAYMENT_STATUSES.includes(status)) {
        throw new TypeError(`Invalid payment status: ${String(status)}`);
    }

    return status;
}

function getAllowedTransitions(status) {
    return [...ALLOWED_TRANSITIONS[validateStatus(status)]];
}

function isFinalStatus(status) {
    return FINAL_PAYMENT_STATUSES.includes(validateStatus(status));
}

function canTransition(fromStatus, toStatus) {
    validateStatus(fromStatus);
    validateStatus(toStatus);

    return ALLOWED_TRANSITIONS[fromStatus].includes(toStatus);
}

function assertTransition(fromStatus, toStatus) {
    if (!canTransition(fromStatus, toStatus)) {
        throw new Error(`Invalid payment transition from ${fromStatus} to ${toStatus}`);
    }
}

module.exports = {
    PAYMENT_STATUSES,
    FINAL_PAYMENT_STATUSES,
    ALLOWED_TRANSITIONS,
    validateStatus,
    getAllowedTransitions,
    isFinalStatus,
    canTransition,
    assertTransition
};
