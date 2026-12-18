const http = require("node:http");
const { createSettlementBatches, settlementOptionsFromEnv } = require("../support/settlement-batch");
const crypto = require("node:crypto");

// ElectroCo v2 mock biller (REST/JSON, signed). Standalone server with no
// dependencies on the PayLink application or database: fixture bills and
// completed payments live in memory only.
// Run standalone: node mocks/electroco/server.js
// (PORT, ELECTROCO_MOCK_MODE, ELECTROCO_API_KEY, ELECTROCO_SIGNING_SECRET).
//
// v2 wire contract:
//   Headers (every request): X-Api-Key, X-Timestamp (unix seconds),
//     X-Signature = hex HMAC-SHA256(secret, METHOD\nPATH\nTIMESTAMP\nBODY)
//   GET  /v2/bills/{meterId}        -> { meterId, amountPiasters }
//   POST /v2/payments { payRef, meterId, amountPiasters }
//     -> { payRef, meterId, amountPiasters, state: SETTLED|REJECTED, txRef?, reason? }
//   GET  /v2/payments/{payRef}      -> same shape; 202 while processing
// Amounts are integer piasters (1 EGP = 100). Idempotent on payRef.

const DEFAULT_FIXTURES = Object.freeze({
    "123456789": 35000,
    "987654321": 12550,
    "555000111": 7525
});

const SUPPORTED_MODES = ["normal", "delay", "refuse", "http500", "malformed"];
const SIGNATURE_WINDOW_SECONDS = 300;

// Sends a JSON response body with the given status code.
function sendJson(res, statusCode, body) {
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload)
    });
    res.end(payload);
}

// Sends an error response in the v2 envelope: { error: { code, message } }.
function sendError(res, statusCode, code, message) {
    sendJson(res, statusCode, { error: { code, message } });
}

// Reads the full raw request body as a utf8 string (needed for signing).
function readRawBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        req.on("error", reject);
    });
}

// Computes the expected hex HMAC-SHA256 signature for one request.
function expectedSignature({ secret, method, path, timestamp, body }) {
    return crypto
        .createHmac("sha256", secret)
        .update(`${method.toUpperCase()}\n${path}\n${timestamp}\n${body}`)
        .digest("hex");
}

// Timing-safe signature comparison (length-checked first).
function signaturesMatch(expectedHex, providedHex) {
    if (typeof providedHex !== "string") return false;
    const expected = Buffer.from(expectedHex, "utf8");
    const provided = Buffer.from(providedHex, "utf8");
    if (expected.length !== provided.length) return false;
    try {
        return crypto.timingSafeEqual(expected, provided);
    } catch {
        return false;
    }
}

// Verifies api key, timestamp freshness, and signature. Returns an error
// {status, code, message} or null when the request is authentic.
function verifyRequest({ req, method, path, rawBody, apiKey, secret, nowSeconds }) {
    const providedKey = req.headers["x-api-key"];
    const timestamp = req.headers["x-timestamp"];
    const signature = req.headers["x-signature"];

    if (providedKey !== apiKey) {
        return { status: 401, code: "UNAUTHORIZED", message: "Invalid API key" };
    }
    const ts = Number(timestamp);
    if (!timestamp || !Number.isInteger(ts) || Math.abs(nowSeconds() - ts) > SIGNATURE_WINDOW_SECONDS) {
        return { status: 401, code: "STALE_REQUEST", message: "Request timestamp is missing or stale" };
    }
    const expected = expectedSignature({ secret, method, path, timestamp: String(timestamp), body: rawBody });
    if (!signaturesMatch(expected, signature)) {
        return { status: 401, code: "BAD_SIGNATURE", message: "Request signature is invalid" };
    }
    return null;
}

// Builds the ElectroCo v2 mock as an unstarted http.Server.
// options.mode          failure mode: normal | delay | refuse | http500 | malformed
// options.delayMs       delay before a delayed payment settles (default 12000)
// options.fixtures      meterId -> amount in piasters (defaults above)
// options.apiKey        required X-Api-Key value (default "paylink-dev")
// options.signingSecret HMAC secret (default "electroco-dev-secret")
// options.nowSeconds    clock override for tests (default: real time)
function createElectroCoMock(options = {}) {
    const mode = options.mode || "normal";
    if (!SUPPORTED_MODES.includes(mode)) {
        throw new TypeError(
            `Unsupported ElectroCo mock mode: ${mode} (supported: ${SUPPORTED_MODES.join(", ")})`
        );
    }
    const delayMs = options.delayMs === undefined ? 12000 : options.delayMs;
    if (typeof delayMs !== "number" || !Number.isFinite(delayMs) || delayMs < 0) {
        throw new TypeError("delayMs must be a non-negative number");
    }
    const fixtures = options.fixtures || DEFAULT_FIXTURES;
    const apiKey = options.apiKey || "paylink-dev";
    const signingSecret = options.signingSecret || "electroco-dev-secret";
    const nowSeconds = typeof options.nowSeconds === "function"
        ? options.nowSeconds
        : () => Math.floor(Date.now() / 1000);

    // Every N settled payments the mock sends its settlement file (the real
    // event), so reconciliation can be tested without hand-written JSON.
    const settlement = createSettlementBatches({
        billerCode: "ELECTROCO",
        ...settlementOptionsFromEnv(),
        ...(options.settlement || {})
    });

    // Fixture amounts validated as non-negative safe-integer piasters.
    const fixturePiasters = new Map();
    for (const [meterId, amountPiasters] of Object.entries(fixtures)) {
        if (!Number.isSafeInteger(amountPiasters) || amountPiasters < 0) {
            throw new TypeError(`Invalid fixture amountPiasters for meter ${meterId}: ${amountPiasters}`);
        }
        fixturePiasters.set(meterId, amountPiasters);
    }

    // Payment attempts by payRef: { meterId, amountPiasters, responseBody, settled }
    const payments = new Map();
    let billerSequence = 0;
    const timers = new Set();

    // Sends a syntactically invalid JSON body (malformed mode).
    function sendMalformed(res) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{invalid-json");
    }

    // Sends the mock's HTTP 500 failure response (http500 mode).
    function sendServerError(res) {
        return sendError(res, 500, "INTERNAL_ERROR", "ElectroCo mock simulated server error (http500 mode)");
    }

    // Builds the final v2 payment response body for a validated payment.
    function buildPaymentResult(payRef, meterId, amountPiasters) {
        if (mode === "refuse") {
            return { payRef, meterId, amountPiasters, state: "REJECTED", reason: "BILLER_REFUSED" };
        }
        const fixtureAmount = fixturePiasters.get(meterId);
        if (fixtureAmount === undefined) {
            return { payRef, meterId, amountPiasters, state: "REJECTED", reason: "METER_NOT_FOUND" };
        }
        if (fixtureAmount !== amountPiasters) {
            return { payRef, meterId, amountPiasters, state: "REJECTED", reason: "AMOUNT_MISMATCH" };
        }
        billerSequence += 1;
        return {
            payRef,
            meterId,
            amountPiasters,
            state: "SETTLED",
            txRef: `EC-${String(billerSequence).padStart(6, "0")}`
        };
    }

    // Feeds a settled (money taken) result to the settlement simulator.
    function recordSettledPayment(payRef, responseBody) {
        if (responseBody && responseBody.state === "SETTLED") {
            settlement.recordPayment({
                paymentReference: payRef,
                billerReference: responseBody.txRef,
                amountEGP: (responseBody.amountPiasters / 100).toFixed(2)
            });
        }
    }

    // Builds the body for a payment that is still processing (delay mode).
    function processingBody(payRef, meterId, amountPiasters) {
        return { payRef, meterId, amountPiasters, state: "PROCESSING" };
    }

    // Handles GET /v2/bills/:meterId — bill inquiry by meter id.
    function handleInquiry(res, meterId) {
        if (mode === "malformed") {
            return sendMalformed(res);
        }
        const amountPiasters = fixturePiasters.get(meterId);
        if (amountPiasters === undefined) {
            return sendError(res, 404, "METER_NOT_FOUND", `No bill found for meter ${meterId}`);
        }
        return sendJson(res, 200, { meterId, amountPiasters });
    }

    // Handles POST /v2/payments — pay a bill. Validates, dedupes by payRef.
    async function handlePayment(req, res, rawBody) {
        let body;
        try {
            body = JSON.parse(rawBody);
        } catch {
            body = null;
        }
        if (body === null || typeof body !== "object" || Array.isArray(body)) {
            return sendError(res, 400, "VALIDATION_ERROR", "Request body must be a JSON object");
        }
        const { payRef, meterId, amountPiasters } = body;
        if (typeof payRef !== "string" || payRef.trim() === "") {
            return sendError(res, 400, "VALIDATION_ERROR", "payRef must be a non-empty string");
        }
        if (typeof meterId !== "string" || meterId.trim() === "") {
            return sendError(res, 400, "VALIDATION_ERROR", "meterId must be a non-empty string");
        }
        if (!Number.isSafeInteger(amountPiasters) || amountPiasters < 0) {
            return sendError(res, 400, "VALIDATION_ERROR", "amountPiasters must be a non-negative integer");
        }

        const existing = payments.get(payRef);
        if (existing) {
            if (existing.meterId !== meterId || existing.amountPiasters !== amountPiasters) {
                return sendError(
                    res,
                    409,
                    "PAYMENT_REFERENCE_CONFLICT",
                    `payRef ${payRef} was already used with different payment data`
                );
            }
            if (!existing.settled) {
                return sendJson(res, 202, processingBody(payRef, existing.meterId, existing.amountPiasters));
            }
            return sendJson(res, 200, existing.responseBody);
        }

        if (mode === "http500") {
            return sendServerError(res);
        }
        if (mode === "malformed") {
            return sendMalformed(res);
        }

        if (mode === "delay") {
            const record = { meterId, amountPiasters, responseBody: null, settled: false };
            payments.set(payRef, record);
            const timer = setTimeout(() => {
                timers.delete(timer);
                record.responseBody = buildPaymentResult(payRef, meterId, amountPiasters);
                record.settled = true;
                recordSettledPayment(payRef, record.responseBody);
                if (!res.destroyed && !res.writableEnded) {
                    try {
                        sendJson(res, 200, record.responseBody);
                    } catch {
                        // Client already went away; the stored result stands.
                    }
                }
            }, delayMs);
            timers.add(timer);
            timer.unref();
            return undefined;
        }

        const responseBody = buildPaymentResult(payRef, meterId, amountPiasters);
        payments.set(payRef, { meterId, amountPiasters, responseBody, settled: true });
        recordSettledPayment(payRef, responseBody);
        return sendJson(res, 200, responseBody);
    }

    // Handles GET /v2/payments/:payRef — stored payment lookup.
    function handlePaymentLookup(res, payRef) {
        if (mode === "malformed") {
            return sendMalformed(res);
        }
        if (mode === "http500") {
            return sendServerError(res);
        }
        const existing = payments.get(payRef);
        if (existing && !existing.settled) {
            return sendJson(res, 202, processingBody(payRef, existing.meterId, existing.amountPiasters));
        }
        if (!existing) {
            return sendError(res, 404, "PAYMENT_NOT_FOUND", `No payment recorded for reference ${payRef}`);
        }
        return sendJson(res, 200, existing.responseBody);
    }

    const server = http.createServer(async (req, res) => {
        try {
            const { pathname } = new URL(req.url, "http://localhost");
            let segments;
            try {
                segments = pathname.split("/").filter(Boolean).map(decodeURIComponent);
            } catch {
                return sendError(res, 400, "VALIDATION_ERROR", "Path contains malformed percent-encoding");
            }

            if (req.method === "GET" && segments.length === 1 && segments[0] === "health") {
                return sendJson(res, 200, { status: "ok", service: "ElectroCo (mock v2)" });
            }

            const isV2Route =
                (req.method === "GET" && segments.length === 3 && segments[0] === "v2" && segments[1] === "bills") ||
                (req.method === "POST" && segments.length === 2 && segments[0] === "v2" && segments[1] === "payments") ||
                (req.method === "GET" && segments.length === 3 && segments[0] === "v2" && segments[1] === "payments");

            if (!isV2Route) {
                return sendError(res, 404, "NOT_FOUND", `No route for ${req.method} ${pathname}`);
            }

            const rawBody = req.method === "POST" ? await readRawBody(req) : "";
            const authError = verifyRequest({
                req,
                method: req.method,
                path: pathname,
                rawBody,
                apiKey,
                secret: signingSecret,
                nowSeconds
            });
            if (authError) {
                return sendError(res, authError.status, authError.code, authError.message);
            }

            if (req.method === "GET" && segments[1] === "bills") {
                return handleInquiry(res, segments[2]);
            }
            if (req.method === "POST") {
                return await handlePayment(req, res, rawBody);
            }
            return handlePaymentLookup(res, segments[2]);
        } catch {
            if (!res.headersSent) {
                return sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
            }
            return undefined;
        }
    });

    // No delay timer may outlive the server (tests close servers promptly).
    server.on("close", () => {
        for (const timer of timers) {
            clearTimeout(timer);
        }
        timers.clear();
    });

    return server;
}

// Standalone execution: PORT, ELECTROCO_MOCK_MODE, ELECTROCO_API_KEY,
// ELECTROCO_SIGNING_SECRET from the environment.
if (require.main === module) {
    const port = Number(process.env.PORT) || 9101;
    const mode = process.env.ELECTROCO_MOCK_MODE || "normal";
    const server = createElectroCoMock({
        mode,
        apiKey: process.env.ELECTROCO_API_KEY || "paylink-dev",
        signingSecret: process.env.ELECTROCO_SIGNING_SECRET || "electroco-dev-secret"
    });
    server.listen(port, () => {
        console.log(`ElectroCo v2 mock (${mode} mode) listening on port ${port}`);
    });
}

module.exports = { createElectroCoMock, DEFAULT_FIXTURES };
