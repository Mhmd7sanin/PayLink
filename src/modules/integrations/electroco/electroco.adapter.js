const { parseEGP } = require("../../../domain/money");
const { BillerTimeoutError, BillerProtocolError } = require("./errors");
const { signRequest } = require("./signing");
const {
    extractMeterNumber,
    toInquiryResult,
    toPaymentResult,
    toPaymentRequest,
    externalErrorCode,
    PATHS
} = require("./dto");

// ElectroCo v2 adapter (REST/JSON, signed). Implements the shared
// integration contract from docs/architecture/contracts.md §2:
//   inquire(input)                        -> { billAmountEGP }
//   pay({ paymentReference, amountEGP })  -> { outcome, billerReference?, reason? }
//   queryStatus({ paymentReference })     -> same outcome shape
// v2 wire changes (confined to this folder + the mock): amounts are
// integer piasters, fields are renamed (meterId/payRef/state/txRef),
// and every request carries X-Api-Key/X-Timestamp/X-Signature
// (HMAC-SHA256 over method+path+timestamp+body). amountEGP internally
// is always the bill amount only; the service fee never leaves Payments.

// Creates a v2 ElectroCo adapter bound to base URL, API key/secret,
// request timeout, and fetch implementation (injected in tests).
function createElectroCoAdapter(options = {}) {
    const { baseUrl, apiKey, signingSecret, timeoutMs = 10000, fetchImpl, nowSeconds } = options || {};

    if (typeof baseUrl !== "string" || baseUrl.trim() === "") {
        throw new TypeError("baseUrl must be a non-empty string");
    }
    if (typeof apiKey !== "string" || apiKey.trim() === "") {
        throw new TypeError("apiKey must be a non-empty string");
    }
    if (typeof signingSecret !== "string" || signingSecret === "") {
        throw new TypeError("signingSecret must be a non-empty string");
    }
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new TypeError("timeoutMs must be a positive number");
    }
    const fetchFn = fetchImpl === undefined ? globalThis.fetch : fetchImpl;
    if (typeof fetchFn !== "function") {
        throw new TypeError("fetchImpl must be a function");
    }
    const clock = typeof nowSeconds === "function"
        ? nowSeconds
        : () => Math.floor(Date.now() / 1000);
    const origin = baseUrl.trim().replace(/\/+$/, "");

    // Sends one signed v2 request. Timeout/transport failures are
    // ambiguous (the biller may have received it) => BillerTimeoutError.
    async function send(method, path, bodyObject) {
        const body = bodyObject === undefined ? "" : JSON.stringify(bodyObject);
        const timestamp = String(clock());
        const signature = signRequest({ secret: signingSecret, method, path, timestamp, body });

        const headers = {
            "X-Api-Key": apiKey,
            "X-Timestamp": timestamp,
            "X-Signature": signature
        };
        if (bodyObject !== undefined) {
            headers["Content-Type"] = "application/json";
        }

        try {
            return await fetchFn(`${origin}${path}`, {
                method,
                headers,
                body: bodyObject === undefined ? undefined : body,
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

    // Reads a response body as JSON for a success response.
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

    // Throws BillerTimeoutError for HTTP 5xx: outcome unknown.
    function assertNotAmbiguousFailure(response, context) {
        if (response.status >= 500 && response.status <= 599) {
            throw new BillerTimeoutError(
                `ElectroCo ${context} failed with HTTP ${response.status}; outcome unknown`
            );
        }
    }

    // Throws BillerProtocolError for an unexpected non-success status.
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

    // GET /v2/bills/{meterId} -> { billAmountEGP }
    async function inquire(input) {
        const meterNumber = extractMeterNumber(input);
        const path = PATHS.inquiry(meterNumber);
        const response = await send("GET", path);

        assertNotAmbiguousFailure(response, "bill inquiry");
        if (response.status !== 200) {
            await throwForUnexpectedStatus(response, "bill inquiry");
        }
        return toInquiryResult(await readJsonBody(response, "bill inquiry"));
    }

    // POST /v2/payments -> { outcome: SUCCEEDED | REFUSED, ... }
    async function pay({ paymentReference, amountEGP, input } = {}) {
        const reference = requirePaymentReference(paymentReference);
        const meterNumber = extractMeterNumber(input);
        const billAmount = parseEGP(amountEGP);
        if (billAmount.isNegative()) {
            throw new RangeError(`amountEGP must not be negative: ${amountEGP}`);
        }

        const path = PATHS.pay();
        const response = await send(
            "POST",
            path,
            toPaymentRequest({ paymentReference: reference, meterNumber, amountEGP: billAmount })
        );

        assertNotAmbiguousFailure(response, "payment");
        if (response.status === 202) {
            throw new BillerTimeoutError("ElectroCo payment is still processing; outcome unknown");
        }
        if (response.status !== 200) {
            await throwForUnexpectedStatus(response, "payment");
        }
        return toPaymentResult(await readJsonBody(response, "payment"));
    }

    // GET /v2/payments/{payRef} -> same outcome shape as pay.
    // A 404 means the biller has no record (confirmed non-receipt).
    async function queryStatus({ paymentReference } = {}) {
        const reference = requirePaymentReference(paymentReference);
        const path = PATHS.status(reference);
        const response = await send("GET", path);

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
