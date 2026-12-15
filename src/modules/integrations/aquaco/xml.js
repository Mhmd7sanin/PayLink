const { XMLParser, XMLBuilder, XMLValidator } = require("fast-xml-parser");

const { parseEGP, formatEGP } = require("../../../domain/money");
const { BillerError, ERROR_CODES } = require("./errors");

// Project-defined simulated AquaCo protocol: SOAP 1.1-style XML over HTTP.
// (Documented in mocks/aquaco/README.md; not a real AquaCo private schema.)
const SOAP_ENVELOPE_NS = "http://schemas.xmlsoap.org/soap/envelope/";
const AQUACO_NS = "urn:paylink:aquaco:v1";
const OPERATIONS = Object.freeze(["InquireBill", "PayBill", "QueryPaymentStatus"]);
const RESPONSE_FIELDS = Object.freeze([
    "Outcome",
    "BillAmountEGP",
    "BillerReference",
    "ReasonCode",
    "ReasonMessage"
]);

const PROTOCOL_MESSAGE = "Malformed XML response from biller.";

function protocolError(cause) {
    return new BillerError(ERROR_CODES.PROTOCOL, PROTOCOL_MESSAGE, cause);
}

function requireNonEmptyString(value, fieldName) {
    if (typeof value !== "string" || value.trim() === "") {
        throw new TypeError(`${fieldName} must be a non-empty string`);
    }
    return value.trim();
}

function requireOperation(operation) {
    if (!OPERATIONS.includes(operation)) {
        throw new TypeError(`Unknown AquaCo operation: ${String(operation)}`);
    }
    return operation;
}

function soapActionFor(operation) {
    return `${AQUACO_NS}/${requireOperation(operation)}`;
}

const builder = new XMLBuilder({ format: true, indentBy: "  ", ignoreAttributes: false });

function buildRequest(operation, fields) {
    const document = {
        "?xml": { "@_version": "1.0", "@_encoding": "UTF-8" },
        "soap:Envelope": {
            "@_xmlns:soap": SOAP_ENVELOPE_NS,
            "@_xmlns:aquaco": AQUACO_NS,
            "soap:Body": {
                [`aquaco:${operation}`]: fields
            }
        }
    };
    return builder.build(document);
}

function buildInquireBillRequest({ meterNumber } = {}) {
    return buildRequest("InquireBill", {
        "aquaco:MeterNumber": requireNonEmptyString(meterNumber, "MeterNumber")
    });
}

function buildPayBillRequest({ meterNumber, paymentReference, amountEGP } = {}) {
    return buildRequest("PayBill", {
        "aquaco:MeterNumber": requireNonEmptyString(meterNumber, "MeterNumber"),
        "aquaco:PaymentReference": requireNonEmptyString(paymentReference, "PaymentReference"),
        // Exact decimal money only; the service fee is never sent to AquaCo.
        "aquaco:AmountEGP": formatEGP(parseEGP(amountEGP))
    });
}

function buildQueryPaymentStatusRequest({ paymentReference, billerReference } = {}) {
    const fields = {
        "aquaco:PaymentReference": requireNonEmptyString(paymentReference, "PaymentReference")
    };
    if (typeof billerReference === "string" && billerReference.trim() !== "") {
        fields["aquaco:BillerReference"] = billerReference.trim();
    }
    return buildRequest("QueryPaymentStatus", fields);
}

const parser = new XMLParser({
    ignoreAttributes: false,
    removeNSPrefix: false,
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: true
});

function localName(key) {
    const index = key.lastIndexOf(":");
    return index >= 0 ? key.slice(index + 1) : key;
}

function prefixOf(key) {
    const index = key.indexOf(":");
    return index >= 0 ? key.slice(0, index) : "";
}

function childEntries(node) {
    return Object.entries(node).filter(([key]) => !key.startsWith("@_") && key !== "#text");
}

function findChildren(node, local) {
    return childEntries(node).filter(([key]) => localName(key) === local);
}

function prefixBoundTo(envelopeAttrs, elementAttrs, prefix, uri) {
    if (prefix !== "") {
        return (
            elementAttrs?.[`@_xmlns:${prefix}`] === uri ||
            envelopeAttrs?.[`@_xmlns:${prefix}`] === uri
        );
    }
    return elementAttrs?.["@_xmlns"] === uri || envelopeAttrs?.["@_xmlns"] === uri;
}

function parseSoapResponse(xml, operation) {
    requireOperation(operation);

    if (typeof xml !== "string" || xml.trim() === "") {
        throw protocolError();
    }
    // Reject DTDs outright: no external entities are ever processed.
    if (/<!DOCTYPE/i.test(xml) || /<!ENTITY/i.test(xml)) {
        throw protocolError();
    }

    const validation = XMLValidator.validate(xml);
    if (validation !== true) {
        throw protocolError(validation.err);
    }

    let document;
    try {
        document = parser.parse(xml);
    } catch (err) {
        throw protocolError(err);
    }

    const envelopes = findChildren(document, "Envelope");
    if (envelopes.length !== 1 || typeof envelopes[0][1] !== "object" || envelopes[0][1] === null) {
        throw protocolError();
    }
    const [envelopeKey, envelope] = envelopes[0];
    if (!prefixBoundTo(envelope, envelope, prefixOf(envelopeKey), SOAP_ENVELOPE_NS)) {
        throw protocolError();
    }

    const bodies = findChildren(envelope, "Body");
    if (bodies.length !== 1 || typeof bodies[0][1] !== "object" || bodies[0][1] === null) {
        throw protocolError();
    }
    const [bodyKey, body] = bodies[0];
    if (!prefixBoundTo(envelope, body, prefixOf(bodyKey), SOAP_ENVELOPE_NS)) {
        throw protocolError();
    }

    const responses = childEntries(body);
    if (responses.length !== 1) {
        throw protocolError();
    }
    const [responseKey, response] = responses[0];
    if (typeof response !== "object" || response === null) {
        throw protocolError();
    }
    if (localName(responseKey) === "Fault") {
        throw new BillerError(
            ERROR_CODES.PROTOCOL,
            "Biller returned a SOAP fault."
        );
    }
    if (localName(responseKey) !== `${operation}Response`) {
        throw protocolError();
    }
    if (!prefixBoundTo(envelope, response, prefixOf(responseKey), AQUACO_NS)) {
        throw protocolError();
    }

    const result = {};
    for (const field of RESPONSE_FIELDS) {
        const matches = findChildren(response, field);
        if (matches.length > 1) {
            throw protocolError();
        }
        if (matches.length === 1) {
            const value = matches[0][1];
            if (typeof value !== "string") {
                throw protocolError();
            }
            if (value !== "") {
                result[field[0].toLowerCase() + field.slice(1)] = value;
            }
        }
    }

    if (result.outcome === undefined) {
        throw protocolError();
    }
    if (operation === "InquireBill" && result.outcome === "SUCCEEDED" && !result.billAmountEGP) {
        throw protocolError();
    }

    return result;
}

module.exports = {
    SOAP_ENVELOPE_NS,
    AQUACO_NS,
    OPERATIONS,
    soapActionFor,
    buildInquireBillRequest,
    buildPayBillRequest,
    buildQueryPaymentStatusRequest,
    parseSoapResponse
};
