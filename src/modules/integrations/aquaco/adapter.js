const { parseEGP, formatEGP } = require("../../../domain/money");
const { BillerError, ERROR_CODES } = require("./errors");
const {
    buildInquireBillRequest,
    buildPayBillRequest,
    buildQueryPaymentStatusRequest,
    parseSoapResponse,
    soapActionFor
} = require("./xml");
const {
    mapInquireBillResponse,
    mapPayBillResponse,
    mapQueryPaymentStatusResponse
} = require("./mapping");

// AquaCo adapter: translates the common integration contract
// (docs/architecture/contracts.md) to/from AquaCo SOAP/XML over HTTP.
// Stateless: no Payment states, wallet actions, retries, or scheduling —
// Payments owns the UNKNOWN lifecycle (1/5/15-minute re-queries).
const DEFAULT_TIMEOUT_MS = 10000;

function meterNumberFromInput(input) {
    if (!input || typeof input !== "object") {
        throw new TypeError("input must be an object containing meter_number");
    }
    // Catalog field_key for AquaCo is `meter_number` (seed 002).
    return input.meter_number ?? input.meterNumber;
}

function createAquacoAdapter({ baseUrl, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl } = {}) {
    if (typeof baseUrl !== "string" || baseUrl.trim() === "") {
        throw new TypeError("baseUrl must be a non-empty string");
    }
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new TypeError("timeoutMs must be a positive number");
    }
    const fetchFunction = fetchImpl || globalThis.fetch;
    if (typeof fetchFunction !== "function") {
        throw new TypeError("fetchImpl must be a function (Node.js 22 global fetch is the default)");
    }
    const endpoint = `${baseUrl.replace(/\/+$/, "")}/soap`;

    async function postSoap(operation, requestXml) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            let response;
            try {
                response = await fetchFunction(endpoint, {
                    method: "POST",
                    headers: {
                        "Content-Type": "text/xml; charset=utf-8",
                        SOAPAction: soapActionFor(operation)
                    },
                    body: requestXml,
                    signal: controller.signal
                });
            } catch (err) {
                if (controller.signal.aborted || err?.name === "AbortError") {
                    throw new BillerError(ERROR_CODES.TIMEOUT, "Biller timed out.", err);
                }
                // Network failure after submission is unconfirmed, never REFUSED.
                throw new BillerError(ERROR_CODES.UNAVAILABLE, "Biller is unavailable.", err);
            }

            let responseText;
            try {
                responseText = await response.text();
            } catch (err) {
                if (controller.signal.aborted || err?.name === "AbortError") {
                    throw new BillerError(ERROR_CODES.TIMEOUT, "Biller timed out.", err);
                }
                throw new BillerError(ERROR_CODES.UNAVAILABLE, "Biller is unavailable.", err);
            }

            if (!response.ok) {
                if (response.status >= 500) {
                    throw new BillerError(
                        ERROR_CODES.UNAVAILABLE,
                        `Biller returned HTTP ${response.status}.`
                    );
                }
                throw new BillerError(
                    ERROR_CODES.PROTOCOL,
                    `Biller returned HTTP ${response.status}.`
                );
            }

            return parseSoapResponse(responseText, operation);
        } finally {
            clearTimeout(timer);
        }
    }

    async function inquire(input) {
        const requestXml = buildInquireBillRequest({ meterNumber: meterNumberFromInput(input) });
        const parsed = await postSoap("InquireBill", requestXml);
        return mapInquireBillResponse(parsed);
    }

    async function pay({ paymentReference, amountEGP, input } = {}) {
        // Validate (and normalize) money BEFORE any HTTP call. Only the bill
        // amount is sent; the PayLink service fee never leaves Payments.
        const amount = formatEGP(parseEGP(amountEGP));
        const requestXml = buildPayBillRequest({
            meterNumber: meterNumberFromInput(input),
            paymentReference,
            amountEGP: amount
        });
        const parsed = await postSoap("PayBill", requestXml);
        return mapPayBillResponse(parsed);
    }

    async function queryStatus({ paymentReference, billerReference } = {}) {
        const requestXml = buildQueryPaymentStatusRequest({ paymentReference, billerReference });
        const parsed = await postSoap("QueryPaymentStatus", requestXml);
        return mapQueryPaymentStatusResponse(parsed);
    }

    return Object.freeze({ inquire, pay, queryStatus });
}

module.exports = { createAquacoAdapter, DEFAULT_TIMEOUT_MS };
