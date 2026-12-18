const { test } = require("node:test");
const assert = require("node:assert/strict");

const { createElectroCoMock } = require("../../mocks/electroco/server");
const {
    createElectroCoAdapter
} = require("../../src/modules/integrations/electroco/electroco.adapter");
const {
    BillerTimeoutError,
    BillerProtocolError
} = require("../../src/modules/integrations/electroco/errors");
const { formatEGP } = require("../../src/domain/money");
const { signRequest } = require("../../src/modules/integrations/electroco/signing");

// v2 signing constants shared by the mock under test and this suite.
const API_KEY = "paylink-dev";
const SIGNING_SECRET = "electroco-dev-secret";

// Builds signed headers for one raw v2 request.
function signedHeaders(method, path, body = "") {
    const timestamp = String(Math.floor(Date.now() / 1000));
    return {
        "X-Api-Key": API_KEY,
        "X-Timestamp": timestamp,
        "X-Signature": signRequest({ secret: SIGNING_SECRET, method, path, timestamp, body })
    };
}

// Starts a mock on an ephemeral port for the duration of fn, then closes it.
async function withMock(options, fn) {
    const server = createElectroCoMock(options);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
        await fn(baseUrl);
    } finally {
        server.closeAllConnections();
        await new Promise((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
        });
    }
}

// Sends a signed JSON POST and returns { status, body }.
async function postJson(baseUrl, path, payload) {
    const body = JSON.stringify(payload);
    const response = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signedHeaders("POST", path, body) },
        body
    });
    return { status: response.status, body: await response.json() };
}

// Sends a signed GET and returns { status, body }. /health stays unsigned.
async function getJson(baseUrl, path) {
    const headers = path === "/health" ? {} : signedHeaders("GET", path);
    const response = await fetch(`${baseUrl}${path}`, { headers });
    return { status: response.status, body: await response.json() };
}

const KNOWN_METER = "123456789";
const KNOWN_AMOUNT = "350.00";
const KNOWN_PIASTERS = 35000;

// Creates a real adapter pointed at a started mock.
function adapterFor(baseUrl, timeoutMs = 10000) {
    return createElectroCoAdapter({ baseUrl, apiKey: API_KEY, signingSecret: SIGNING_SECRET, timeoutMs });
}

// Polls queryStatus until it stops reporting PROCESSING (surfaced by the
// adapter as BillerTimeoutError) or the bounded deadline passes.
async function pollQueryStatus(adapter, paymentReference) {
    const deadline = Date.now() + 5000;
    for (;;) {
        try {
            return await adapter.queryStatus({ paymentReference });
        } catch (error) {
            if (!(error instanceof BillerTimeoutError) || Date.now() >= deadline) {
                throw error;
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
    }
}

test("GET /health returns a successful health response", async () => {
    await withMock(undefined, async (baseUrl) => {
        const { status, body } = await getJson(baseUrl, "/health");
        assert.equal(status, 200);
        assert.equal(body.status, "ok");
    });
});

test("GET /v2/bills/:meterId returns the fixture amount for a known meter", async () => {
    await withMock(undefined, async (baseUrl) => {
        const { status, body } = await getJson(baseUrl, `/v2/bills/${KNOWN_METER}`);
        assert.equal(status, 200);
        assert.equal(body.meterId, KNOWN_METER);
        assert.equal(body.amountPiasters, KNOWN_PIASTERS);
    });
});

test("GET /v2/bills/:meterId returns 404 METER_NOT_FOUND for an unknown meter", async () => {
    await withMock(undefined, async (baseUrl) => {
        const { status, body } = await getJson(baseUrl, "/v2/bills/000000000");
        assert.equal(status, 404);
        assert.equal(body.error.code, "METER_NOT_FOUND");
    });
});

test("POST /v2/payments returns SETTLED with a txRef for the correct amount", async () => {
    await withMock(undefined, async (baseUrl) => {
        const { status, body } = await postJson(baseUrl, "/v2/payments", {
            payRef: "PAY-TEST-001",
            meterId: KNOWN_METER,
            amountPiasters: KNOWN_PIASTERS
        });
        assert.equal(status, 200);
        assert.equal(body.state, "SETTLED");
        assert.equal(body.payRef, "PAY-TEST-001");
        assert.equal(typeof body.txRef, "string");
        assert.ok(body.txRef.length > 0);
    });
});

test("POST /payments returns REFUSED with AMOUNT_MISMATCH when the amount differs", async () => {
    await withMock(undefined, async (baseUrl) => {
        const { status, body } = await postJson(baseUrl, "/v2/payments", {
            payRef: "PAY-TEST-002",
            meterId: KNOWN_METER,
            amountPiasters: 10000
        });
        assert.equal(status, 200);
        assert.equal(body.state, "REJECTED");
        assert.equal(body.reason, "AMOUNT_MISMATCH");
    });
});

test("GET /v2/payments/:payRef returns the stored payment result", async () => {
    await withMock(undefined, async (baseUrl) => {
        const created = await postJson(baseUrl, "/v2/payments", {
            payRef: "PAY-TEST-003",
            meterId: KNOWN_METER,
            amountPiasters: KNOWN_PIASTERS
        });
        assert.equal(created.status, 200);

        const { status, body } = await getJson(baseUrl, "/v2/payments/PAY-TEST-003");
        assert.equal(status, 200);
        assert.deepEqual(body, created.body);

        const missing = await getJson(baseUrl, "/v2/payments/PAY-TEST-UNKNOWN");
        assert.equal(missing.status, 404);
    });
});

test("repeated identical POST /payments returns the original result without reprocessing", async () => {
    await withMock(undefined, async (baseUrl) => {
        const payload = {
            payRef: "PAY-TEST-004",
            meterId: KNOWN_METER,
            amountPiasters: KNOWN_PIASTERS
        };
        const first = await postJson(baseUrl, "/v2/payments", payload);
        const second = await postJson(baseUrl, "/v2/payments", payload);
        assert.equal(first.status, 200);
        assert.equal(second.status, 200);
        assert.deepEqual(second.body, first.body);
    });
});

test("reusing a paymentReference with different data returns 409 Conflict", async () => {
    await withMock(undefined, async (baseUrl) => {
        const first = await postJson(baseUrl, "/v2/payments", {
            payRef: "PAY-TEST-005",
            meterId: KNOWN_METER,
            amountPiasters: KNOWN_PIASTERS
        });
        assert.equal(first.status, 200);

        const conflict = await postJson(baseUrl, "/v2/payments", {
            payRef: "PAY-TEST-005",
            meterId: KNOWN_METER,
            amountPiasters: 10000
        });
        assert.equal(conflict.status, 409);
        assert.equal(conflict.body.error.code, "PAYMENT_REFERENCE_CONFLICT");
    });
});

test("POST /payments with an unknown meter returns REFUSED METER_NOT_FOUND and follows dedupe rules", async () => {
    await withMock(undefined, async (baseUrl) => {
        const payload = {
            payRef: "PAY-TEST-006",
            meterId: "000000000",
            amountPiasters: 10000
        };
        const first = await postJson(baseUrl, "/v2/payments", payload);
        assert.equal(first.status, 200);
        assert.equal(first.body.state, "REJECTED");
        assert.equal(first.body.reason, "METER_NOT_FOUND");
        assert.equal(first.body.txRef, undefined);

        const replay = await postJson(baseUrl, "/v2/payments", payload);
        assert.equal(replay.status, 200);
        assert.deepEqual(replay.body, first.body);

        const conflict = await postJson(baseUrl, "/v2/payments", {
            ...payload,
            amountPiasters: 20000
        });
        assert.equal(conflict.status, 409);
        assert.equal(conflict.body.error.code, "PAYMENT_REFERENCE_CONFLICT");
    });
});

test("malformed percent-encoded path returns 400 VALIDATION_ERROR instead of 500", async () => {
    await withMock(undefined, async (baseUrl) => {
        const { status, body } = await getJson(baseUrl, "/v2/bills/%E0%A4%A");
        assert.equal(status, 400);
        assert.equal(body.error.code, "VALIDATION_ERROR");
    });
});

test("custom fixtures override the default meter amounts", async () => {
    await withMock({ fixtures: { "555000111": 7525 } }, async (baseUrl) => {
        const { status, body } = await getJson(baseUrl, "/v2/bills/555000111");
        assert.equal(status, 200);
        assert.equal(body.amountPiasters, 7525);

        const missing = await getJson(baseUrl, `/v2/bills/${KNOWN_METER}`);
        assert.equal(missing.status, 404);
    });
});

test("adapter inquiry against the normal mock returns the bill amount", async () => {
    await withMock(undefined, async (baseUrl) => {
        const adapter = adapterFor(baseUrl);
        const result = await adapter.inquire({ meter_number: KNOWN_METER });
        assert.equal(formatEGP(result.billAmountEGP), KNOWN_AMOUNT);
    });
});

test("adapter payment against the normal mock succeeds with a biller reference", async () => {
    await withMock(undefined, async (baseUrl) => {
        const adapter = adapterFor(baseUrl);
        const result = await adapter.pay({
            paymentReference: "PAY-IT-001",
            amountEGP: KNOWN_AMOUNT,
            input: { meter_number: KNOWN_METER }
        });
        assert.deepEqual(result, { outcome: "SUCCEEDED", billerReference: "EC-000001" });
    });
});

test("adapter maps the refuse mock mode to REFUSED with its reason", async () => {
    await withMock({ mode: "refuse" }, async (baseUrl) => {
        const adapter = adapterFor(baseUrl);
        const result = await adapter.pay({
            paymentReference: "PAY-IT-002",
            amountEGP: KNOWN_AMOUNT,
            input: { meter_number: KNOWN_METER }
        });
        assert.deepEqual(result, { outcome: "REFUSED", reason: "BILLER_REFUSED" });
    });
});

test("adapter maps an amount mismatch against the normal mock to REFUSED", async () => {
    await withMock(undefined, async (baseUrl) => {
        const adapter = adapterFor(baseUrl);
        const result = await adapter.pay({
            paymentReference: "PAY-IT-003",
            amountEGP: "100.00",
            input: { meter_number: KNOWN_METER }
        });
        assert.deepEqual(result, { outcome: "REFUSED", reason: "AMOUNT_MISMATCH" });
    });
});

test("duplicate payment reference through the adapter executes once", async () => {
    await withMock(undefined, async (baseUrl) => {
        const adapter = adapterFor(baseUrl);
        const payload = {
            paymentReference: "PAY-IT-004",
            amountEGP: KNOWN_AMOUNT,
            input: { meter_number: KNOWN_METER }
        };
        const first = await adapter.pay(payload);
        const second = await adapter.pay(payload);
        assert.equal(first.outcome, "SUCCEEDED");
        assert.deepEqual(second, first);
    });
});

test("delay mode: adapter timeout, PROCESSING status, then SUCCEEDED after the delay", async () => {
    await withMock({ mode: "delay", delayMs: 600 }, async (baseUrl) => {
        const impatient = adapterFor(baseUrl, 100);

        await assert.rejects(
            impatient.pay({
                paymentReference: "PAY-IT-005",
                amountEGP: KNOWN_AMOUNT,
                input: { meter_number: KNOWN_METER }
            }),
            (error) => {
                assert.ok(error instanceof BillerTimeoutError);
                assert.equal(error.code, "BILLER_TIMEOUT");
                return true;
            }
        );

        // Still processing: the status query maps 202 PROCESSING to a timeout.
        await assert.rejects(
            impatient.queryStatus({ paymentReference: "PAY-IT-005" }),
            BillerTimeoutError
        );

        // After the mock finishes processing, the recorded payment resolves.
        const patient = adapterFor(baseUrl, 10000);
        const settled = await pollQueryStatus(patient, "PAY-IT-005");
        assert.equal(settled.outcome, "SUCCEEDED");
        assert.equal(settled.billerReference, "EC-000001");
    });
});

test("delay mode: a duplicate submission while processing never executes twice", async () => {
    await withMock({ mode: "delay", delayMs: 500 }, async (baseUrl) => {
        const impatient = adapterFor(baseUrl, 100);
        await assert.rejects(
            impatient.pay({
                paymentReference: "PAY-IT-006",
                amountEGP: KNOWN_AMOUNT,
                input: { meter_number: KNOWN_METER }
            }),
            BillerTimeoutError
        );

        // Identical resubmission while processing: 202 -> timeout-class
        // outcome from the adapter, and no second execution is started.
        const patient = adapterFor(baseUrl, 10000);
        await assert.rejects(
            patient.pay({
                paymentReference: "PAY-IT-006",
                amountEGP: KNOWN_AMOUNT,
                input: { meter_number: KNOWN_METER }
            }),
            BillerTimeoutError
        );

        const settled = await pollQueryStatus(patient, "PAY-IT-006");
        assert.deepEqual(settled, { outcome: "SUCCEEDED", billerReference: "EC-000001" });
    });
});

test("adapter maps the http500 mock mode to BillerTimeoutError", async () => {
    await withMock({ mode: "http500" }, async (baseUrl) => {
        const adapter = adapterFor(baseUrl);
        await assert.rejects(
            adapter.pay({
                paymentReference: "PAY-IT-007",
                amountEGP: KNOWN_AMOUNT,
                input: { meter_number: KNOWN_METER }
            }),
            BillerTimeoutError
        );
    });
});

test("adapter maps the malformed mock mode to BillerProtocolError", async () => {
    await withMock({ mode: "malformed" }, async (baseUrl) => {
        const adapter = adapterFor(baseUrl);
        await assert.rejects(
            adapter.pay({
                paymentReference: "PAY-IT-008",
                amountEGP: KNOWN_AMOUNT,
                input: { meter_number: KNOWN_METER }
            }),
            BillerProtocolError
        );
    });
});

test("every N settled payments the mock sends its settlement file with the real references", async () => {
    const published = [];
    const settlement = {
        billerId: "10000000-0000-4000-8000-000000000001",
        everyN: 2,
        delayMs: 0,
        publish: async (payload) => {
            published.push(payload);
            return true;
        },
        schedule: (fn) => fn()
    };

    await withMock({ settlement }, async (baseUrl) => {
        const adapter = adapterFor(baseUrl);
        const first = await adapter.pay({ paymentReference: "PAY-SET-001", amountEGP: KNOWN_AMOUNT, input: { meter_number: KNOWN_METER } });
        assert.equal(published.length, 0, "nothing before N payments");

        const second = await adapter.pay({ paymentReference: "PAY-SET-002", amountEGP: KNOWN_AMOUNT, input: { meter_number: KNOWN_METER } });
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(published.length, 1);

        const file = published[0];
        assert.equal(file.billerId, settlement.billerId);
        assert.match(file.settlementDate, /^\d{4}-\d{2}-\d{2}$/);
        assert.match(file.fileName, /^electroco-settlement-/);
        assert.deepEqual(file.entries.map((e) => e.paymentReference).sort(), ["PAY-SET-001", "PAY-SET-002"]);
        assert.deepEqual(file.entries.map((e) => e.billerReference).sort(), [first.billerReference, second.billerReference]);
        assert.equal(file.entries.every((e) => e.paymentResult === "PAID"), true);
    });
});

test("mixed settlement mode adds one impossible entry every second file", async () => {
    const published = [];
    const settlement = {
        billerId: "10000000-0000-4000-8000-000000000001",
        everyN: 1,
        mode: "mixed",
        delayMs: 0,
        publish: async (payload) => {
            published.push(payload);
            return true;
        },
        schedule: (fn) => fn()
    };

    await withMock({ settlement }, async (baseUrl) => {
        const adapter = adapterFor(baseUrl);
        await adapter.pay({ paymentReference: "PAY-MIX-001", amountEGP: KNOWN_AMOUNT, input: { meter_number: KNOWN_METER } });
        await adapter.pay({ paymentReference: "PAY-MIX-002", amountEGP: KNOWN_AMOUNT, input: { meter_number: KNOWN_METER } });
        await new Promise((resolve) => setTimeout(resolve, 0));

        assert.equal(published.length, 2);
        assert.equal(published[0].entries.length, 1, "first file is clean");
        assert.equal(published[1].entries.length, 2, "second file carries the bad entry");
        assert.match(published[1].entries[1].paymentReference, /^PAY-MOCK-UNKNOWN-/);
    });
});
