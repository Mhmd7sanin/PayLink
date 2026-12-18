const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const { createTopUpNetMockApp } = require("../../mocks/topupnet/server");

const CALLBACK_URL = "http://paylink.test/callbacks/top-up-net";
const SECRET = "mock-shared-secret";
const PAYMENT_REFERENCE = "PAY-20261215-000001";
const PHONE = "01012345678";

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition, description) {
    const deadline = Date.now() + 2000;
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
        calls.push({
            url,
            method: options.method,
            headers: options.headers,
            body: JSON.parse(options.body)
        });
        return { status: 200 };
    };
    return { calls, fetchImpl };
}

function createMock(overrides = {}) {
    const collector = createCallbackCollector();
    const app = createTopUpNetMockApp({
        callbackUrl: CALLBACK_URL,
        secret: SECRET,
        callbackDelayMs: 20,
        fetchImpl: collector.fetchImpl,
        ...overrides
    });
    return { app, calls: collector.calls };
}

function postTopUp(app, body) {
    return request(app).post("/topups").send(body);
}

function validBody(overrides = {}) {
    return {
        paymentReference: PAYMENT_REFERENCE,
        phone_number: PHONE,
        amountEGP: "350.00",
        ...overrides
    };
}

async function getStatus(app, paymentReference = PAYMENT_REFERENCE) {
    const response = await request(app).get(`/topups/${paymentReference}/status`).expect(200);
    return response.body;
}

async function waitForStatus(app, expectedStatus) {
    let body;
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
        body = await getStatus(app);
        if (body.status === expectedStatus) {
            return body;
        }
        await sleep(5);
    }
    assert.fail(`timed out waiting for status ${expectedStatus}; last body: ${JSON.stringify(body)}`);
}

test("mock health endpoint reports ok", async () => {
    const { app } = createMock();

    const response = await request(app).get("/health").expect(200);

    assert.equal(response.body.status, "ok");
    assert.equal(response.body.service, "TopUpNet Mock");
});

test("mock factory rejects an unknown mode", () => {
    assert.throws(() => createTopUpNetMockApp({ mode: "explode" }), /Unknown TopUpNet mock mode/);
});

test("mock validates POST /topups payloads", async () => {
    const { app } = createMock();

    const missingReference = await postTopUp(app, { phone_number: PHONE, amountEGP: "350.00" }).expect(400);
    assert.equal(missingReference.body.error.code, "VALIDATION_ERROR");

    const missingPhone = await postTopUp(app, { paymentReference: PAYMENT_REFERENCE, amountEGP: "350.00" }).expect(400);
    assert.equal(missingPhone.body.error.code, "VALIDATION_ERROR");

    const missingAmount = await postTopUp(app, { paymentReference: PAYMENT_REFERENCE, phone_number: PHONE }).expect(400);
    assert.equal(missingAmount.body.error.code, "VALIDATION_ERROR");

    const invalidAmount = await postTopUp(app, validBody({ amountEGP: "abc" })).expect(400);
    assert.equal(invalidAmount.body.error.code, "VALIDATION_ERROR");

    const tooManyDecimals = await postTopUp(app, validBody({ amountEGP: "10.999" })).expect(400);
    assert.equal(tooManyDecimals.body.error.code, "VALIDATION_ERROR");
});

test("accepted-success: ACCEPTED now, SUCCESS callback shortly after", async () => {
    const { app, calls } = createMock({ mode: "accepted-success" });

    const response = await postTopUp(app, validBody()).expect(202);
    assert.equal(response.body.status, "ACCEPTED");
    assert.equal(response.body.paymentReference, PAYMENT_REFERENCE);
    assert.equal(response.body.billerReference, "TN-000001");

    await waitFor(() => calls.length === 1, "success callback");
    const [callback] = calls;
    assert.equal(callback.url, CALLBACK_URL);
    assert.equal(callback.method, "POST");
    assert.equal(callback.headers["X-TopUpNet-Secret"], SECRET);
    assert.deepEqual(callback.body, {
        paymentReference: PAYMENT_REFERENCE,
        billerReference: "TN-000001",
        result: "SUCCESS",
        externalEventId: `TN-CB-${PAYMENT_REFERENCE}-1`,
        reason: null
    });

    const status = await waitForStatus(app, "SUCCEEDED");
    assert.equal(status.billerReference, "TN-000001");
});

test("accepted-failed: ACCEPTED now, FAILED callback with reason", async () => {
    const { app, calls } = createMock({ mode: "accepted-failed" });

    const response = await postTopUp(app, validBody()).expect(202);
    assert.equal(response.body.status, "ACCEPTED");

    await waitFor(() => calls.length === 1, "failure callback");
    assert.equal(calls[0].body.result, "FAILED");
    assert.equal(calls[0].body.externalEventId, `TN-CB-${PAYMENT_REFERENCE}-1`);
    assert.equal(typeof calls[0].body.reason, "string");
    assert.notEqual(calls[0].body.reason, "");

    await waitForStatus(app, "REFUSED");
});

test("delayed-callback: status stays PENDING until the delayed SUCCESS callback", async () => {
    const { app, calls } = createMock({ mode: "delayed-callback", delayedCallbackMs: 250 });

    const response = await postTopUp(app, validBody()).expect(202);
    assert.equal(response.body.status, "ACCEPTED");

    const early = await getStatus(app);
    assert.equal(early.status, "PENDING");
    assert.equal(calls.length, 0);

    await waitFor(() => calls.length === 1, "delayed success callback");
    assert.equal(calls[0].body.result, "SUCCESS");

    await waitForStatus(app, "SUCCEEDED");
});

test("duplicate-callback: the identical callback is sent twice", async () => {
    const { app, calls } = createMock({ mode: "duplicate-callback" });

    await postTopUp(app, validBody()).expect(202);

    await waitFor(() => calls.length === 2, "duplicated callback");
    assert.deepEqual(calls[1].body, calls[0].body);
    assert.equal(calls[1].body.externalEventId, calls[0].body.externalEventId);
    assert.equal(calls[1].headers["X-TopUpNet-Secret"], SECRET);

    await sleep(80);
    assert.equal(calls.length, 2);

    await waitForStatus(app, "SUCCEEDED");
});

test("missing-callback: ACCEPTED and nothing ever arrives", async () => {
    const { app, calls } = createMock({ mode: "missing-callback" });

    const response = await postTopUp(app, validBody()).expect(202);
    assert.equal(response.body.status, "ACCEPTED");

    await sleep(90);
    assert.equal(calls.length, 0);

    const status = await getStatus(app);
    assert.equal(status.status, "PENDING");
});

test("refused-immediately: REFUSED response, no callback, status REFUSED", async () => {
    const { app, calls } = createMock({ mode: "refused-immediately" });

    const response = await postTopUp(app, validBody()).expect(200);
    assert.equal(response.body.status, "REFUSED");
    assert.equal(response.body.billerReference, "TN-000001");
    assert.equal(typeof response.body.reason, "string");
    assert.notEqual(response.body.reason, "");

    await sleep(90);
    assert.equal(calls.length, 0);

    await waitForStatus(app, "REFUSED");
});

test("duplicate POST with identical payload replays the original transaction and schedules one callback", async () => {
    const { app, calls } = createMock({ mode: "accepted-success", callbackDelayMs: 120 });

    const first = await postTopUp(app, validBody()).expect(202);
    // Same payload; amount formatted differently must still count as identical.
    const duplicate = await postTopUp(app, validBody({ amountEGP: "350" })).expect(202);

    assert.equal(duplicate.body.billerReference, first.body.billerReference);
    assert.deepEqual(duplicate.body, first.body);

    await waitFor(() => calls.length === 1, "the single callback");
    await sleep(100);
    assert.equal(calls.length, 1);

    // The duplicate must not have consumed a biller reference sequence number.
    const other = await postTopUp(app, validBody({ paymentReference: "PAY-20261215-000002" })).expect(202);
    assert.equal(other.body.billerReference, "TN-000002");
});

test("concurrent duplicate POSTs create one transaction and one callback", async () => {
    const { app, calls } = createMock({ mode: "accepted-success", callbackDelayMs: 100 });

    const [first, second] = await Promise.all([
        postTopUp(app, validBody()),
        postTopUp(app, validBody())
    ]);

    assert.equal(first.status, 202);
    assert.equal(second.status, 202);
    assert.equal(second.body.billerReference, first.body.billerReference);

    await waitFor(() => calls.length === 1, "the single callback");
    await sleep(80);
    assert.equal(calls.length, 1);
});

test("same paymentReference with a different phone or amount returns 409", async () => {
    const { app, calls } = createMock({ mode: "accepted-success" });

    await postTopUp(app, validBody()).expect(202);

    const differentPhone = await postTopUp(app, validBody({ phone_number: "01112345678" })).expect(409);
    assert.equal(differentPhone.body.error.code, "PAYMENT_REFERENCE_CONFLICT");

    const differentAmount = await postTopUp(app, validBody({ amountEGP: "100.00" })).expect(409);
    assert.equal(differentAmount.body.error.code, "PAYMENT_REFERENCE_CONFLICT");

    // The original transaction is unaffected and completes exactly once.
    await waitFor(() => calls.length === 1, "the original callback");
    await sleep(60);
    assert.equal(calls.length, 1);
    await waitForStatus(app, "SUCCEEDED");
});

test("status of an unknown paymentReference returns 404", async () => {
    const { app } = createMock();

    const response = await request(app).get("/topups/PAY-DOES-NOT-EXIST/status").expect(404);

    assert.equal(response.body.error.code, "NOT_FOUND");
});

test("a settled top-up feeds the settlement file with the real reference", async () => {
    const published = [];
    const { app } = createMock({
        settlement: {
            billerId: "10000000-0000-4000-8000-000000000003",
            everyN: 1,
            delayMs: 0,
            publish: async (payload) => {
                published.push(payload);
                return true;
            },
            schedule: (fn) => fn()
        }
    });

    await request(app)
        .post("/topups")
        .send({ paymentReference: "PAY-TN-SET-1", phone_number: "01000000000", amountEGP: "100.00" })
        .expect(202);

    await waitFor(() => published.length === 1, "settlement file");
    assert.equal(published[0].billerId, "10000000-0000-4000-8000-000000000003");
    assert.equal(published[0].entries[0].paymentReference, "PAY-TN-SET-1");
    assert.match(published[0].entries[0].billerReference, /^TN-/);
    assert.equal(published[0].entries[0].amountEGP, "100.00");
});
