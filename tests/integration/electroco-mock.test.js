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

// Sends a JSON POST and returns { status, body }.
async function postJson(baseUrl, path, payload) {
    const response = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
    });
    return { status: response.status, body: await response.json() };
}

// Sends a GET and returns { status, body }.
async function getJson(baseUrl, path) {
    const response = await fetch(`${baseUrl}${path}`);
    return { status: response.status, body: await response.json() };
}

const KNOWN_METER = "123456789";
const KNOWN_AMOUNT = "350.00";

// Creates a real adapter pointed at a started mock.
function adapterFor(baseUrl, timeoutMs = 10000) {
    return createElectroCoAdapter({ baseUrl, timeoutMs });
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

test("GET /bills/:meterNumber returns the fixture amount for a known meter", async () => {
    await withMock(undefined, async (baseUrl) => {
        const { status, body } = await getJson(baseUrl, `/bills/${KNOWN_METER}`);
        assert.equal(status, 200);
        assert.equal(body.meterNumber, KNOWN_METER);
        assert.equal(body.amountEGP, KNOWN_AMOUNT);
    });
});

test("GET /bills/:meterNumber returns 404 METER_NOT_FOUND for an unknown meter", async () => {
    await withMock(undefined, async (baseUrl) => {
        const { status, body } = await getJson(baseUrl, "/bills/000000000");
        assert.equal(status, 404);
        assert.equal(body.error.code, "METER_NOT_FOUND");
    });
});

test("POST /payments returns PAID with a billerReference for the correct amount", async () => {
    await withMock(undefined, async (baseUrl) => {
        const { status, body } = await postJson(baseUrl, "/payments", {
            paymentReference: "PAY-TEST-001",
            meterNumber: KNOWN_METER,
            amountEGP: KNOWN_AMOUNT
        });
        assert.equal(status, 200);
        assert.equal(body.status, "PAID");
        assert.equal(body.paymentReference, "PAY-TEST-001");
        assert.equal(typeof body.billerReference, "string");
        assert.ok(body.billerReference.length > 0);
    });
});

test("POST /payments returns REFUSED with AMOUNT_MISMATCH when the amount differs", async () => {
    await withMock(undefined, async (baseUrl) => {
        const { status, body } = await postJson(baseUrl, "/payments", {
            paymentReference: "PAY-TEST-002",
            meterNumber: KNOWN_METER,
            amountEGP: "100.00"
        });
        assert.equal(status, 200);
        assert.equal(body.status, "REFUSED");
        assert.equal(body.reason, "AMOUNT_MISMATCH");
    });
});

test("GET /payments/:paymentReference returns the stored payment result", async () => {
    await withMock(undefined, async (baseUrl) => {
        const created = await postJson(baseUrl, "/payments", {
            paymentReference: "PAY-TEST-003",
            meterNumber: KNOWN_METER,
            amountEGP: KNOWN_AMOUNT
        });
        assert.equal(created.status, 200);

        const { status, body } = await getJson(baseUrl, "/payments/PAY-TEST-003");
        assert.equal(status, 200);
        assert.deepEqual(body, created.body);

        const missing = await getJson(baseUrl, "/payments/PAY-TEST-UNKNOWN");
        assert.equal(missing.status, 404);
    });
});

test("repeated identical POST /payments returns the original result without reprocessing", async () => {
    await withMock(undefined, async (baseUrl) => {
        const payload = {
            paymentReference: "PAY-TEST-004",
            meterNumber: KNOWN_METER,
            amountEGP: KNOWN_AMOUNT
        };
        const first = await postJson(baseUrl, "/payments", payload);
        const second = await postJson(baseUrl, "/payments", payload);
        assert.equal(first.status, 200);
        assert.equal(second.status, 200);
        assert.deepEqual(second.body, first.body);
    });
});

test("reusing a paymentReference with different data returns 409 Conflict", async () => {
    await withMock(undefined, async (baseUrl) => {
        const first = await postJson(baseUrl, "/payments", {
            paymentReference: "PAY-TEST-005",
            meterNumber: KNOWN_METER,
            amountEGP: KNOWN_AMOUNT
        });
        assert.equal(first.status, 200);

        const conflict = await postJson(baseUrl, "/payments", {
            paymentReference: "PAY-TEST-005",
            meterNumber: KNOWN_METER,
            amountEGP: "100.00"
        });
        assert.equal(conflict.status, 409);
        assert.equal(conflict.body.error.code, "PAYMENT_REFERENCE_CONFLICT");
    });
});

test("POST /payments with an unknown meter returns REFUSED METER_NOT_FOUND and follows dedupe rules", async () => {
    await withMock(undefined, async (baseUrl) => {
        const payload = {
            paymentReference: "PAY-TEST-006",
            meterNumber: "000000000",
            amountEGP: "100.00"
        };
        const first = await postJson(baseUrl, "/payments", payload);
        assert.equal(first.status, 200);
        assert.equal(first.body.status, "REFUSED");
        assert.equal(first.body.reason, "METER_NOT_FOUND");
        assert.equal(first.body.billerReference, undefined);

        const replay = await postJson(baseUrl, "/payments", payload);
        assert.equal(replay.status, 200);
        assert.deepEqual(replay.body, first.body);

        const conflict = await postJson(baseUrl, "/payments", {
            ...payload,
            amountEGP: "200.00"
        });
        assert.equal(conflict.status, 409);
        assert.equal(conflict.body.error.code, "PAYMENT_REFERENCE_CONFLICT");
    });
});

test("malformed percent-encoded path returns 400 VALIDATION_ERROR instead of 500", async () => {
    await withMock(undefined, async (baseUrl) => {
        const { status, body } = await getJson(baseUrl, "/bills/%E0%A4%A");
        assert.equal(status, 400);
        assert.equal(body.error.code, "VALIDATION_ERROR");
    });
});

test("custom fixtures override the default meter amounts", async () => {
    await withMock({ fixtures: { "555000111": "75.25" } }, async (baseUrl) => {
        const { status, body } = await getJson(baseUrl, "/bills/555000111");
        assert.equal(status, 200);
        assert.equal(body.amountEGP, "75.25");

        const missing = await getJson(baseUrl, `/bills/${KNOWN_METER}`);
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
