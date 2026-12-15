const { parseEGP, formatEGP } = require("../../../domain/money");

// TopUpNet adapter. Inquiry is local validation only: the customer chooses
// the top-up amount, so there is no remote bill inquiry to call. pay() asks
// the biller to start the top-up; an ACCEPTED reply is only an
// acknowledgement (PENDING here), never a completed payment — the final
// result arrives later (callback handling lands in a later milestone).
// queryStatus() reads the biller-side status for UNKNOWN-payment retries.
// The timeout below bounds each HTTP request itself, never the wait for
// the asynchronous final result, and no retry scheduling lives here.
const EGYPTIAN_MOBILE_PATTERN = /^01[0125]\d{8}$/;

function validatePhoneNumber(input) {
    const phoneNumber = input && typeof input === "object" ? input.phone_number : undefined;

    if (
        phoneNumber === undefined ||
        phoneNumber === null ||
        (typeof phoneNumber === "string" && phoneNumber.trim() === "")
    ) {
        throw new TypeError("phone_number is required");
    }

    if (typeof phoneNumber !== "string" || !EGYPTIAN_MOBILE_PATTERN.test(phoneNumber.trim())) {
        throw new TypeError(`Invalid Egyptian mobile phone number: ${String(phoneNumber)}`);
    }

    return phoneNumber.trim();
}

function validateAmount(options) {
    const amountEGP = options && typeof options === "object" ? options.amountEGP : undefined;

    if (
        amountEGP === undefined ||
        amountEGP === null ||
        (typeof amountEGP === "string" && amountEGP.trim() === "")
    ) {
        throw new TypeError("amountEGP is required");
    }

    // parseEGP rejects non-numeric values and amounts with more than
    // two decimal places, using exact decimal arithmetic (never floats).
    const amount = parseEGP(amountEGP);

    if (amount.lessThanOrEqualTo(0)) {
        throw new RangeError("Top-up amount must be greater than zero");
    }

    return amount;
}

function inquire(input, options) {
    validatePhoneNumber(input);
    const billAmountEGP = validateAmount(options);

    return { billAmountEGP };
}

const DEFAULT_BASE_URL = "http://localhost:4010";
const DEFAULT_TIMEOUT_MS = 10000;

// Typed adapter failure. `code` is the machine-readable contract for the
// Payments module; messages stay generic and never embed biller response
// bodies, headers, or secrets.
class TopUpNetAdapterError extends Error {
    constructor(code, message, statusCode) {
        super(message);
        this.name = "TopUpNetAdapterError";
        this.code = code;
        if (statusCode !== undefined) {
            this.statusCode = statusCode;
        }
    }
}

function httpError(statusCode) {
    return new TopUpNetAdapterError(
        "BILLER_HTTP_ERROR",
        `TopUpNet request failed with HTTP ${statusCode}`,
        statusCode
    );
}

function malformedResponseError(detail) {
    return new TopUpNetAdapterError(
        "BILLER_MALFORMED_RESPONSE",
        `TopUpNet returned a malformed response (${detail})`
    );
}

function isNonEmptyString(value) {
    return typeof value === "string" && value.trim() !== "";
}

function createTopUpNetAdapter({ baseUrl = DEFAULT_BASE_URL, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl } = {}) {
    if (!isNonEmptyString(baseUrl)) {
        throw new TypeError("baseUrl must be a non-empty string");
    }
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new TypeError("timeoutMs must be a positive number");
    }

    const normalizedBaseUrl = baseUrl.trim().replace(/\/+$/, "");
    const doFetch = fetchImpl ?? ((...args) => globalThis.fetch(...args));

    async function requestJson(path, { method, body } = {}) {
        const controller = new AbortController();
        let timer;

        const timeoutPromise = new Promise((_resolve, reject) => {
            timer = setTimeout(() => {
                controller.abort();
                reject(
                    new TopUpNetAdapterError(
                        "BILLER_TIMEOUT",
                        `TopUpNet request timed out after ${timeoutMs}ms`
                    )
                );
            }, timeoutMs);
        });

        const options = { method, signal: controller.signal };
        if (body !== undefined) {
            options.headers = { "Content-Type": "application/json" };
            options.body = JSON.stringify(body);
        }

        let response;
        try {
            response = await Promise.race([doFetch(`${normalizedBaseUrl}${path}`, options), timeoutPromise]);
        } catch (error) {
            if (error instanceof TopUpNetAdapterError) {
                throw error;
            }
            if (error && error.name === "AbortError") {
                throw new TopUpNetAdapterError(
                    "BILLER_TIMEOUT",
                    `TopUpNet request timed out after ${timeoutMs}ms`
                );
            }
            throw new TopUpNetAdapterError("BILLER_NETWORK_ERROR", "TopUpNet request failed due to a network error");
        } finally {
            clearTimeout(timer);
        }

        return response;
    }

    async function parseJsonBody(response) {
        if (!response || typeof response.json !== "function") {
            throw malformedResponseError("missing JSON body");
        }

        try {
            return await response.json();
        } catch {
            throw malformedResponseError("invalid JSON body");
        }
    }

    function isSuccessStatus(statusCode) {
        return typeof statusCode === "number" && statusCode >= 200 && statusCode < 300;
    }

    async function pay({ paymentReference, amountEGP, input } = {}) {
        if (!isNonEmptyString(paymentReference)) {
            throw new TypeError("paymentReference is required");
        }

        const phoneNumber = validatePhoneNumber(input);
        // Bill amount only (never fee-inclusive total), as an exact EGP string.
        const billAmountEGP = formatEGP(validateAmount({ amountEGP }));

        const response = await requestJson("/topups", {
            method: "POST",
            body: {
                paymentReference,
                phone_number: phoneNumber,
                amountEGP: billAmountEGP
            }
        });

        if (!isSuccessStatus(response?.status)) {
            throw httpError(response?.status);
        }

        const payload = await parseJsonBody(response);

        if (payload?.status === "ACCEPTED") {
            if (!isNonEmptyString(payload.billerReference)) {
                throw malformedResponseError("ACCEPTED without billerReference");
            }
            return { outcome: "PENDING", billerReference: payload.billerReference };
        }

        if (payload?.status === "REFUSED") {
            if (!isNonEmptyString(payload.reason)) {
                throw malformedResponseError("REFUSED without reason");
            }
            return { outcome: "REFUSED", reason: payload.reason };
        }

        throw malformedResponseError(`unexpected status ${String(payload?.status)}`);
    }

    // billerReference is part of the shared adapter contract; the mock
    // status endpoint is keyed by paymentReference, so it is accepted for
    // compatibility and not sent. A 404 is never mapped to REFUSED: only a
    // confirmed refusal may release held funds (Payments decides that).
    async function queryStatus({ paymentReference } = {}) {
        if (!isNonEmptyString(paymentReference)) {
            throw new TypeError("paymentReference is required");
        }

        const response = await requestJson(`/topups/${encodeURIComponent(paymentReference)}/status`, {
            method: "GET"
        });

        if (response?.status === 404) {
            throw new TopUpNetAdapterError(
                "BILLER_NOT_FOUND",
                `TopUpNet transaction not found for paymentReference ${paymentReference}`
            );
        }

        if (!isSuccessStatus(response?.status)) {
            throw httpError(response?.status);
        }

        const payload = await parseJsonBody(response);

        if (payload?.status === "PENDING" || payload?.status === "SUCCEEDED") {
            if (!isNonEmptyString(payload.billerReference)) {
                throw malformedResponseError(`${payload.status} without billerReference`);
            }
            return { outcome: payload.status, billerReference: payload.billerReference };
        }

        if (payload?.status === "REFUSED") {
            if (!isNonEmptyString(payload.billerReference)) {
                throw malformedResponseError("REFUSED without billerReference");
            }
            const result = { outcome: "REFUSED", billerReference: payload.billerReference };
            if (isNonEmptyString(payload.reason)) {
                result.reason = payload.reason;
            }
            return result;
        }

        throw malformedResponseError(`unexpected status ${String(payload?.status)}`);
    }

    return { inquire, pay, queryStatus };
}

module.exports = { createTopUpNetAdapter, TopUpNetAdapterError };
