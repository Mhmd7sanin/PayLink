const test = require("node:test");
const assert = require("node:assert/strict");

const { createElectroCoMock } = require("../../mocks/electroco/server");
const { signRequest } = require("../../src/modules/integrations/electroco/signing");
const { createElectroCoAdapter } = require("../../src/modules/integrations/electroco/electroco.adapter");
const { BillerProtocolError } = require("../../src/modules/integrations/electroco/errors");

const SECRET = "electroco-dev-secret";
const API_KEY = "paylink-dev";

// Starts a v2 mock on an ephemeral port for the duration of fn.
async function withMock(options, fn) {
    const server = createElectroCoMock({ apiKey: API_KEY, signingSecret: SECRET, ...options });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
        await fn(baseUrl);
    } finally {
        server.closeAllConnections();
        await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
}

// Sends one request with explicit auth headers (for tamper cases).
async function rawRequest(baseUrl, { method, path, body = "", apiKey = API_KEY, timestamp, signature }) {
    const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
            "Content-Type": "application/json",
            "X-Api-Key": apiKey,
            "X-Timestamp": String(timestamp),
            "X-Signature": signature
        },
        body: method === "POST" ? body : undefined
    });
    return { status: response.status, body: await response.json() };
}

// Signs a request exactly like the adapter does.
function signed(method, path, body, timestamp) {
    return signRequest({ secret: SECRET, method, path, timestamp: String(timestamp), body });
}

test("v2: valid signature is accepted (inquiry + pay + status)", async () => {
    await withMock(undefined, async (baseUrl) => {
        const adapter = createElectroCoAdapter({ baseUrl, apiKey: API_KEY, signingSecret: SECRET });
        const inquiry = await adapter.inquire({ meter_number: "123456789" });
        assert.equal(inquiry.billAmountEGP.toString(), "350");

        const paid = await adapter.pay({
            paymentReference: "PAY-V2-OK-1",
            amountEGP: "350.00",
            input: { meter_number: "123456789" }
        });
        assert.equal(paid.outcome, "SUCCEEDED");
        assert.ok(paid.billerReference);

        const status = await adapter.queryStatus({ paymentReference: "PAY-V2-OK-1" });
        assert.equal(status.outcome, "SUCCEEDED");
    });
});

test("v2: tampered body is rejected with BAD_SIGNATURE", async () => {
    await withMock(undefined, async (baseUrl) => {
        const path = "/v2/payments";
        const timestamp = Math.floor(Date.now() / 1000);
        const originalBody = JSON.stringify({ payRef: "PAY-V2-TAMPER", meterId: "123456789", amountPiasters: 35000 });
        const signature = signed("POST", path, originalBody, timestamp);
        const tamperedBody = JSON.stringify({ payRef: "PAY-V2-TAMPER", meterId: "123456789", amountPiasters: 1 });

        const { status, body } = await rawRequest(baseUrl, {
            method: "POST", path, body: tamperedBody, timestamp, signature
        });
        assert.equal(status, 401);
        assert.equal(body.error.code, "BAD_SIGNATURE");
    });
});

test("v2: stale timestamp is rejected with STALE_REQUEST", async () => {
    await withMock(undefined, async (baseUrl) => {
        const path = "/v2/bills/123456789";
        const timestamp = Math.floor(Date.now() / 1000) - 3600;
        const { status, body } = await rawRequest(baseUrl, {
            method: "GET", path, timestamp, signature: signed("GET", path, "", timestamp)
        });
        assert.equal(status, 401);
        assert.equal(body.error.code, "STALE_REQUEST");
    });
});

test("v2: wrong API key is rejected with UNAUTHORIZED", async () => {
    await withMock(undefined, async (baseUrl) => {
        const path = "/v2/bills/123456789";
        const timestamp = Math.floor(Date.now() / 1000);
        const { status, body } = await rawRequest(baseUrl, {
            method: "GET", path, timestamp, apiKey: "wrong-key",
            signature: signed("GET", path, "", timestamp)
        });
        assert.equal(status, 401);
        assert.equal(body.error.code, "UNAUTHORIZED");
    });
});

test("v2: adapter surfaces 401 as BillerProtocolError (never a false outcome)", async () => {
    await withMock(undefined, async (baseUrl) => {
        const adapter = createElectroCoAdapter({
            baseUrl, apiKey: API_KEY, signingSecret: "wrong-secret"
        });
        await assert.rejects(
            adapter.inquire({ meter_number: "123456789" }),
            (error) => error instanceof BillerProtocolError && error.externalCode === "BAD_SIGNATURE"
        );
    });
});

test("v2: piasters conversion is exact at boundaries", async () => {
    await withMock(undefined, async (baseUrl) => {
        const adapter = createElectroCoAdapter({ baseUrl, apiKey: API_KEY, signingSecret: SECRET });
        const result = await adapter.pay({
            paymentReference: "PAY-V2-EDGE-1",
            amountEGP: "125.50",
            input: { meter_number: "987654321" }
        });
        assert.equal(result.outcome, "SUCCEEDED");
    });
});
