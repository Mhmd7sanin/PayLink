const { parseEGP } = require("../../../domain/money");
const { BillerTimeoutError, BillerProtocolError } = require("./errors");
const {
    extractMeterNumber,
    toInquiryResult,
    toPaymentResult,
    toPaymentRequest,
    externalErrorCode
} = require("./dto");

// ElectroCo v1 adapter (REST/JSON). Implements the shared integration
// contract from docs/architecture/contracts.md §2:
//   inquire(input)                        -> { billAmountEGP }
//   pay({ paymentReference, amountEGP })  -> { outcome, billerReference?, reason? }
//   queryStatus({ paymentReference })     -> same outcome shape
// amountEGP is always the bill amount only; PayLink's service fee never
// leaves the payments/accounts modules. All wire field mapping lives in
// dto.js; ambiguous failures throw BillerTimeoutError so Payments can
// hold the money in UNKNOWN instead of guessing an outcome.

// Creates an ElectroCo adapter bound to a base URL, request timeout, and
// fetch implementation (Node's global fetch by default; injected in tests).
function createElectroCoAdapter(options = {}) {
    const { baseUrl, timeoutMs = 10000, fetchImpl } = options || {};

    if (typeof baseUrl !== "string" || baseUrl.trim() === "") {
        throw new TypeError("baseUrl must be a non-empty string");
    }
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new TypeError("timeoutMs must be a positive number");
    }
    const fetchFn = fetchImpl === undefined ? globalThis.fetch : fetchImpl;
    if (typeof fetchFn !== "function") {
        throw new TypeError("fetchImpl must be a function");
    }
    const origin = baseUrl.trim().replace(/\/+$/, "");

    // Sends one HTTP request with the configured timeout. Timeout and
    // transport failures are ambiguous (the biller may have received the
    // request), so both surface as BillerTimeoutError.
    async function send(path, requestOptions = {}) {
        try {
            return await fetchFn(`${origin}${path}`, {
                ...requestOptions,
                signal: AbortSignal.timeout(timeoutMs)
            });
        } catch (error) {
            const timedOut = error && error.name === "TimeoutError";
            throw new BillerTimeoutError(
                timedOut
                    ? `ElectroCo request timed out after ${timeoutMs}ms`
                    : "ElectroCo request failed due to a transport error",
                { cause: error }
            );
        }
    }

    // Reads a response body as JSON for a success response. Invalid JSON
    // is a protocol error: the biller's answer cannot be trusted.
    async function readJsonBody(response, context) {
        try {
            return await response.json();
        } catch (error) {
            throw new BillerProtocolError(
                `ElectroCo ${context} response is not valid JSON`,
                { cause: error }
            );
        }
    }

    // Reads the biller error code from an error response, best effort.
    async function readExternalCode(response) {
        try {
            return externalErrorCode(await response.json());
        } catch {
            return undefined;
        }
    }

    // Throws BillerTimeoutError for HTTP 5xx: the biller may or may not
    // have processed the request, so the outcome is unknown.
    function assertNotAmbiguousFailure(response, context) {
        if (response.status >= 500 && response.status <= 599) {
            throw new BillerTimeoutError(
                `ElectroCo ${context} failed with HTTP ${response.status}; outcome unknown`
            );
        }
    }

    // Throws BillerProtocolError for an unexpected non-success status,
    // preserving the biller's error code when one was sent.
    async function throwForUnexpectedStatus(response, context) {
        const code = await readExternalCode(response);
        throw new BillerProtocolError(
            `ElectroCo ${context} failed with HTTP ${response.status}`,
            code === undefined ? {} : { externalCode: code }
        );
    }

    // Validates a payment reference before any HTTP request is made.
    function requirePaymentReference(paymentReference) {
        if (typeof paymentReference !== "string" || paymentReference.trim() === "") {
            throw new TypeError("paymentReference must be a non-empty string");
        }
        return paymentReference.trim();
    }

    // GET /bills/{meterNumber} -> { billAmountEGP }
    async function inquire(input) {
        const meterNumber = extractMeterNumber(input);
        const response = await send(`/bills/${encodeURIComponent(meterNumber)}`, { method: "GET" });

        assertNotAmbiguousFailure(response, "bill inquiry");
        if (response.status !== 200) {
            await throwForUnexpectedStatus(response, "bill inquiry");
        }
        return toInquiryResult(await readJsonBody(response, "bill inquiry"));
    }

    // POST /payments -> { outcome: SUCCEEDED | REFUSED, ... }
    async function pay({ paymentReference, amountEGP, input } = {}) {
        const reference = requirePaymentReference(paymentReference);
        const meterNumber = extractMeterNumber(input);
        const billAmount = parseEGP(amountEGP);
        if (billAmount.isNegative()) {
            throw new RangeError(`amountEGP must not be negative: ${billAmount}`);
        }

        const response = await send("/payments", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(
                toPaymentRequest({ paymentReference: reference, meterNumber, amountEGP: billAmount })
            )
        });

        assertNotAmbiguousFailure(response, "payment");
        if (response.status === 202) {
            throw new BillerTimeoutError("ElectroCo payment is still processing; outcome unknown");
        }
        if (response.status !== 200) {
            await throwForUnexpectedStatus(response, "payment");
        }
        return toPaymentResult(await readJsonBody(response, "payment"));
    }

    // GET /payments/{paymentReference} -> same outcome shape as pay.
    // A 404 means the biller has no record of the payment (confirmed
    // non-receipt), which is the one safe REFUSED path from UNKNOWN.
    // Lookup keys on paymentReference because billerReference is unknown
    // for payments whose original response timed out.
    async function queryStatus({ paymentReference } = {}) {
        const reference = requirePaymentReference(paymentReference);
        const response = await send(`/payments/${encodeURIComponent(reference)}`, { method: "GET" });

        if (response.status === 404) {
            const code = await readExternalCode(response);
            return { outcome: "REFUSED", reason: code || "PAYMENT_NOT_FOUND" };
        }
        assertNotAmbiguousFailure(response, "payment status query");
        if (response.status === 202) {
            throw new BillerTimeoutError("ElectroCo payment is still processing; outcome unknown");
        }
        if (response.status !== 200) {
            await throwForUnexpectedStatus(response, "payment status query");
        }
        return toPaymentResult(await readJsonBody(response, "payment status query"));
    }

    return { inquire, pay, queryStatus };
}

module.exports = { createElectroCoAdapter };
