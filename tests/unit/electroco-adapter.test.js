const test = require("node:test");
const assert = require("node:assert/strict");

const { createElectroCoAdapter } = require("../../src/modules/integrations/electroco/electroco.adapter");
const {
    BillerTimeoutError,
    BillerProtocolError
} = require("../../src/modules/integrations/electroco/errors");
const { parseEGP, formatEGP } = require("../../src/domain/money");

const BASE_URL = "http://electroco.test";

// Builds a fake fetchImpl that records calls and delegates to responder.
function fakeFetch(responder) {
    const calls = [];
    const fetchImpl = async (url, options) => {
        calls.push({ url, options });
        return responder(url, options);
    };
    return { fetchImpl, calls };
}

// Builds a minimal fetch Response-like object with a JSON body.
function jsonResponse(status, body) {
    return { status, json: async () => body };
}

// Creates an adapter against the fake fetch with test defaults.
function makeAdapter(fetchImpl, overrides = {}) {
    return createElectroCoAdapter({
        baseUrl: BASE_URL,
        apiKey: "test-key",
        signingSecret: "test-secret",
        timeoutMs: 10000,
        fetchImpl,
        ...overrides
    });
}

test("inquire returns the bill amount as a Decimal for a known meter", async () => {
    const { fetchImpl, calls } = fakeFetch(async () =>
        jsonResponse(200, { meterId: "123456789", amountPiasters: 35000 })
    );
    const adapter = makeAdapter(fetchImpl);

    const result = await adapter.inquire({ meter_number: "123456789" });

    assert.equal(formatEGP(result.billAmountEGP), "350.00");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${BASE_URL}/v2/bills/123456789`);
    assert.equal(calls[0].options.method, "GET");
    assert.ok(calls[0].options.signal instanceof AbortSignal);
});

test("inquire URL-encodes the meter number in the path", async () => {
    const { fetchImpl, calls } = fakeFetch(async () =>
        jsonResponse(200, { meterId: "12 34/56", amountPiasters: 1000 })
    );
    const adapter = makeAdapter(fetchImpl);

    await adapter.inquire({ meter_number: "12 34/56" });

    assert.equal(calls[0].url, `${BASE_URL}/v2/bills/12%2034%2F56`);
});

test("inquire throws BillerProtocolError with externalCode for an unknown meter", async () => {
    const { fetchImpl } = fakeFetch(async () =>
        jsonResponse(404, { error: { code: "METER_NOT_FOUND", message: "No bill found" } })
    );
    const adapter = makeAdapter(fetchImpl);

    await assert.rejects(adapter.inquire({ meter_number: "000000000" }), (error) => {
        assert.ok(error instanceof BillerProtocolError);
        assert.equal(error.externalCode, "METER_NOT_FOUND");
        return true;
    });
});

test("inquire throws BillerProtocolError when the response amount is missing", async () => {
    const { fetchImpl } = fakeFetch(async () => jsonResponse(200, { meterId: "123456789" }));
    const adapter = makeAdapter(fetchImpl);

    await assert.rejects(adapter.inquire({ meter_number: "123456789" }), BillerProtocolError);
});

test("inquire throws BillerProtocolError for an invalid monetary amount", async () => {
    const { fetchImpl } = fakeFetch(async () =>
        jsonResponse(200, { meterId: "123456789", amountEGP: "350.005" })
    );
    const adapter = makeAdapter(fetchImpl);

    await assert.rejects(adapter.inquire({ meter_number: "123456789" }), BillerProtocolError);
});

test("inquire throws BillerProtocolError when the response body is not JSON", async () => {
    const { fetchImpl } = fakeFetch(async () => ({
        status: 200,
        json: async () => {
            throw new SyntaxError("Unexpected token");
        }
    }));
    const adapter = makeAdapter(fetchImpl);

    await assert.rejects(adapter.inquire({ meter_number: "123456789" }), BillerProtocolError);
});

test("inquire rejects a missing meter number without making an HTTP request", async () => {
    const { fetchImpl, calls } = fakeFetch(async () => jsonResponse(200, {}));
    const adapter = makeAdapter(fetchImpl);

    await assert.rejects(adapter.inquire({}), TypeError);
    await assert.rejects(adapter.inquire(null), TypeError);
    await assert.rejects(adapter.inquire({ meter_number: "   " }), TypeError);
    assert.equal(calls.length, 0);
});

test("pay maps SETTLED to SUCCEEDED and preserves the biller reference", async () => {
    const { fetchImpl, calls } = fakeFetch(async () =>
        jsonResponse(200, {
            payRef: "PAY-20261215-000001",
            meterId: "123456789",
            amountPiasters: 35000,
            state: "SETTLED",
            txRef: "EC-000001"
        })
    );
    const adapter = makeAdapter(fetchImpl);

    const result = await adapter.pay({
        paymentReference: "PAY-20261215-000001",
        amountEGP: "350.00",
        input: { meter_number: "123456789" }
    });

    assert.deepEqual(result, { outcome: "SUCCEEDED", billerReference: "EC-000001" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${BASE_URL}/v2/payments`);
    assert.equal(calls[0].options.method, "POST");
    assert.deepEqual(JSON.parse(calls[0].options.body), {
        payRef: "PAY-20261215-000001",
        meterId: "123456789",
        amountPiasters: 35000
    });
});

test("pay accepts a Decimal amount and sends it as an EGP string", async () => {
    const { fetchImpl, calls } = fakeFetch(async () =>
        jsonResponse(200, {
            payRef: "PAY-20261215-000002",
            meterId: "123456789",
            amountPiasters: 35000,
            state: "SETTLED",
            txRef: "EC-000002"
        })
    );
    const adapter = makeAdapter(fetchImpl);

    await adapter.pay({
        paymentReference: "PAY-20261215-000002",
        amountEGP: parseEGP("350.00"),
        input: { meter_number: "123456789" }
    });

    assert.equal(JSON.parse(calls[0].options.body).amountPiasters, 35000);
});

test("pay maps an explicit REFUSED response to REFUSED with its reason", async () => {
    const { fetchImpl } = fakeFetch(async () =>
        jsonResponse(200, {
            payRef: "PAY-20261215-000003",
            meterId: "123456789",
            amountPiasters: 10000,
            state: "REJECTED",
            reason: "AMOUNT_MISMATCH"
        })
    );
    const adapter = makeAdapter(fetchImpl);

    const result = await adapter.pay({
        paymentReference: "PAY-20261215-000003",
        amountEGP: "100.00",
        input: { meter_number: "123456789" }
    });

    assert.deepEqual(result, { outcome: "REFUSED", reason: "AMOUNT_MISMATCH" });
});

test("pay rejects an invalid amount before making an HTTP request", async () => {
    const { fetchImpl, calls } = fakeFetch(async () => jsonResponse(200, {}));
    const adapter = makeAdapter(fetchImpl);

    await assert.rejects(
        adapter.pay({
            paymentReference: "PAY-20261215-000004",
            amountEGP: "350.005",
            input: { meter_number: "123456789" }
        }),
        RangeError
    );
    assert.equal(calls.length, 0);
});

test("pay rejects a missing payment reference before making an HTTP request", async () => {
    const { fetchImpl, calls } = fakeFetch(async () => jsonResponse(200, {}));
    const adapter = makeAdapter(fetchImpl);

    await assert.rejects(
        adapter.pay({ amountEGP: "350.00", input: { meter_number: "123456789" } }),
        TypeError
    );
    assert.equal(calls.length, 0);
});

test("pay throws BillerTimeoutError on a transport failure", async () => {
    const { fetchImpl } = fakeFetch(async () => {
        throw new TypeError("fetch failed");
    });
    const adapter = makeAdapter(fetchImpl);

    await assert.rejects(
        adapter.pay({
            paymentReference: "PAY-20261215-000005",
            amountEGP: "350.00",
            input: { meter_number: "123456789" }
        }),
        (error) => {
            assert.ok(error instanceof BillerTimeoutError);
            assert.equal(error.code, "BILLER_TIMEOUT");
            assert.ok(error.cause instanceof TypeError);
            return true;
        }
    );
});

test("pay throws BillerTimeoutError on an HTTP 5xx response", async () => {
    const { fetchImpl } = fakeFetch(async () =>
        jsonResponse(503, { error: { code: "INTERNAL_ERROR", message: "boom" } })
    );
    const adapter = makeAdapter(fetchImpl);

    await assert.rejects(
        adapter.pay({
            paymentReference: "PAY-20261215-000006",
            amountEGP: "350.00",
            input: { meter_number: "123456789" }
        }),
        BillerTimeoutError
    );
});

test("pay throws BillerTimeoutError when the request times out", async () => {
    const { fetchImpl } = fakeFetch(async () => {
        const error = new Error("The operation was aborted due to timeout");
        error.name = "TimeoutError";
        throw error;
    });
    const adapter = makeAdapter(fetchImpl);

    await assert.rejects(
        adapter.pay({
            paymentReference: "PAY-20261215-000007",
            amountEGP: "350.00",
            input: { meter_number: "123456789" }
        }),
        BillerTimeoutError
    );
});

test("queryStatus maps SETTLED to SUCCEEDED", async () => {
    const { fetchImpl, calls } = fakeFetch(async () =>
        jsonResponse(200, {
            payRef: "PAY-20261215-000001",
            meterId: "123456789",
            amountPiasters: 35000,
            state: "SETTLED",
            txRef: "EC-000001"
        })
    );
    const adapter = makeAdapter(fetchImpl);

    const result = await adapter.queryStatus({ paymentReference: "PAY-20261215-000001" });

    assert.deepEqual(result, { outcome: "SUCCEEDED", billerReference: "EC-000001" });
    assert.equal(calls[0].url, `${BASE_URL}/v2/payments/PAY-20261215-000001`);
    assert.equal(calls[0].options.method, "GET");
});

test("queryStatus maps an explicit REFUSED to REFUSED with its reason", async () => {
    const { fetchImpl } = fakeFetch(async () =>
        jsonResponse(200, {
            payRef: "PAY-20261215-000003",
            meterId: "123456789",
            amountPiasters: 10000,
            state: "REJECTED",
            reason: "AMOUNT_MISMATCH"
        })
    );
    const adapter = makeAdapter(fetchImpl);

    const result = await adapter.queryStatus({
        paymentReference: "PAY-20261215-000003",
        billerReference: undefined
    });

    assert.deepEqual(result, { outcome: "REFUSED", reason: "AMOUNT_MISMATCH" });
});

test("queryStatus returns REFUSED when the biller has no record of the payment (404)", async () => {
    const { fetchImpl } = fakeFetch(async () =>
        jsonResponse(404, { error: { code: "PAYMENT_NOT_FOUND", message: "No payment recorded" } })
    );
    const adapter = makeAdapter(fetchImpl);

    const result = await adapter.queryStatus({ paymentReference: "PAY-20261215-999999" });

    assert.deepEqual(result, { outcome: "REFUSED", reason: "PAYMENT_NOT_FOUND" });
});

test("queryStatus throws BillerTimeoutError on a 202 PROCESSING response", async () => {
    const { fetchImpl } = fakeFetch(async () => jsonResponse(202, { status: "PROCESSING" }));
    const adapter = makeAdapter(fetchImpl);

    await assert.rejects(
        adapter.queryStatus({ paymentReference: "PAY-20261215-000001" }),
        BillerTimeoutError
    );
});

test("inquire throws BillerProtocolError when ElectroCo returns a negative amount", async () => {
    const { fetchImpl } = fakeFetch(async () =>
        jsonResponse(200, { meterId: "123456789", amountPiasters: -500 })
    );
    const adapter = makeAdapter(fetchImpl);

    await assert.rejects(adapter.inquire({ meter_number: "123456789" }), BillerProtocolError);
});

test("pay rejects a negative amount before making an HTTP request", async () => {
    const { fetchImpl, calls } = fakeFetch(async () =>
        jsonResponse(200, {
            payRef: "PAY-20261215-000008",
            meterId: "123456789",
            amountPiasters: 35000,
            state: "SETTLED",
            txRef: "EC-000008"
        })
    );
    const adapter = makeAdapter(fetchImpl);

    await assert.rejects(
        adapter.pay({
            paymentReference: "PAY-20261215-000008",
            amountEGP: "-5.00",
            input: { meter_number: "123456789" }
        }),
        RangeError
    );
    assert.equal(calls.length, 0);
});

test("pay does not reject a zero amount at the adapter level", async () => {
    const { fetchImpl, calls } = fakeFetch(async () =>
        jsonResponse(200, {
            payRef: "PAY-20261215-000009",
            meterId: "123456789",
            amountPiasters: 0,
            state: "SETTLED",
            txRef: "EC-000009"
        })
    );
    const adapter = makeAdapter(fetchImpl);

    const result = await adapter.pay({
        paymentReference: "PAY-20261215-000009",
        amountEGP: "0.00",
        input: { meter_number: "123456789" }
    });

    assert.deepEqual(result, { outcome: "SUCCEEDED", billerReference: "EC-000009" });
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(calls[0].options.body).amountPiasters, 0);
});

test("queryStatus throws BillerProtocolError for an unknown status value", async () => {
    const { fetchImpl } = fakeFetch(async () =>
        jsonResponse(200, { state: "MAYBE", amountPiasters: 35000 })
    );
    const adapter = makeAdapter(fetchImpl);

    await assert.rejects(
        adapter.queryStatus({ paymentReference: "PAY-20261215-000001" }),
        BillerProtocolError
    );
});

test("queryStatus throws BillerProtocolError when a SETTLED response has no txRef", async () => {
    const { fetchImpl } = fakeFetch(async () =>
        jsonResponse(200, { state: "SETTLED", amountPiasters: 35000 })
    );
    const adapter = makeAdapter(fetchImpl);

    await assert.rejects(
        adapter.queryStatus({ paymentReference: "PAY-20261215-000001" }),
        BillerProtocolError
    );
});

test("adapter uses the global fetch when fetchImpl is not injected", async () => {
    const originalFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, options) => {
        calls.push({ url, options });
        return jsonResponse(200, { meterId: "123456789", amountPiasters: 35000 });
    };
    try {
        const adapter = createElectroCoAdapter({ baseUrl: BASE_URL, apiKey: "test-key", signingSecret: "test-secret", timeoutMs: 10000 });
        const result = await adapter.inquire({ meter_number: "123456789" });
        assert.equal(formatEGP(result.billAmountEGP), "350.00");
        assert.equal(calls.length, 1);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("createElectroCoAdapter validates its configuration", () => {
    assert.throws(() => createElectroCoAdapter({}), TypeError);
    assert.throws(() => createElectroCoAdapter({ baseUrl: "  " }), TypeError);
    assert.throws(() => createElectroCoAdapter({ baseUrl: BASE_URL, timeoutMs: 0 }), TypeError);
    assert.throws(() => createElectroCoAdapter({ baseUrl: BASE_URL, timeoutMs: -5 }), TypeError);
    assert.throws(
        () => createElectroCoAdapter({ baseUrl: BASE_URL, fetchImpl: "nope" }),
        TypeError
    );
});
