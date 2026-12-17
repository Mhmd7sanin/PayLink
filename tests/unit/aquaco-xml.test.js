const test = require("node:test");
const assert = require("node:assert/strict");
const { XMLValidator, XMLParser } = require("fast-xml-parser");

const {
    SOAP_ENVELOPE_NS,
    AQUACO_NS,
    OPERATIONS,
    soapActionFor,
    buildInquireBillRequest,
    buildPayBillRequest,
    buildQueryPaymentStatusRequest,
    parseSoapResponse
} = require("../../src/modules/integrations/aquaco/xml");
const { BillerError } = require("../../src/modules/integrations/aquaco/errors");

const ENVELOPE_OPEN =
    `<soap:Envelope xmlns:soap="${SOAP_ENVELOPE_NS}" xmlns:aquaco="${AQUACO_NS}">`;

function soapResponse(bodyInner) {
    return `<?xml version="1.0" encoding="UTF-8"?>` +
        `${ENVELOPE_OPEN}<soap:Body>${bodyInner}</soap:Body></soap:Envelope>`;
}

function assertProtocolError(fn) {
    assert.throws(fn, (err) => {
        assert.ok(err instanceof BillerError, `expected BillerError, got ${err}`);
        assert.equal(err.code, "BILLER_PROTOCOL");
        return true;
    });
}

test("buildInquireBillRequest builds a valid SOAP 1.1 request", () => {
    const xml = buildInquireBillRequest({ meterNumber: "M-1001" });

    assert.equal(XMLValidator.validate(xml), true);
    assert.match(xml, /<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.match(xml, new RegExp(`xmlns:soap="${SOAP_ENVELOPE_NS}"`));
    assert.match(xml, new RegExp(`xmlns:aquaco="${AQUACO_NS}"`));
    assert.match(xml, /<soap:Body>/);
    assert.match(xml, /<aquaco:InquireBill>/);
    assert.match(xml, /<aquaco:MeterNumber>M-1001<\/aquaco:MeterNumber>/);
});

test("buildPayBillRequest normalizes the amount to two decimal places", () => {
    const xml = buildPayBillRequest({
        meterNumber: "M-1001",
        paymentReference: "PAY-2026-0001",
        amountEGP: "350"
    });

    assert.equal(XMLValidator.validate(xml), true);
    assert.match(xml, /<aquaco:PayBill>/);
    assert.match(xml, /<aquaco:MeterNumber>M-1001<\/aquaco:MeterNumber>/);
    assert.match(xml, /<aquaco:PaymentReference>PAY-2026-0001<\/aquaco:PaymentReference>/);
    assert.match(xml, /<aquaco:AmountEGP>350\.00<\/aquaco:AmountEGP>/);
});

test("buildQueryPaymentStatusRequest includes BillerReference only when provided", () => {
    const withRef = buildQueryPaymentStatusRequest({
        paymentReference: "PAY-2026-0001",
        billerReference: "AQ-2026-0001"
    });
    const withoutRef = buildQueryPaymentStatusRequest({ paymentReference: "PAY-2026-0001" });

    assert.match(withRef, /<aquaco:QueryPaymentStatus>/);
    assert.match(withRef, /<aquaco:BillerReference>AQ-2026-0001<\/aquaco:BillerReference>/);
    assert.match(withoutRef, /<aquaco:QueryPaymentStatus>/);
    assert.doesNotMatch(withoutRef, /BillerReference/);
    assert.equal(XMLValidator.validate(withoutRef), true);
});

test("buildQueryPaymentStatusRequest works with paymentReference alone", () => {
    const xml = buildQueryPaymentStatusRequest({
        paymentReference: "PAY-2026-0001",
        billerReference: undefined
    });

    assert.equal(XMLValidator.validate(xml), true);
    assert.match(xml, /<aquaco:QueryPaymentStatus>/);
    assert.match(xml, /<aquaco:PaymentReference>PAY-2026-0001<\/aquaco:PaymentReference>/);
    assert.doesNotMatch(xml, /BillerReference/);

    const withRef = buildQueryPaymentStatusRequest({
        paymentReference: "PAY-2026-0001",
        billerReference: "AQ-2026-0001"
    });
    assert.match(withRef, /<aquaco:BillerReference>AQ-2026-0001<\/aquaco:BillerReference>/);
});

test("builders escape user-controlled values", () => {
    const meter = `M<&>"'`;
    const xml = buildInquireBillRequest({ meterNumber: meter });

    assert.equal(XMLValidator.validate(xml), true);
    assert.doesNotMatch(xml, /M<&/);
    assert.match(xml, /M&lt;&amp;&gt;/);

    const parsed = new XMLParser({ ignoreAttributes: false, parseTagValue: false }).parse(xml);
    const body = parsed["soap:Envelope"]["soap:Body"];
    assert.equal(body["aquaco:InquireBill"]["aquaco:MeterNumber"], meter);
});

test("builders reject invalid inputs before producing XML", () => {
    assert.throws(() => buildInquireBillRequest({ meterNumber: "" }), TypeError);
    assert.throws(() => buildInquireBillRequest({}), TypeError);
    assert.throws(() => buildPayBillRequest({ meterNumber: "M-1" }), TypeError);
    assert.throws(
        () => buildPayBillRequest({ meterNumber: "M-1", paymentReference: "P-1", amountEGP: "abc" }),
        TypeError
    );
    assert.throws(
        () => buildPayBillRequest({ meterNumber: "M-1", paymentReference: "P-1", amountEGP: "1.234" }),
        RangeError
    );
    assert.throws(() => buildQueryPaymentStatusRequest({ paymentReference: "  " }), TypeError);
});

test("soapActionFor names the three operations and rejects unknown ones", () => {
    assert.equal(soapActionFor("InquireBill"), `${AQUACO_NS}/InquireBill`);
    assert.equal(soapActionFor("PayBill"), `${AQUACO_NS}/PayBill`);
    assert.equal(soapActionFor("QueryPaymentStatus"), `${AQUACO_NS}/QueryPaymentStatus`);
    assert.deepEqual(OPERATIONS, ["InquireBill", "PayBill", "QueryPaymentStatus"]);
    assert.throws(() => soapActionFor("Bogus"), TypeError);
});

test("parseSoapResponse parses a successful inquiry", () => {
    const xml = soapResponse(
        `<aquaco:InquireBillResponse>` +
        `<aquaco:Outcome>SUCCEEDED</aquaco:Outcome>` +
        `<aquaco:BillAmountEGP>350.00</aquaco:BillAmountEGP>` +
        `<aquaco:BillerReference>AQ-2026-0001</aquaco:BillerReference>` +
        `</aquaco:InquireBillResponse>`
    );

    assert.deepEqual(parseSoapResponse(xml, "InquireBill"), {
        outcome: "SUCCEEDED",
        billAmountEGP: "350.00",
        billerReference: "AQ-2026-0001"
    });
});

test("parseSoapResponse parses successful and refused payments", () => {
    const ok = parseSoapResponse(soapResponse(
        `<aquaco:PayBillResponse>` +
        `<aquaco:Outcome>SUCCEEDED</aquaco:Outcome>` +
        `<aquaco:BillerReference>AQ-2026-0002</aquaco:BillerReference>` +
        `</aquaco:PayBillResponse>`
    ), "PayBill");
    assert.deepEqual(ok, { outcome: "SUCCEEDED", billerReference: "AQ-2026-0002" });

    const refused = parseSoapResponse(soapResponse(
        `<aquaco:PayBillResponse>` +
        `<aquaco:Outcome>REFUSED</aquaco:Outcome>` +
        `<aquaco:ReasonCode>AMOUNT_EXCEEDS_BILL</aquaco:ReasonCode>` +
        `<aquaco:ReasonMessage>amount too high</aquaco:ReasonMessage>` +
        `</aquaco:PayBillResponse>`
    ), "PayBill");
    assert.deepEqual(refused, {
        outcome: "REFUSED",
        reasonCode: "AMOUNT_EXCEEDS_BILL",
        reasonMessage: "amount too high"
    });
});

test("parseSoapResponse accepts a successful payment without BillerReference", () => {
    const parsed = parseSoapResponse(soapResponse(
        `<aquaco:PayBillResponse>` +
        `<aquaco:Outcome>SUCCEEDED</aquaco:Outcome>` +
        `</aquaco:PayBillResponse>`
    ), "PayBill");

    assert.deepEqual(parsed, { outcome: "SUCCEEDED" });
});

test("parseSoapResponse parses a pending status inquiry", () => {
    const pending = parseSoapResponse(soapResponse(
        `<aquaco:QueryPaymentStatusResponse>` +
        `<aquaco:Outcome>PENDING</aquaco:Outcome>` +
        `</aquaco:QueryPaymentStatusResponse>`
    ), "QueryPaymentStatus");

    assert.deepEqual(pending, { outcome: "PENDING" });
});

test("parseSoapResponse accepts a default application namespace", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>` +
        `<soap:Envelope xmlns:soap="${SOAP_ENVELOPE_NS}">` +
        `<soap:Body>` +
        `<InquireBillResponse xmlns="${AQUACO_NS}">` +
        `<Outcome>SUCCEEDED</Outcome><BillAmountEGP>12.50</BillAmountEGP>` +
        `</InquireBillResponse>` +
        `</soap:Body></soap:Envelope>`;

    assert.deepEqual(parseSoapResponse(xml, "InquireBill"), {
        outcome: "SUCCEEDED",
        billAmountEGP: "12.50"
    });
});

test("parseSoapResponse rejects empty, non-string and malformed XML", () => {
    assertProtocolError(() => parseSoapResponse("", "PayBill"));
    assertProtocolError(() => parseSoapResponse("   ", "PayBill"));
    assertProtocolError(() => parseSoapResponse(null, "PayBill"));
    assertProtocolError(() => parseSoapResponse(42, "PayBill"));
    assertProtocolError(() => parseSoapResponse("<soap:Envelope><soap:Body>", "PayBill"));

    assert.throws(
        () => parseSoapResponse("<a><b></a>", "PayBill"),
        (err) => err.code === "BILLER_PROTOCOL" && !/InvalidTag|line|col/.test(err.message)
    );
});

test("parseSoapResponse rejects DOCTYPE and entity declarations", () => {
    const xxe = `<?xml version="1.0"?>` +
        `<!DOCTYPE soap:Envelope [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>` +
        soapResponse(`<aquaco:PayBillResponse><aquaco:Outcome>SUCCEEDED</aquaco:Outcome></aquaco:PayBillResponse>`);

    assert.throws(
        () => parseSoapResponse(xxe, "PayBill"),
        (err) => err.code === "BILLER_PROTOCOL" && !/passwd|ENTITY/.test(err.message)
    );
});

test("parseSoapResponse rejects wrong namespaces, missing Body and wrong response element", () => {
    const wrongSoapNs = `<?xml version="1.0"?>` +
        `<soap:Envelope xmlns:soap="http://example.invalid/soap" xmlns:aquaco="${AQUACO_NS}">` +
        `<soap:Body><aquaco:PayBillResponse><aquaco:Outcome>SUCCEEDED</aquaco:Outcome></aquaco:PayBillResponse></soap:Body></soap:Envelope>`;
    assertProtocolError(() => parseSoapResponse(wrongSoapNs, "PayBill"));

    const wrongAppNs = `<?xml version="1.0"?>` +
        `<soap:Envelope xmlns:soap="${SOAP_ENVELOPE_NS}" xmlns:aquaco="urn:paylink:aquaco:v2">` +
        `<soap:Body><aquaco:PayBillResponse><aquaco:Outcome>SUCCEEDED</aquaco:Outcome></aquaco:PayBillResponse></soap:Body></soap:Envelope>`;
    assertProtocolError(() => parseSoapResponse(wrongAppNs, "PayBill"));

    const missingBody = `<?xml version="1.0"?>` +
        `${ENVELOPE_OPEN}<aquaco:PayBillResponse><aquaco:Outcome>SUCCEEDED</aquaco:Outcome></aquaco:PayBillResponse></soap:Envelope>`;
    assertProtocolError(() => parseSoapResponse(missingBody, "PayBill"));

    const wrongElement = soapResponse(
        `<aquaco:PayBillResponse><aquaco:Outcome>SUCCEEDED</aquaco:Outcome></aquaco:PayBillResponse>`
    );
    assertProtocolError(() => parseSoapResponse(wrongElement, "InquireBill"));
});

test("parseSoapResponse turns a SOAP Fault into a safe protocol error", () => {
    const fault = soapResponse(
        `<soap:Fault><faultcode>soap:Server</faultcode>` +
        `<faultstring>secret-internal-detail</faultstring></soap:Fault>`
    );

    assert.throws(
        () => parseSoapResponse(fault, "PayBill"),
        (err) => err.code === "BILLER_PROTOCOL" && !err.message.includes("secret-internal-detail")
    );
});

test("parseSoapResponse rejects duplicate fields, missing Outcome and missing bill amount", () => {
    const duplicate = soapResponse(
        `<aquaco:InquireBillResponse>` +
        `<aquaco:Outcome>SUCCEEDED</aquaco:Outcome>` +
        `<aquaco:BillAmountEGP>1.00</aquaco:BillAmountEGP>` +
        `<aquaco:BillAmountEGP>2.00</aquaco:BillAmountEGP>` +
        `</aquaco:InquireBillResponse>`
    );
    assertProtocolError(() => parseSoapResponse(duplicate, "InquireBill"));

    const noOutcome = soapResponse(
        `<aquaco:PayBillResponse><aquaco:BillerReference>AQ-1</aquaco:BillerReference></aquaco:PayBillResponse>`
    );
    assertProtocolError(() => parseSoapResponse(noOutcome, "PayBill"));

    const noAmount = soapResponse(
        `<aquaco:InquireBillResponse><aquaco:Outcome>SUCCEEDED</aquaco:Outcome></aquaco:InquireBillResponse>`
    );
    assertProtocolError(() => parseSoapResponse(noAmount, "InquireBill"));
});
