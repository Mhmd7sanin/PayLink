const express = require("express");
const { XMLParser, XMLBuilder, XMLValidator } = require("fast-xml-parser");

// Independent simulated AquaCo server. It deliberately does NOT import the
// adapter, its XML builder, or its mapping: both sides speak only SOAP/XML.
// Protocol contract: mocks/aquaco/README.md (project-defined simulation).

const { parseEGP, formatEGP } = require("../../src/domain/money");
const { createSettlementBatches, settlementOptionsFromEnv } = require("../support/settlement-batch");

const SOAP_NS = "http://schemas.xmlsoap.org/soap/envelope/";
const APP_NS = "urn:paylink:aquaco:v1";
const OPERATIONS = ["InquireBill", "PayBill", "QueryPaymentStatus"];
const MODES = ["normal", "refuse", "delay", "malformed", "http500", "pending"];
const DEFAULT_DELAY_MS = 2500;
const DELAY_MODE_DELAY_MS = 12000;

const DEFAULT_BILLS = Object.freeze({
    "M-1001": "350.00",
    "M-2002": "125.75",
    "M-FLOAT": "0.30"
});

const REASON_MESSAGES = {
    AMOUNT_EXCEEDS_BILL: "Payment amount exceeds the outstanding bill amount.",
    AMOUNT_BELOW_BILL:
        "Payment amount is below the outstanding bill amount. Partial payments are not allowed.",
    METER_NOT_FOUND: "Meter number was not recognised by AquaCo.",
    PAYMENT_REFUSED: "AquaCo refused the payment.",
    STATUS_PENDING: "Payment status is not yet confirmed by AquaCo."
};

const parser = new XMLParser({
    ignoreAttributes: false,
    removeNSPrefix: false,
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: true
});
const builder = new XMLBuilder({ format: true, indentBy: "  ", ignoreAttributes: false });

function localName(key) {
    const index = key.lastIndexOf(":");
    return index >= 0 ? key.slice(index + 1) : key;
}

function childEntries(node) {
    return Object.entries(node).filter(([key]) => !key.startsWith("@_") && key !== "#text");
}

function findChild(node, local) {
    const matches = childEntries(node).filter(([key]) => localName(key) === local);
    return matches.length === 1 ? matches[0][1] : undefined;
}

function faultError(message) {
    const err = new Error(message);
    err.isSoapFault = true;
    return err;
}

function conflictError(paymentReference) {
    const err = faultError(
        `Conflicting paymentReference: ${paymentReference} was already used with different payment data.`
    );
    err.httpStatus = 409;
    return err;
}

function parseSoapRequest(xml) {
    if (typeof xml !== "string" || xml.trim() === "") {
        throw faultError("Empty SOAP request.");
    }
    if (/<!DOCTYPE/i.test(xml) || /<!ENTITY/i.test(xml)) {
        throw faultError("Malformed SOAP request.");
    }
    if (XMLValidator.validate(xml) !== true) {
        throw faultError("Malformed SOAP request.");
    }

    let document;
    try {
        document = parser.parse(xml);
    } catch {
        throw faultError("Malformed SOAP request.");
    }

    const envelope = findChild(document, "Envelope");
    const body = envelope ? findChild(envelope, "Body") : undefined;
    if (!body || typeof body !== "object") {
        throw faultError("Malformed SOAP request: missing SOAP Body.");
    }

    const operations = childEntries(body);
    if (operations.length !== 1) {
        throw faultError("Malformed SOAP request: missing operation.");
    }
    const [operationKey, operationNode] = operations[0];
    if (typeof operationNode !== "object" || operationNode === null) {
        throw faultError("Malformed SOAP request: empty operation.");
    }

    const fields = {};
    for (const [key, value] of childEntries(operationNode)) {
        const field = localName(key);
        if (typeof value !== "string" || field in fields) {
            throw faultError(`Malformed SOAP request: invalid element ${field}.`);
        }
        fields[field] = value;
    }

    return { operation: localName(operationKey), fields };
}

function prefixedFields(fields) {
    const prefixed = {};
    for (const [key, value] of Object.entries(fields)) {
        prefixed[`aquaco:${key}`] = value;
    }
    return prefixed;
}

function soapEnvelope(bodyContent) {
    return builder.build({
        "?xml": { "@_version": "1.0", "@_encoding": "UTF-8" },
        "soap:Envelope": {
            "@_xmlns:soap": SOAP_NS,
            "@_xmlns:aquaco": APP_NS,
            "soap:Body": bodyContent
        }
    });
}

function operationResponse(operation, fields) {
    return soapEnvelope({ [`aquaco:${operation}Response`]: prefixedFields(fields) });
}

function faultResponse(message) {
    return soapEnvelope({
        "soap:Fault": {
            faultcode: "soap:Client",
            faultstring: message
        }
    });
}

function refusedFields(reasonCode) {
    return {
        Outcome: "REFUSED",
        ReasonCode: reasonCode,
        ReasonMessage: REASON_MESSAGES[reasonCode] || REASON_MESSAGES.PAYMENT_REFUSED
    };
}

function terminalFields(record) {
    if (record.outcome === "SUCCEEDED") {
        return { Outcome: "SUCCEEDED", BillerReference: record.billerReference };
    }
    return refusedFields(record.reasonCode);
}

function pendingFields(record) {
    return {
        Outcome: "PENDING",
        BillerReference: record.billerReference,
        ReasonCode: "STATUS_PENDING",
        ReasonMessage: REASON_MESSAGES.STATUS_PENDING
    };
}

function createAquacoMockApp(options = {}) {
    const mode = MODES.includes(options.mode) ? options.mode : "normal";
    const delayMs =
        options.delayMs !== undefined
            ? options.delayMs
            : mode === "delay"
              ? DELAY_MODE_DELAY_MS
              : DEFAULT_DELAY_MS;
    if (typeof delayMs !== "number" || !Number.isFinite(delayMs) || delayMs < 0) {
        throw new TypeError("delayMs must be a non-negative number");
    }
    const pendingConfirmAfterQueries = options.pendingConfirmAfterQueries ?? 1;
    if (
        typeof pendingConfirmAfterQueries !== "number" ||
        Number.isNaN(pendingConfirmAfterQueries) ||
        pendingConfirmAfterQueries < 0
    ) {
        throw new TypeError("pendingConfirmAfterQueries must be a non-negative number");
    }
    const pendingOutcomes = options.pendingOutcomes || {};
    // Every N settled payments the mock sends its settlement file.
    const settlement = createSettlementBatches({
        billerCode: "AQUACO",
        ...settlementOptionsFromEnv(),
        ...(options.settlement || {})
    });
    // Test support (Milestone 3): simulate AquaCo responses that omit the
    // optional BillerReference element entirely.
    const omitBillerReference = options.omitBillerReference === true;

    const bills = new Map();
    for (const [meterNumber, amount] of Object.entries({ ...DEFAULT_BILLS, ...(options.bills || {}) })) {
        bills.set(meterNumber, formatEGP(parseEGP(amount)));
    }
    const payments = new Map();

    function requiredField(fields, name) {
        const value = fields[name];
        if (typeof value !== "string" || value === "") {
            throw faultError(`Missing required element: ${name}.`);
        }
        return value;
    }

    function decidePayment({ meterNumber, amountEGP }) {
        if (!bills.has(meterNumber)) {
            return { outcome: "REFUSED", reasonCode: "METER_NOT_FOUND" };
        }
        if (mode === "refuse") {
            return { outcome: "REFUSED", reasonCode: "PAYMENT_REFUSED" };
        }
        const billAmount = parseEGP(bills.get(meterNumber));
        if (amountEGP.equals(billAmount)) {
            return { outcome: "SUCCEEDED" };
        }
        return {
            outcome: "REFUSED",
            reasonCode: amountEGP.greaterThan(billAmount) ? "AMOUNT_EXCEEDS_BILL" : "AMOUNT_BELOW_BILL"
        };
    }

    function handleInquireBill(fields) {
        const meterNumber = requiredField(fields, "MeterNumber");
        if (!bills.has(meterNumber)) {
            return refusedFields("METER_NOT_FOUND");
        }
        return {
            Outcome: "SUCCEEDED",
            BillAmountEGP: bills.get(meterNumber),
            BillerReference: `AQ-BILL-${meterNumber}`
        };
    }

    function handlePayBill(fields) {
        const meterNumber = requiredField(fields, "MeterNumber");
        const paymentReference = requiredField(fields, "PaymentReference");
        const amountText = requiredField(fields, "AmountEGP");

        let amountEGP;
        try {
            amountEGP = parseEGP(amountText);
        } catch {
            throw faultError("Invalid AmountEGP value.");
        }

        const existing = payments.get(paymentReference);
        if (existing) {
            // Idempotent replay only for the identical payload (same meter,
            // Decimal-equal amount). Anything else is a conflict and must
            // never modify the original stored payment.
            const samePayload =
                existing.meterNumber === meterNumber &&
                parseEGP(existing.amountEGP).equals(amountEGP);
            if (!samePayload) {
                throw conflictError(paymentReference);
            }
            return existing.outcome === "PENDING" ? pendingFields(existing) : terminalFields(existing);
        }

        const decision = decidePayment({ meterNumber, amountEGP });
        const record = {
            paymentReference,
            meterNumber,
            amountEGP: formatEGP(amountEGP),
            billerReference: `AQ-${paymentReference}`,
            queries: 0,
            outcome: decision.outcome,
            reasonCode: decision.reasonCode,
            eventualOutcome: decision.outcome,
            eventualReasonCode: decision.reasonCode
        };

        if (mode === "pending" && bills.has(meterNumber) && mode !== "refuse") {
            record.outcome = "PENDING";
            if (pendingOutcomes[paymentReference] === "SUCCEEDED") {
                record.eventualOutcome = "SUCCEEDED";
                record.eventualReasonCode = undefined;
            } else if (pendingOutcomes[paymentReference] === "REFUSED") {
                record.eventualOutcome = "REFUSED";
                record.eventualReasonCode = "PAYMENT_REFUSED";
            }
        }

        payments.set(paymentReference, record);
        if (record.outcome === "SUCCEEDED") recordSettledPayment(record);
        return record.outcome === "PENDING" ? pendingFields(record) : terminalFields(record);
    }

    // Feeds one succeeded payment to the settlement simulator (once).
    function recordSettledPayment(record) {
        if (record.settlementRecorded) return;
        record.settlementRecorded = true;
        settlement.recordPayment({
            paymentReference: record.paymentReference,
            billerReference: record.billerReference,
            amountEGP: record.amountEGP
        });
    }

    function handleQueryPaymentStatus(fields) {
        const paymentReference = requiredField(fields, "PaymentReference");
        const record = payments.get(paymentReference);

        if (!record) {
            // Unknown references are unconfirmed, never a confirmed refusal.
            return {
                Outcome: "PENDING",
                ReasonCode: "STATUS_PENDING",
                ReasonMessage: REASON_MESSAGES.STATUS_PENDING
            };
        }
        if (record.outcome !== "PENDING") {
            return terminalFields(record);
        }

        record.queries += 1;
        if (record.queries > pendingConfirmAfterQueries) {
            record.outcome = record.eventualOutcome;
            record.reasonCode = record.eventualReasonCode;
            if (record.outcome === "SUCCEEDED") recordSettledPayment(record);
            return terminalFields(record);
        }
        return pendingFields(record);
    }

    const app = express();
    app.disable("x-powered-by");
    app.get("/health", (req, res) => {
        res.json({ status: "ok", biller: "AQUACO" });
    });
    app.use(express.text({ type: "*/*", limit: "64kb" }));

    app.post("/soap", async (req, res) => {
        let parsed;
        try {
            parsed = parseSoapRequest(typeof req.body === "string" ? req.body : "");
        } catch (err) {
            return res.status(400).type("text/xml; charset=utf-8").send(faultResponse(err.message));
        }

        const { operation, fields } = parsed;
        if (!OPERATIONS.includes(operation)) {
            return res
                .status(400)
                .type("text/xml; charset=utf-8")
                .send(faultResponse(`Unsupported operation: ${operation}.`));
        }

        if (delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
        }

        if (mode === "malformed") {
            return res.status(200).type("text/xml; charset=utf-8").send("<aquaco-broken");
        }
        if (mode === "http500") {
            return res.status(500).type("text/plain; charset=utf-8").send("Internal Server Error");
        }

        try {
            let responseFields;
            if (operation === "InquireBill") {
                responseFields = handleInquireBill(fields);
            } else if (operation === "PayBill") {
                responseFields = handlePayBill(fields);
            } else {
                responseFields = handleQueryPaymentStatus(fields);
            }
            if (omitBillerReference) {
                delete responseFields.BillerReference;
            }
            return res
                .status(200)
                .type("text/xml; charset=utf-8")
                .send(operationResponse(operation, responseFields));
        } catch (err) {
            if (err.isSoapFault) {
                return res
                    .status(err.httpStatus || 400)
                    .type("text/xml; charset=utf-8")
                    .send(faultResponse(err.message));
            }
            throw err;
        }
    });

    return app;
}

module.exports = {
    createAquacoMockApp,
    DEFAULT_BILLS,
    DEFAULT_DELAY_MS,
    MODES,
    OPERATIONS
};
