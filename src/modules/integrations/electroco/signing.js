const crypto = require("node:crypto");

// ElectroCo v2 request signing (HMAC-SHA256).
// Canonical string: METHOD + "\n" + PATH + "\n" + TIMESTAMP + "\n" + BODY
// Headers: X-Api-Key, X-Timestamp (unix seconds), X-Signature (hex).
// The mock verifies signature + freshness (±300s) on every request.

// Builds the canonical string that gets signed for one request.
function canonicalString({ method, path, timestamp, body = "" }) {
    return `${String(method).toUpperCase()}\n${path}\n${timestamp}\n${body}`;
}

// Computes the hex HMAC-SHA256 signature for one v2 request.
function signRequest({ secret, method, path, timestamp, body = "" }) {
    return crypto
        .createHmac("sha256", secret)
        .update(canonicalString({ method, path, timestamp, body }))
        .digest("hex");
}

// Timing-safe comparison of two hex signatures (length-checked first).
function signaturesMatch(expectedHex, providedHex) {
    if (typeof expectedHex !== "string" || typeof providedHex !== "string") {
        return false;
    }
    const expected = Buffer.from(expectedHex, "utf8");
    const provided = Buffer.from(providedHex, "utf8");
    if (expected.length !== provided.length) {
        return false;
    }
    try {
        return crypto.timingSafeEqual(expected, provided);
    } catch {
        return false;
    }
}

module.exports = { canonicalString, signRequest, signaturesMatch };
