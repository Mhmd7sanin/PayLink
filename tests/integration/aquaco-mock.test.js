const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { XMLParser, XMLValidator } = require("fast-xml-parser");

const {
    createAquacoMockApp,
    DEFAULT_BILLS,
    DEFAULT_DELAY_MS
} = require("../../mocks/aquaco/app");

const SOAP_NS = "http://schemas.xmlsoap.org/soap/envelope/";
const APP_NS = "urn:paylink:aquaco:v1";

function soapRequest(operation, inner) {
    return `<?xml version="1.0" encoding="UTF-8"?>` +
        `<soap:Envelope xmlns:soap="${SOAP_NS}" xmlns:aquaco="${APP_NS}">` +
        `<soap:Body><aquaco:${operation}>${inner}</aquaco:${operation}></soap:Body>` +
        `</soap:Envelope>`;
}

function inquireXml(meterNumber) {
    return soapRequest("InquireBill", `<aquaco:MeterNumber>${meterNumber}</aquaco:MeterNumber>`);
}

function payXml({ meterNumber = "M-1001", paymentReference, amountEGP }) {
    return soapRequest("PayBill",
        `<aquaco:MeterNumber>${meterNumber}</aquaco:MeterNumber>` +
        `<aquaco:PaymentReference>${paymentReference}</aquaco:PaymentReference>` +
        `<aquaco:AmountEGP>${amountEGP}</aquaco:AmountEGP>`);
}

function queryXml({ paymentReference, billerReference }) {
    const ref = billerReference
        ? `<aquaco:BillerReference>${billerReference}</aquaco:BillerReference>`
        : "";
    return soapRequest("QueryPaymentStatus",
        `<aquaco:PaymentReference>${paymentReference}</aquaco:PaymentReference>${ref}`);
}

function postSoap(app, xml) {
    return request(app)
        .post("/soap")
        .set("Content-Type", "text/xml; charset=utf-8")
        .set("SOAPAction", `${APP_NS}/InquireBill`)
        .send(xml);
}

const parser = new XMLParser({
    ignoreAttributes: false,
    removeNSPrefix: false,
    parseTagValue: false
});

function responseFields(xml) {
    const doc = parser.parse(xml);
    const envelope = doc["soap:Envelope"];
    const body = envelope["soap:Body"];
    const key = Object.keys(body).find((k) => !k.startsWith("@_"));
    const node = body[key];
    const fields = {};
    for (const [k, v] of Object.entries(node)) {
        if (!k.startsWith("@_") && typeof v === "string") {
            fields[k.split(":").pop()] = v;
        }
    }
    return fields;
}

function mockApp(options = {}) {
    return createAquacoMockApp({ delayMs: 0, ...options });
}

test("GET /health returns a healthy response", async () => {
    const res = await request(mockApp()).get("/health");

    assert.equal(res.status, 200);
    assert.equal(res.body.status, "ok");
});

test("InquireBill succeeds for a known meter number", async () => {
    const res = await postSoap(mockApp(), inquireXml("M-1001"));

    assert.equal(res.status, 200);
    const fields = responseFields(res.text);
    assert.equal(fields.Outcome, "SUCCEEDED");
    assert.equal(fields.BillAmountEGP, "350.00");
    assert.ok(fields.BillerReference);
});

test("InquireBill for an unknown meter returns a business refusal", async () => {
    const res = await postSoap(mockApp(), inquireXml("M-UNKNOWN"));

    assert.equal(res.status, 200);
    const fields = responseFields(res.text);
    assert.equal(fields.Outcome, "REFUSED");
    assert.equal(fields.ReasonCode, "METER_NOT_FOUND");
    assert.ok(fields.ReasonMessage);
});

test("exact-amount payment succeeds and returns a biller reference", async () => {
    const res = await postSoap(mockApp(), payXml({ paymentReference: "PAY-EXACT-1", amountEGP: "350.00" }));

    assert.equal(res.status, 200);
    const fields = responseFields(res.text);
    assert.equal(fields.Outcome, "SUCCEEDED");
    assert.equal(fields.BillerReference, "AQ-PAY-EXACT-1");
});

test("payment below the outstanding bill is refused", async () => {
    const res = await postSoap(mockApp(), payXml({ paymentReference: "PAY-LOW-1", amountEGP: "349.99" }));

    const fields = responseFields(res.text);
    assert.equal(fields.Outcome, "REFUSED");
    assert.equal(fields.ReasonCode, "AMOUNT_BELOW_BILL");
});

test("payment above the outstanding bill is refused", async () => {
    const res = await postSoap(mockApp(), payXml({ paymentReference: "PAY-HIGH-1", amountEGP: "350.01" }));

    const fields = responseFields(res.text);
    assert.equal(fields.Outcome, "REFUSED");
    assert.equal(fields.ReasonCode, "AMOUNT_EXCEEDS_BILL");
});

test("amount comparison uses exact Decimal equality, never floats", async () => {
    const app = mockApp();

    // "350.0" and "350.00" are the same Decimal amount.
    const sameValue = await postSoap(app, payXml({ paymentReference: "PAY-DEC-1", amountEGP: "350.0" }));
    assert.equal(responseFields(sameValue.text).Outcome, "SUCCEEDED");

    // 0.30 has no exact binary representation; Decimal comparison must not drift.
    const floatBill = await postSoap(app, payXml({
        meterNumber: "M-FLOAT",
        paymentReference: "PAY-DEC-2",
        amountEGP: "0.30"
    }));
    assert.equal(responseFields(floatBill.text).Outcome, "SUCCEEDED");

    const oneCentOver = await postSoap(app, payXml({
        meterNumber: "M-FLOAT",
        paymentReference: "PAY-DEC-3",
        amountEGP: "0.31"
    }));
    assert.equal(responseFields(oneCentOver.text).Outcome, "REFUSED");
});

test("duplicate paymentReference with the same payload returns the stored outcome", async () => {
    const app = mockApp();

    const first = await postSoap(app, payXml({ paymentReference: "PAY-DUP-1", amountEGP: "350.00" }));
    // Decimal-equal amount ("350.0" === "350.00") is the same payload.
    const second = await postSoap(app, payXml({ paymentReference: "PAY-DUP-1", amountEGP: "350.0" }));

    assert.equal(responseFields(first.text).Outcome, "SUCCEEDED");
    assert.deepEqual(responseFields(second.text), responseFields(first.text));
    assert.equal(responseFields(second.text).BillerReference, "AQ-PAY-DUP-1");
});

test("duplicate paymentReference with a different amount is a conflict, original unchanged", async () => {
    const app = mockApp();

    const first = await postSoap(app, payXml({ paymentReference: "PAY-DUP-2", amountEGP: "350.00" }));
    assert.equal(responseFields(first.text).Outcome, "SUCCEEDED");

    const conflicting = await postSoap(app, payXml({ paymentReference: "PAY-DUP-2", amountEGP: "1.00" }));
    assert.equal(conflicting.status, 409);
    assert.match(conflicting.text, /<soap:Fault>/);
    assert.match(conflicting.text, /Conflicting paymentReference/);

    const queried = await postSoap(app, queryXml({ paymentReference: "PAY-DUP-2" }));
    const queriedFields = responseFields(queried.text);
    assert.equal(queriedFields.Outcome, "SUCCEEDED");
    assert.equal(queriedFields.BillerReference, "AQ-PAY-DUP-2");
});

test("duplicate paymentReference with a different meter is a conflict, original unchanged", async () => {
    const app = mockApp();

    const first = await postSoap(app, payXml({ paymentReference: "PAY-DUP-3", amountEGP: "350.00" }));
    assert.equal(responseFields(first.text).Outcome, "SUCCEEDED");

    const conflicting = await postSoap(app, payXml({
        meterNumber: "M-2002",
        paymentReference: "PAY-DUP-3",
        amountEGP: "125.75"
    }));
    assert.equal(conflicting.status, 409);
    assert.match(conflicting.text, /Conflicting paymentReference/);

    const queried = await postSoap(app, queryXml({ paymentReference: "PAY-DUP-3" }));
    assert.equal(responseFields(queried.text).Outcome, "SUCCEEDED");
    assert.equal(responseFields(queried.text).BillerReference, "AQ-PAY-DUP-3");
});

test("QueryPaymentStatus returns SUCCEEDED for a confirmed successful payment", async () => {
    const app = mockApp();
    await postSoap(app, payXml({ paymentReference: "PAY-Q-OK", amountEGP: "350.00" }));

    const res = await postSoap(app, queryXml({ paymentReference: "PAY-Q-OK" }));
    const fields = responseFields(res.text);

    assert.equal(fields.Outcome, "SUCCEEDED");
    assert.equal(fields.BillerReference, "AQ-PAY-Q-OK");
});

test("QueryPaymentStatus returns REFUSED for a confirmed refused payment", async () => {
    const app = mockApp();
    await postSoap(app, payXml({ paymentReference: "PAY-Q-NO", amountEGP: "10.00" }));

    const res = await postSoap(app, queryXml({ paymentReference: "PAY-Q-NO" }));
    const fields = responseFields(res.text);

    assert.equal(fields.Outcome, "REFUSED");
    assert.equal(fields.ReasonCode, "AMOUNT_BELOW_BILL");
});

test("unknown paymentReference returns PENDING, never REFUSED", async () => {
    const res = await postSoap(mockApp(), queryXml({ paymentReference: "PAY-NEVER-SEEN" }));

    assert.equal(res.status, 200);
    assert.equal(responseFields(res.text).Outcome, "PENDING");
});

test("a pending payment transitions to confirmed SUCCEEDED", async () => {
    const app = mockApp({ mode: "pending", pendingConfirmAfterQueries: 1 });

    const pay = await postSoap(app, payXml({ paymentReference: "PAY-PEND-OK", amountEGP: "350.00" }));
    assert.equal(responseFields(pay.text).Outcome, "PENDING");

    const firstQuery = await postSoap(app, queryXml({ paymentReference: "PAY-PEND-OK" }));
    assert.equal(responseFields(firstQuery.text).Outcome, "PENDING");

    const secondQuery = await postSoap(app, queryXml({ paymentReference: "PAY-PEND-OK" }));
    assert.equal(responseFields(secondQuery.text).Outcome, "SUCCEEDED");
});

test("a pending payment transitions to confirmed REFUSED", async () => {
    const app = mockApp({ mode: "pending", pendingConfirmAfterQueries: 1 });

    const pay = await postSoap(app, payXml({ paymentReference: "PAY-PEND-NO", amountEGP: "10.00" }));
    assert.equal(responseFields(pay.text).Outcome, "PENDING");

    await postSoap(app, queryXml({ paymentReference: "PAY-PEND-NO" }));
    const confirmed = await postSoap(app, queryXml({ paymentReference: "PAY-PEND-NO" }));
    const fields = responseFields(confirmed.text);

    assert.equal(fields.Outcome, "REFUSED");
    assert.equal(fields.ReasonCode, "AMOUNT_BELOW_BILL");
});

test("a pending payment can remain pending indefinitely (reconciliation wait)", async () => {
    const app = mockApp({ mode: "pending", pendingConfirmAfterQueries: Infinity });

    await postSoap(app, payXml({ paymentReference: "PAY-PEND-FOREVER", amountEGP: "350.00" }));
    for (let i = 0; i < 3; i += 1) {
        const res = await postSoap(app, queryXml({ paymentReference: "PAY-PEND-FOREVER" }));
        assert.equal(responseFields(res.text).Outcome, "PENDING");
    }
});

test("malformed SOAP XML is rejected with a SOAP Fault", async () => {
    const app = mockApp();

    const notXml = await postSoap(app, "<soap:Envelope><soap:Body>");
    assert.equal(notXml.status, 400);
    assert.match(notXml.text, /<soap:Fault>/);
    assert.equal(XMLValidator.validate(notXml.text), true);

    const badAmount = await postSoap(app, payXml({ paymentReference: "PAY-BAD-1", amountEGP: "1.234" }));
    assert.equal(badAmount.status, 400);
    assert.match(badAmount.text, /<soap:Fault>/);

    const missingAmount = await postSoap(app, soapRequest("PayBill",
        `<aquaco:MeterNumber>M-1001</aquaco:MeterNumber>` +
        `<aquaco:PaymentReference>PAY-BAD-2</aquaco:PaymentReference>`));
    assert.equal(missingAmount.status, 400);
    assert.match(missingAmount.text, /<soap:Fault>/);
});

test("unsupported SOAP operations are rejected with a SOAP Fault", async () => {
    const res = await postSoap(mockApp(), soapRequest("ExplodeBill",
        `<aquaco:MeterNumber>M-1001</aquaco:MeterNumber>`));

    assert.equal(res.status, 400);
    assert.match(res.text, /<soap:Fault>/);
    assert.match(res.text, /Unsupported operation/);
});

test("configurable failure modes are deterministic", async () => {
    const malformed = await postSoap(
        mockApp({ mode: "malformed" }),
        payXml({ paymentReference: "PAY-MODE-1", amountEGP: "350.00" })
    );
    assert.equal(malformed.status, 200);
    assert.notEqual(XMLValidator.validate(malformed.text), true);

    const failed = await postSoap(
        mockApp({ mode: "http500" }),
        payXml({ paymentReference: "PAY-MODE-2", amountEGP: "350.00" })
    );
    assert.equal(failed.status, 500);

    const refused = await postSoap(
        mockApp({ mode: "refuse" }),
        payXml({ paymentReference: "PAY-MODE-3", amountEGP: "350.00" })
    );
    const refusedFields = responseFields(refused.text);
    assert.equal(refusedFields.Outcome, "REFUSED");
    assert.equal(refusedFields.ReasonCode, "PAYMENT_REFUSED");
});

test("configurable delay is applied and defaults follow the documented range", async () => {
    assert.equal(DEFAULT_DELAY_MS, 2500);
    assert.equal(DEFAULT_BILLS["M-1001"], "350.00");

    const startedAt = Date.now();
    await postSoap(mockApp({ mode: "delay", delayMs: 80 }), inquireXml("M-1001"));
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 70, `expected >=70ms delay, got ${elapsed}ms`);
});

test("every N settled payments the AquaCo mock sends its settlement file", async () => {
    const published = [];
    const app = mockApp({
        settlement: {
            billerId: "10000000-0000-4000-8000-000000000002",
            everyN: 2,
            delayMs: 0,
            publish: async (payload) => {
                published.push(payload);
                return true;
            },
            schedule: (fn) => fn()
        }
    });

    await postSoap(app, payXml({ paymentReference: "PAY-AQ-SET-1", amountEGP: "350.00" }));
    assert.equal(published.length, 0);
    await postSoap(app, payXml({ paymentReference: "PAY-AQ-SET-2", amountEGP: "350.00" }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(published.length, 1);
    assert.equal(published[0].billerId, "10000000-0000-4000-8000-000000000002");
    assert.deepEqual(published[0].entries.map((e) => e.paymentReference).sort(), ["PAY-AQ-SET-1", "PAY-AQ-SET-2"]);
    assert.equal(published[0].entries.every((e) => e.paymentResult === "PAID" && e.amountEGP === "350.00"), true);
});
