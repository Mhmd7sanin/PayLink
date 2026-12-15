const test = require("node:test");
const assert = require("node:assert/strict");

const {
    createTopUpNetAdapter,
    TopUpNetAdapterError,
    parseTopUpNetCallback,
    verifyTopUpNetSecret
} = require("../../src/modules/integrations/topupnet");

const PAYMENT_REFERENCE = "PAY-20261215-000001";
const BILLER_REFERENCE = "TN-000001";
const EXTERNAL_EVENT_ID = `TN-CB-${PAYMENT_REFERENCE}-1`;
const SECRET = "mock-shared-secret";

function successBody(overrides = {}) {
    return {
        paymentReference: PAYMENT_REFERENCE,
        billerReference: BILLER_REFERENCE,
        result: "SUCCESS",
        externalEventId: EXTERNAL_EVENT_ID,
        reason: null,
        ...overrides
    };
}

function failedBody(overrides = {}) {
    return {
        paymentReference: PAYMENT_REFERENCE,
        billerReference: BILLER_REFERENCE,
        result: "FAILED",
        externalEventId: EXTERNAL_EVENT_ID,
        reason: "TopUpNet rejected the top-up",
        ...overrides
    };
}

function assertCallbackError(fn, messagePattern) {
    assert.throws(fn, (error) => {
        assert.equal(error instanceof TopUpNetAdapterError, true, `expected TopUpNetAdapterError, got: ${error}`);
        assert.equal(error.code, "BILLER_MALFORMED_CALLBACK");
        assert.match(error.message, messagePattern);
        return true;
    });
}

test("public exports preserve the adapter surface and add the callback helpers", () => {
    assert.equal(typeof createTopUpNetAdapter, "function");
    assert.equal(typeof TopUpNetAdapterError, "function");
    assert.equal(typeof parseTopUpNetCallback, "function");
    assert.equal(typeof verifyTopUpNetSecret, "function");
});

test("valid SUCCESS callback parses and maps to SUCCEEDED", () => {
    const parsed = parseTopUpNetCallback(successBody());

    assert.deepEqual(parsed, {
        paymentReference: PAYMENT_REFERENCE,
        billerReference: BILLER_REFERENCE,
        outcome: "SUCCEEDED",
        externalEventId: EXTERNAL_EVENT_ID,
        reason: null
    });
});

test("valid FAILED callback parses and maps to REFUSED with its reason", () => {
    const parsed = parseTopUpNetCallback(failedBody());

    assert.deepEqual(parsed, {
        paymentReference: PAYMENT_REFERENCE,
        billerReference: BILLER_REFERENCE,
        outcome: "REFUSED",
        externalEventId: EXTERNAL_EVENT_ID,
        reason: "TopUpNet rejected the top-up"
    });
});

test("missing or empty paymentReference is rejected", () => {
    for (const value of [undefined, null, "", "   ", 123]) {
        assertCallbackError(
            () => parseTopUpNetCallback(successBody({ paymentReference: value })),
            /paymentReference is required/
        );
    }
});

test("missing or empty billerReference is rejected", () => {
    for (const value of [undefined, null, "", "   ", 123]) {
        assertCallbackError(
            () => parseTopUpNetCallback(successBody({ billerReference: value })),
            /billerReference is required/
        );
    }
});

test("missing or empty externalEventId is rejected", () => {
    for (const value of [undefined, null, "", "   ", 123]) {
        assertCallbackError(
            () => parseTopUpNetCallback(successBody({ externalEventId: value })),
            /externalEventId is required/
        );
    }
});

test("missing result is rejected", () => {
    for (const value of [undefined, null, ""]) {
        assertCallbackError(() => parseTopUpNetCallback(successBody({ result: value })), /result is required/);
    }
});

test("unsupported result values are rejected", () => {
    for (const value of ["PENDING", "SUCCEEDED", "REFUSED", "success", "failed ", 123, true]) {
        assertCallbackError(
            () => parseTopUpNetCallback(successBody({ result: value })),
            /Unsupported callback result/
        );
    }
});

test("null and malformed payloads are rejected", () => {
    for (const body of [null, undefined, "callback", 42, true, []]) {
        assertCallbackError(() => parseTopUpNetCallback(body), /must be a JSON object/);
    }
});

test("failure reason is optional and never invented", () => {
    const withoutReason = failedBody();
    delete withoutReason.reason;
    assert.equal(parseTopUpNetCallback(withoutReason).reason, null);

    assert.equal(parseTopUpNetCallback(failedBody({ reason: null })).reason, null);
    assert.equal(parseTopUpNetCallback(failedBody({ reason: "  " })).reason, null);
    assert.equal(parseTopUpNetCallback(failedBody({ reason: "Insufficient funds" })).reason, "Insufficient funds");
});

test("a non-string reason is a malformed callback", () => {
    for (const value of [123, {}, [], true]) {
        assertCallbackError(
            () => parseTopUpNetCallback(failedBody({ reason: value })),
            /reason must be a string or null/
        );
    }
});

test("correct secret is accepted", () => {
    assert.equal(verifyTopUpNetSecret(SECRET, SECRET), true);
});

test("incorrect secret of the same length is rejected", () => {
    assert.equal(verifyTopUpNetSecret("mock-shared-secreX", SECRET), false);
});

test("missing header value is rejected", () => {
    for (const value of [undefined, null, "", 123, {}]) {
        assert.equal(verifyTopUpNetSecret(value, SECRET), false);
    }
});

test("missing expected secret fails closed", () => {
    for (const expected of [undefined, null, "", 123]) {
        assert.equal(verifyTopUpNetSecret(SECRET, expected), false);
    }
    assert.equal(verifyTopUpNetSecret("", ""), false);
});

test("different-length secrets are rejected safely without throwing", () => {
    assert.equal(verifyTopUpNetSecret("short", SECRET), false);
    assert.equal(verifyTopUpNetSecret(`${SECRET}-with-extra`, SECRET), false);
    assert.equal(verifyTopUpNetSecret(SECRET, "short"), false);
});

test("secret values never appear in error messages", () => {
    const sentinel = "top-secret-sentinel-123";

    assertCallbackError(
        () => parseTopUpNetCallback(successBody({ result: sentinel })),
        /Unsupported callback result/
    );

    try {
        parseTopUpNetCallback(successBody({ result: sentinel }));
        assert.fail("expected parse to throw");
    } catch (error) {
        assert.equal(error.message.includes(sentinel), false);
    }

    // Verification failures return false instead of throwing anything leak-prone.
    assert.equal(verifyTopUpNetSecret(sentinel, "a-different-secret"), false);
});
