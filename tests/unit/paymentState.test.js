const test = require("node:test");
const assert = require("node:assert/strict");

const {
    PAYMENT_STATUSES,
    FINAL_PAYMENT_STATUSES,
    ALLOWED_TRANSITIONS,
    canTransition,
    assertTransition,
    getAllowedTransitions,
    isFinalStatus
} = require("../../src/domain/paymentState");

test("exposes exactly the eight payment lifecycle states", () => {
    assert.deepEqual(PAYMENT_STATUSES, [
        "INITIATED",
        "FUNDS_HELD",
        "SENT_TO_BILLER",
        "COMPLETED",
        "FAILED",
        "UNKNOWN",
        "REJECTED",
        "REFUNDED"
    ]);
});

test("allows only the transitions from the brief (section 2.5)", () => {
    assert.deepEqual(ALLOWED_TRANSITIONS, {
        INITIATED: ["FUNDS_HELD", "REJECTED"],
        FUNDS_HELD: ["SENT_TO_BILLER"],
        SENT_TO_BILLER: ["COMPLETED", "FAILED", "UNKNOWN"],
        COMPLETED: [],
        FAILED: ["REFUNDED"],
        UNKNOWN: ["COMPLETED", "FAILED"],
        REJECTED: [],
        REFUNDED: []
    });

    for (const [from, targets] of Object.entries(ALLOWED_TRANSITIONS)) {
        for (const to of targets) {
            assert.equal(canTransition(from, to), true, `${from} -> ${to} must be allowed`);
        }
    }
});

test("an Unknown payment is never refunded directly", () => {
    assert.equal(canTransition("UNKNOWN", "REFUNDED"), false);
    assert.throws(() => assertTransition("UNKNOWN", "REFUNDED"), /Invalid payment transition/);
});

test("final states have no outgoing transitions", () => {
    assert.deepEqual(FINAL_PAYMENT_STATUSES, ["COMPLETED", "REJECTED", "REFUNDED"]);

    for (const finalStatus of FINAL_PAYMENT_STATUSES) {
        assert.equal(isFinalStatus(finalStatus), true);
        assert.deepEqual(getAllowedTransitions(finalStatus), []);

        for (const target of PAYMENT_STATUSES) {
            assert.equal(
                canTransition(finalStatus, target),
                false,
                `${finalStatus} -> ${target} must be forbidden`
            );
        }
    }
});

test("rejects skipped, backwards, self and other illegal transitions", () => {
    const illegal = [
        ["INITIATED", "COMPLETED"],
        ["INITIATED", "SENT_TO_BILLER"],
        ["INITIATED", "INITIATED"],
        ["FUNDS_HELD", "COMPLETED"],
        ["SENT_TO_BILLER", "REFUNDED"],
        ["SENT_TO_BILLER", "REJECTED"],
        ["UNKNOWN", "REJECTED"],
        ["FAILED", "COMPLETED"],
        ["FAILED", "FAILED"]
    ];

    for (const [from, to] of illegal) {
        assert.equal(canTransition(from, to), false, `${from} -> ${to} must be forbidden`);
        assert.throws(
            () => assertTransition(from, to),
            /Invalid payment transition/,
            `${from} -> ${to} must throw`
        );
    }
});

test("assertTransition accepts every allowed transition", () => {
    assert.doesNotThrow(() => assertTransition("INITIATED", "FUNDS_HELD"));
    assert.doesNotThrow(() => assertTransition("UNKNOWN", "FAILED"));
    assert.doesNotThrow(() => assertTransition("FAILED", "REFUNDED"));
});

test("invalid statuses are rejected clearly", () => {
    assert.throws(() => canTransition("NOPE", "COMPLETED"), /Invalid payment status/);
    assert.throws(() => canTransition("INITIATED", ""), /Invalid payment status/);
    assert.throws(() => isFinalStatus(null), /Invalid payment status/);
    assert.throws(() => getAllowedTransitions(undefined), /Invalid payment status/);
});

test("isFinalStatus is false for every non-final state", () => {
    for (const status of ["INITIATED", "FUNDS_HELD", "SENT_TO_BILLER", "FAILED", "UNKNOWN"]) {
        assert.equal(isFinalStatus(status), false);
    }
});
