const crypto = require("node:crypto");

const catalog = require("../catalog");
const { parseEGP } = require("../../domain/money");
const { paymentsError } = require("./errors");

// Parses an EGP amount or throws a 400 INVALID_AMOUNT error (never a 500).
function parseAmountOr400(value) {
    try {
        return parseEGP(value);
    } catch {
        throw paymentsError(400, "INVALID_AMOUNT", `Invalid amount: ${String(value)}`);
    }
}

// Builds the unique human payment reference sent to billers and shown to support.
function generatePaymentReference(now = new Date()) {
    const stamp = now.toISOString().replace(/[-:T]/g, "").slice(0, 8);
    return `PAY-${stamp}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
}

// Resolves the adapter for a resolved service+biller, honoring test adapters.
async function getServiceAdapter(resolved, deps) {
    if (deps.adapters && deps.adapters[resolved.billerCode]) {
        return deps.adapters[resolved.billerCode];
    }
    const { getAdapter } = require("../integrations");
    try {
        return getAdapter(resolved.billerCode);
    } catch {
        // Catalog rows without a deployed adapter are a configuration gap,
        // not an internal error: hard case #8 says a new biller is added in
        // the integrations layer, never by changing payments.
        throw paymentsError(
            502,
            "BILLER_NOT_CONFIGURED",
            `No integration adapter is deployed for biller ${resolved.billerCode}. ` +
            "A developer must add it in src/modules/integrations/ before customers can pay this biller."
        );
    }
}

// Derives biller code for a service via Catalog public reads (DTOs are
// snake_case rows: service.biller_id, biller.biller_code).
async function resolveBillerCode(serviceId) {
    const service = await catalog.getService(serviceId);
    const billerId = service.biller_id || service.billerId;
    const billers = await catalog.listBillers();
    const biller = billers.find(
        (entry) => String(entry.biller_id || entry.billerId) === String(billerId)
    );
    const billerCode = biller ? biller.biller_code || biller.billerCode : null;
    if (!billerCode) {
        throw paymentsError(502, "BILLER_NOT_FOUND", "Biller for service is not active or not found");
    }
    return { service, biller, billerCode, billerId };
}

// Returns the injected pool client, lazily requiring the shared pool.
function poolClient(deps) {
    return (deps && deps.pool) || require("../../db/pool");
}

// Maps adapter/biller errors to API errors (timeout stays internal to pay flow).
function mapAdapterError(error, fallbackCode) {
    const code = error && error.code ? String(error.code) : fallbackCode;

    if (code === "BILLER_REFUSED" || error?.name === "BillerProtocolError") {
        return paymentsError(422, "BILLER_REFUSED", error.message || "Biller refused the request");
    }
    if (/TIMEOUT|UNAVAILABLE|NETWORK/.test(code)) {
        return paymentsError(503, "BILLER_UNAVAILABLE", error.message || "Biller is unavailable");
    }
    return paymentsError(502, code || fallbackCode, error?.message || "Biller request failed");
}

// True when an adapter error means "outcome unknown" (hold must stay).
function isUnknownOutcomeError(error) {
    if (!error) return false;
    if (error.name === "BillerTimeoutError") return true;
    const code = String(error.code || "");
    return /TIMEOUT|UNAVAILABLE|STATUS_PENDING|NETWORK/.test(code);
}

// Derives the biller outcome from an adapter pay/queryStatus result.
function outcomeFromAdapterResult(result) {
    if (!result || typeof result !== "object") return "UNKNOWN";
    if (result.outcome === "SUCCEEDED" || result.outcome === "PAID") return "SUCCEEDED";
    if (result.outcome === "REFUSED") return "REFUSED";
    if (result.outcome === "PENDING" || result.outcome === "PROCESSING") return "UNKNOWN";
    return "UNKNOWN";
}

// Lets inquiry-shaped biller errors (unknown meter etc.) propagate as-is.
function propagateInquiryError(error) {
    return Boolean(error && error.name === "BillerProtocolError" && /inquiry/i.test(error.message || ""));
}

module.exports = {
    parseAmountOr400,
    generatePaymentReference,
    getServiceAdapter,
    resolveBillerCode,
    poolClient,
    mapAdapterError,
    isUnknownOutcomeError,
    outcomeFromAdapterResult,
    propagateInquiryError
};
