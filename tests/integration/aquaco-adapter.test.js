const test = require("node:test");
const assert = require("node:assert/strict");

const { createAquacoMockApp } = require("../../mocks/aquaco/app");
const { createAquacoAdapter } = require("../../src/modules/integrations/aquaco/adapter");

async function startMock(options = {}) {
    const app = createAquacoMockApp({ delayMs: 0, ...options });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.on("listening", resolve));
    const { port } = server.address();
    let closed = false;
    return {
        baseUrl: `http://127.0.0.1:${port}`,
        async close() {
            if (closed) return;
            closed = true;
            server.closeAllConnections?.();
            await new Promise((resolve) => server.close(resolve));
        }
    };
}

async function assertRejectsCode(promise, code) {
    await assert.rejects(promise, (err) => {
        assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
        return true;
    });
}

function adapterFor(mock, options = {}) {
    return createAquacoAdapter({ baseUrl: mock.baseUrl, timeoutMs: 1000, ...options });
}

const INPUT = { meter_number: "M-1001" };

test("inquire success returns billAmountEGP and billerReference", async (t) => {
    const mock = await startMock();
    t.after(() => mock.close());

    const result = await adapterFor(mock).inquire(INPUT);

    assert.equal(result.billAmountEGP, "350.00");
    assert.equal(result.billerReference, "AQ-BILL-M-1001");
});

test("inquire for an unknown meter throws a clear business error", async (t) => {
    const mock = await startMock();
    t.after(() => mock.close());

    await assert.rejects(adapterFor(mock).inquire({ meter_number: "M-UNKNOWN" }), (err) => {
        assert.equal(err.code, "BILLER_REFUSED");
        assert.match(err.message, /meter number/i);
        return true;
    });
});

test("exact-amount payment returns SUCCEEDED", async (t) => {
    const mock = await startMock();
    t.after(() => mock.close());

    const result = await adapterFor(mock).pay({
        paymentReference: "PAY-ADP-EXACT",
        amountEGP: "350.00",
        input: INPUT
    });

    assert.deepEqual(result, { outcome: "SUCCEEDED", billerReference: "AQ-PAY-ADP-EXACT" });
});

test("underpayment returns REFUSED with a clear reason", async (t) => {
    const mock = await startMock();
    t.after(() => mock.close());

    const result = await adapterFor(mock).pay({
        paymentReference: "PAY-ADP-LOW",
        amountEGP: "349.99",
        input: INPUT
    });

    assert.equal(result.outcome, "REFUSED");
    assert.match(result.reason, /exact bill amount/i);
    assert.match(result.reason, /partial/i);
});

test("overpayment returns REFUSED with a clear reason", async (t) => {
    const mock = await startMock();
    t.after(() => mock.close());

    const result = await adapterFor(mock).pay({
        paymentReference: "PAY-ADP-HIGH",
        amountEGP: "350.01",
        input: INPUT
    });

    assert.equal(result.outcome, "REFUSED");
    assert.match(result.reason, /exceeds the outstanding bill amount/i);
});

test("same paymentReference and payload replays; different amount conflicts", async (t) => {
    const mock = await startMock();
    t.after(() => mock.close());
    const adapter = adapterFor(mock);

    const first = await adapter.pay({ paymentReference: "PAY-ADP-DUP", amountEGP: "350.00", input: INPUT });
    const second = await adapter.pay({ paymentReference: "PAY-ADP-DUP", amountEGP: "350.00", input: INPUT });

    assert.equal(first.outcome, "SUCCEEDED");
    assert.deepEqual(second, first);

    // Same reference with a different amount is a mock conflict (HTTP 409
    // SOAP Fault), surfaced by the adapter as BILLER_PROTOCOL — and the
    // original payment must remain unchanged.
    await assertRejectsCode(
        adapter.pay({ paymentReference: "PAY-ADP-DUP", amountEGP: "1.00", input: INPUT }),
        "BILLER_PROTOCOL"
    );
    const queried = await adapter.queryStatus({ paymentReference: "PAY-ADP-DUP" });
    assert.deepEqual(queried, first);
});

test("queryStatus returns confirmed SUCCEEDED", async (t) => {
    const mock = await startMock();
    t.after(() => mock.close());
    const adapter = adapterFor(mock);

    await adapter.pay({ paymentReference: "PAY-ADP-QOK", amountEGP: "350.00", input: INPUT });
    const result = await adapter.queryStatus({ paymentReference: "PAY-ADP-QOK" });

    assert.deepEqual(result, { outcome: "SUCCEEDED", billerReference: "AQ-PAY-ADP-QOK" });
});

test("queryStatus returns confirmed REFUSED", async (t) => {
    const mock = await startMock();
    t.after(() => mock.close());
    const adapter = adapterFor(mock);

    await adapter.pay({ paymentReference: "PAY-ADP-QNO", amountEGP: "10.00", input: INPUT });
    const result = await adapter.queryStatus({ paymentReference: "PAY-ADP-QNO" });

    assert.equal(result.outcome, "REFUSED");
    assert.match(result.reason, /exact bill amount/i);
});

test("PENDING produces BILLER_STATUS_PENDING, never REFUSED", async (t) => {
    const mock = await startMock();
    t.after(() => mock.close());

    await assertRejectsCode(
        adapterFor(mock).queryStatus({ paymentReference: "PAY-ADP-UNKNOWN" }),
        "BILLER_STATUS_PENDING"
    );
});

test("a pending payment can later resolve to SUCCEEDED", async (t) => {
    const mock = await startMock({ mode: "pending", pendingConfirmAfterQueries: 1 });
    t.after(() => mock.close());
    const adapter = adapterFor(mock);

    await assertRejectsCode(
        adapter.pay({ paymentReference: "PAY-ADP-PEND-OK", amountEGP: "350.00", input: INPUT }),
        "BILLER_STATUS_PENDING"
    );
    await assertRejectsCode(
        adapter.queryStatus({ paymentReference: "PAY-ADP-PEND-OK" }),
        "BILLER_STATUS_PENDING"
    );

    const confirmed = await adapter.queryStatus({ paymentReference: "PAY-ADP-PEND-OK" });
    assert.equal(confirmed.outcome, "SUCCEEDED");
});

test("a pending payment can later resolve to REFUSED", async (t) => {
    const mock = await startMock({ mode: "pending", pendingConfirmAfterQueries: 1 });
    t.after(() => mock.close());
    const adapter = adapterFor(mock);

    await assertRejectsCode(
        adapter.pay({ paymentReference: "PAY-ADP-PEND-NO", amountEGP: "10.00", input: INPUT }),
        "BILLER_STATUS_PENDING"
    );
    await assertRejectsCode(
        adapter.queryStatus({ paymentReference: "PAY-ADP-PEND-NO" }),
        "BILLER_STATUS_PENDING"
    );

    const confirmed = await adapter.queryStatus({ paymentReference: "PAY-ADP-PEND-NO" });
    assert.equal(confirmed.outcome, "REFUSED");
    assert.match(confirmed.reason, /exact bill amount/i);
});

test("timeout produces BILLER_TIMEOUT", async (t) => {
    const mock = await startMock({ delayMs: 200 });
    t.after(() => mock.close());

    await assertRejectsCode(
        adapterFor(mock, { timeoutMs: 50 }).pay({
            paymentReference: "PAY-ADP-SLOW",
            amountEGP: "350.00",
            input: INPUT
        }),
        "BILLER_TIMEOUT"
    );
});

test("unavailable server produces BILLER_UNAVAILABLE", async () => {
    const mock = await startMock();
    const { baseUrl } = mock;
    await mock.close();

    await assertRejectsCode(
        createAquacoAdapter({ baseUrl, timeoutMs: 1000 }).pay({
            paymentReference: "PAY-ADP-GONE",
            amountEGP: "350.00",
            input: INPUT
        }),
        "BILLER_UNAVAILABLE"
    );
});

test("malformed XML produces BILLER_PROTOCOL", async (t) => {
    const mock = await startMock({ mode: "malformed" });
    t.after(() => mock.close());

    await assertRejectsCode(adapterFor(mock).inquire(INPUT), "BILLER_PROTOCOL");
});

test("HTTP 500 is a technical failure, not a confirmed refusal", async (t) => {
    const mock = await startMock({ mode: "http500" });
    t.after(() => mock.close());

    await assertRejectsCode(
        adapterFor(mock).pay({ paymentReference: "PAY-ADP-500", amountEGP: "350.00", input: INPUT }),
        "BILLER_UNAVAILABLE"
    );
});

test("invalid monetary input is rejected before any HTTP request", async (t) => {
    const mock = await startMock();
    t.after(() => mock.close());

    let fetchCalls = 0;
    const countingFetch = (...args) => {
        fetchCalls += 1;
        return fetch(...args);
    };
    const adapter = adapterFor(mock, { fetchImpl: countingFetch });

    await assert.rejects(
        adapter.pay({ paymentReference: "PAY-ADP-BADAMT", amountEGP: "1.234", input: INPUT }),
        RangeError
    );
    await assert.rejects(
        adapter.pay({ paymentReference: "PAY-ADP-BADAMT2", amountEGP: "abc", input: INPUT }),
        TypeError
    );
    assert.equal(fetchCalls, 0);
});

test("successful responses work when billerReference is absent", async (t) => {
    const mock = await startMock({ omitBillerReference: true });
    t.after(() => mock.close());
    const adapter = adapterFor(mock);

    const inquiry = await adapter.inquire(INPUT);
    assert.equal(inquiry.billAmountEGP, "350.00");
    assert.ok(!("billerReference" in inquiry));

    const payment = await adapter.pay({
        paymentReference: "PAY-ADP-NOREF",
        amountEGP: "350.00",
        input: INPUT
    });
    assert.deepEqual(payment, { outcome: "SUCCEEDED" });
});

test("queryStatus works with paymentReference alone", async (t) => {
    const mock = await startMock();
    t.after(() => mock.close());
    const adapter = adapterFor(mock);

    const paid = await adapter.pay({ paymentReference: "PAY-ADP-QALONE", amountEGP: "350.00", input: INPUT });
    assert.equal(paid.billerReference, "AQ-PAY-ADP-QALONE");

    const byReferenceOnly = await adapter.queryStatus({ paymentReference: "PAY-ADP-QALONE" });
    assert.equal(byReferenceOnly.outcome, "SUCCEEDED");

    const withExplicitUndefined = await adapter.queryStatus({
        paymentReference: "PAY-ADP-QALONE",
        billerReference: undefined
    });
    assert.equal(withExplicitUndefined.outcome, "SUCCEEDED");
});
