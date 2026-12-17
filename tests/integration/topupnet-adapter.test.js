const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
    createTopUpNetAdapter,
    TopUpNetAdapterError
} = require("../../src/modules/integrations/topupnet");
const { createTopUpNetMockApp } = require("../../mocks/topupnet/server");

const PAYMENT_REFERENCE = "PAY-20261215-000001";
const PHONE = "01012345678";

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition, description) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
        if (condition()) {
            return;
        }
        await sleep(5);
    }
    assert.fail(`timed out waiting for: ${description}`);
}

function createCallbackCollector() {
    const calls = [];
    const fetchImpl = async (url, options) => {
        calls.push({ url, options, body: JSON.parse(options.body) });
        return { status: 200 };
    };
    return { calls, fetchImpl };
}

async function startMock({ mode = "accepted-success", callbackDelayMs = 80 } = {}) {
    const collector = createCallbackCollector();
    const app = createTopUpNetMockApp({
        mode,
        callbackUrl: "http://paylink.test/callbacks/top-up-net",
        secret: "mock-shared-secret",
        callbackDelayMs,
        fetchImpl: collector.fetchImpl
    });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    return { server, baseUrl, callbackCalls: collector.calls };
}

async function stopMock(server) {
    if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(resolve));
}

function payArgs(overrides = {}) {
    return {
        paymentReference: PAYMENT_REFERENCE,
        amountEGP: "350.00",
        input: { phone_number: PHONE },
        ...overrides
    };
}

function createCapturingFetch(handler) {
    const calls = [];
    const fetchImpl = async (url, options) => {
        calls.push({
            url,
            options,
            body: options && options.body ? JSON.parse(options.body) : undefined
        });
        return handler(url, options);
    };
    return { calls, fetchImpl };
}

function fakeResponse(status, body) {
    return { status, json: async () => body };
}

async function assertAdapterError(promise, expectedCode) {
    await assert.rejects(promise, (error) => {
        assert.equal(error instanceof TopUpNetAdapterError, true, `expected TopUpNetAdapterError, got: ${error}`);
        assert.equal(error.code, expectedCode);
        return true;
    });
}

test("pay() maps an ACCEPTED response to PENDING, never to success", async () => {
    const { server, baseUrl } = await startMock({ mode: "accepted-success" });
    try {
        const adapter = createTopUpNetAdapter({ baseUrl, timeoutMs: 2000 });

        const result = await adapter.pay(payArgs());

        assert.deepEqual(result, { outcome: "PENDING", billerReference: "TN-000001" });
    } finally {
        await stopMock(server);
    }
});

test("pay() maps an immediate REFUSED response to REFUSED with its reason", async () => {
    const { server, baseUrl, callbackCalls } = await startMock({ mode: "refused-immediately" });
    try {
        const adapter = createTopUpNetAdapter({ baseUrl, timeoutMs: 2000 });

        const result = await adapter.pay(payArgs());

        assert.deepEqual(result, { outcome: "REFUSED", reason: "TopUpNet refused the top-up" });
        assert.equal(callbackCalls.length, 0);
    } finally {
        await stopMock(server);
    }
});

test("queryStatus() reports PENDING while the final callback has not arrived", async () => {
    const { server, baseUrl } = await startMock({ mode: "missing-callback" });
    try {
        const adapter = createTopUpNetAdapter({ baseUrl, timeoutMs: 2000 });

        const paid = await adapter.pay(payArgs());
        const status = await adapter.queryStatus({
            paymentReference: PAYMENT_REFERENCE,
            billerReference: paid.billerReference
        });

        assert.deepEqual(status, { outcome: "PENDING", billerReference: "TN-000001" });
    } finally {
        await stopMock(server);
    }
});

test("queryStatus() reports SUCCEEDED after the success callback", async () => {
    const { server, baseUrl, callbackCalls } = await startMock({ mode: "accepted-success", callbackDelayMs: 30 });
    try {
        const adapter = createTopUpNetAdapter({ baseUrl, timeoutMs: 2000 });

        const paid = await adapter.pay(payArgs());
        await waitFor(() => callbackCalls.length === 1, "success callback at the mock");

        const status = await adapter.queryStatus({
            paymentReference: PAYMENT_REFERENCE,
            billerReference: paid.billerReference
        });

        assert.deepEqual(status, { outcome: "SUCCEEDED", billerReference: "TN-000001" });
    } finally {
        await stopMock(server);
    }
});

test("queryStatus() reports REFUSED after the failure callback", async () => {
    const { server, baseUrl, callbackCalls } = await startMock({ mode: "accepted-failed", callbackDelayMs: 30 });
    try {
        const adapter = createTopUpNetAdapter({ baseUrl, timeoutMs: 2000 });

        const paid = await adapter.pay(payArgs());
        await waitFor(() => callbackCalls.length === 1, "failure callback at the mock");

        const status = await adapter.queryStatus({
            paymentReference: PAYMENT_REFERENCE,
            billerReference: paid.billerReference
        });

        assert.deepEqual(status, { outcome: "REFUSED", billerReference: "TN-000001" });
    } finally {
        await stopMock(server);
    }
});

test("queryStatus() throws typed BILLER_NOT_FOUND for an unknown reference (never REFUSED)", async () => {
    const { server, baseUrl } = await startMock();
    try {
        const adapter = createTopUpNetAdapter({ baseUrl, timeoutMs: 2000 });

        await assertAdapterError(
            adapter.queryStatus({ paymentReference: "PAY-DOES-NOT-EXIST", billerReference: "TN-999999" }),
            "BILLER_NOT_FOUND"
        );
    } finally {
        await stopMock(server);
    }
});

test("pay() reuses the exact caller paymentReference on every call and creates no new reference", async () => {
    const { calls, fetchImpl } = createCapturingFetch(async () =>
        fakeResponse(202, {
            paymentReference: PAYMENT_REFERENCE,
            billerReference: "TN-000001",
            status: "ACCEPTED"
        })
    );
    const adapter = createTopUpNetAdapter({ baseUrl: "http://topupnet.test", fetchImpl, timeoutMs: 2000 });

    await adapter.pay(payArgs());
    await adapter.pay(payArgs());

    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, "http://topupnet.test/topups");
    assert.equal(calls[0].options.method, "POST");
    assert.deepEqual(calls[1].body, calls[0].body);
    assert.equal(calls[0].body.paymentReference, PAYMENT_REFERENCE);
    assert.equal(calls[1].body.paymentReference, PAYMENT_REFERENCE);
});

test("pay() sends the amount as an exact formatted EGP string and adds no fee", async () => {
    const { calls, fetchImpl } = createCapturingFetch(async () =>
        fakeResponse(202, {
            paymentReference: PAYMENT_REFERENCE,
            billerReference: "TN-000001",
            status: "ACCEPTED"
        })
    );
    const adapter = createTopUpNetAdapter({ baseUrl: "http://topupnet.test", fetchImpl, timeoutMs: 2000 });

    const result = await adapter.pay(payArgs({ amountEGP: "100" }));

    assert.equal(calls.length, 1);
    assert.equal(typeof calls[0].body.amountEGP, "string");
    assert.equal(calls[0].body.amountEGP, "100.00");
    // Only the bill (top-up) amount is sent: no fee/total fields, amount unchanged.
    assert.deepEqual(Object.keys(calls[0].body).sort(), ["amountEGP", "paymentReference", "phone_number"]);
    assert.equal("serviceFeeEGP" in result, false);
    assert.equal("totalAmountEGP" in result, false);
});

test("pay() validates paymentReference before any HTTP request", async () => {
    const { calls, fetchImpl } = createCapturingFetch(async () => fakeResponse(202, {}));
    const adapter = createTopUpNetAdapter({ baseUrl: "http://topupnet.test", fetchImpl });

    await assert.rejects(adapter.pay(payArgs({ paymentReference: "" })), /paymentReference is required/);
    await assert.rejects(adapter.pay(payArgs({ paymentReference: undefined })), /paymentReference is required/);
    assert.equal(calls.length, 0);
});

test("network failure is a typed BILLER_NETWORK_ERROR without leaking internals", async () => {
    const adapter = createTopUpNetAdapter({
        baseUrl: "http://topupnet.test",
        timeoutMs: 2000,
        fetchImpl: async () => {
            throw new TypeError("fetch failed");
        }
    });

    await assert.rejects(adapter.pay(payArgs()), (error) => {
        assert.equal(error instanceof TopUpNetAdapterError, true);
        assert.equal(error.code, "BILLER_NETWORK_ERROR");
        assert.doesNotMatch(error.message, /fetch failed/);
        return true;
    });
});

test("HTTP 500 is a typed BILLER_HTTP_ERROR carrying the status code", async () => {
    const adapter = createTopUpNetAdapter({
        baseUrl: "http://topupnet.test",
        timeoutMs: 2000,
        fetchImpl: async () => fakeResponse(500, { error: { code: "INTERNAL_ERROR", message: "boom" } })
    });

    await assert.rejects(adapter.pay(payArgs()), (error) => {
        assert.equal(error instanceof TopUpNetAdapterError, true);
        assert.equal(error.code, "BILLER_HTTP_ERROR");
        assert.equal(error.statusCode, 500);
        assert.doesNotMatch(error.message, /boom/);
        return true;
    });
});

test("a request exceeding timeoutMs aborts as BILLER_TIMEOUT", async () => {
    const fetchImpl = (url, options) =>
        new Promise((resolve, reject) => {
            options.signal.addEventListener("abort", () => {
                const error = new Error("The operation was aborted");
                error.name = "AbortError";
                reject(error);
            });
        });
    const adapter = createTopUpNetAdapter({ baseUrl: "http://topupnet.test", fetchImpl, timeoutMs: 25 });

    const startedAt = Date.now();
    await assertAdapterError(adapter.pay(payArgs()), "BILLER_TIMEOUT");
    assert.equal(Date.now() - startedAt < 1000, true);
});

test("malformed JSON and malformed response shapes are BILLER_MALFORMED_RESPONSE", async () => {
    const malformedJsonAdapter = createTopUpNetAdapter({
        baseUrl: "http://topupnet.test",
        timeoutMs: 2000,
        fetchImpl: async () => ({
            status: 202,
            json: async () => {
                throw new SyntaxError("Unexpected token < in JSON");
            }
        })
    });
    await assertAdapterError(malformedJsonAdapter.pay(payArgs()), "BILLER_MALFORMED_RESPONSE");

    const malformedShapeAdapter = createTopUpNetAdapter({
        baseUrl: "http://topupnet.test",
        timeoutMs: 2000,
        fetchImpl: async () => fakeResponse(202, { status: "SOMETHING-ELSE" })
    });
    await assertAdapterError(malformedShapeAdapter.pay(payArgs()), "BILLER_MALFORMED_RESPONSE");

    const malformedStatusAdapter = createTopUpNetAdapter({
        baseUrl: "http://topupnet.test",
        timeoutMs: 2000,
        fetchImpl: async () => fakeResponse(200, { status: "CONFUSED" })
    });
    await assertAdapterError(
        malformedStatusAdapter.queryStatus({ paymentReference: PAYMENT_REFERENCE }),
        "BILLER_MALFORMED_RESPONSE"
    );
});
