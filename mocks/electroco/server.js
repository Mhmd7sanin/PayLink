const http = require("node:http");

// ElectroCo v1 mock biller (REST/JSON). Standalone server with no
// dependencies on the PayLink application or database: fixture bills
// and completed payments live in memory only.
// Run standalone: node mocks/electroco/server.js (PORT, ELECTROCO_MOCK_MODE).

// Default fixture bills: meter number -> amount owed, EGP decimal string.
const DEFAULT_FIXTURES = Object.freeze({
    "123456789": "350.00",
    "987654321": "125.50",
    "555000111": "75.25"
});

const SUPPORTED_MODES = ["normal", "delay", "refuse", "http500", "malformed"];

// Sends a JSON response body with the given status code.
function sendJson(res, statusCode, body) {
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload)
    });
    res.end(payload);
}

// Sends an error response in the project envelope: { error: { code, message } }.
function sendError(res, statusCode, code, message) {
    sendJson(res, statusCode, { error: { code, message } });
}

// Parses an EGP decimal string into integer piasters (cents), or null when
// the value is not a non-negative amount with at most two decimal places.
// String arithmetic only: no floating-point ever touches money.
function amountToCents(value) {
    if (typeof value !== "string" || !/^\d+(\.\d{1,2})?$/.test(value)) {
        return null;
    }
    const [whole, fraction = ""] = value.split(".");
    return BigInt(whole) * 100n + BigInt((fraction + "00").slice(0, 2));
}

// Formats integer piasters (cents) as an EGP decimal string with two places.
function centsToAmount(cents) {
    return `${cents / 100n}.${String(cents % 100n).padStart(2, "0")}`;
}

// Reads and JSON-parses a request body. Resolves null on invalid JSON.
function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch {
                resolve(null);
            }
        });
        req.on("error", reject);
    });
}

// Builds the ElectroCo mock as an unstarted http.Server.
// options.mode      failure mode: normal | delay | refuse | http500 | malformed
// options.delayMs   delay before a delayed payment settles (default 12000)
// options.fixtures  meter number -> EGP decimal string (defaults above)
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

    // Fixture amounts pre-converted to piasters for exact comparison.
    const fixtureCents = new Map();
    for (const [meterNumber, amountEGP] of Object.entries(fixtures)) {
        const cents = amountToCents(amountEGP);
        if (cents === null) {
            throw new TypeError(`Invalid fixture amount for meter ${meterNumber}: ${amountEGP}`);
        }
        fixtureCents.set(meterNumber, cents);
    }

    // Payment attempts by paymentReference:
    // { meterNumber, amountCents, responseBody, settled } — the dedupe
    // record. In delay mode a record starts unsettled (PROCESSING) and
    // settles to its final responseBody once the delay elapses.
    const payments = new Map();
    let billerSequence = 0;

    // Outstanding delay timers, cleared when the server closes.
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

    // Builds the final payment response body for a validated payment:
    // PAID with a fresh billerReference, or REFUSED with its reason.
    // In refuse mode every payment is refused with BILLER_REFUSED.
    function buildPaymentResult(paymentReference, meterNumber, amountCents) {
        if (mode === "refuse") {
            return {
                paymentReference,
                meterNumber,
                amountEGP: centsToAmount(amountCents),
                status: "REFUSED",
                reason: "BILLER_REFUSED"
            };
        }
        const fixtureAmountCents = fixtureCents.get(meterNumber);
        if (fixtureAmountCents === undefined) {
            return {
                paymentReference,
                meterNumber,
                amountEGP: centsToAmount(amountCents),
                status: "REFUSED",
                reason: "METER_NOT_FOUND"
            };
        }
        if (fixtureAmountCents !== amountCents) {
            return {
                paymentReference,
                meterNumber,
                amountEGP: centsToAmount(amountCents),
                status: "REFUSED",
                reason: "AMOUNT_MISMATCH"
            };
        }
        billerSequence += 1;
        return {
            paymentReference,
            meterNumber,
            amountEGP: centsToAmount(amountCents),
            status: "PAID",
            billerReference: `EC-${String(billerSequence).padStart(6, "0")}`
        };
    }

    // Builds the body for a payment that is still processing (delay mode).
    function processingBody(paymentReference, meterNumber, amountCents) {
        return {
            paymentReference,
            meterNumber,
            amountEGP: centsToAmount(amountCents),
            status: "PROCESSING"
        };
    }

    // Handles GET /bills/:meterNumber — bill inquiry by meter number.
    function handleInquiry(res, meterNumber) {
        if (mode === "malformed") {
            return sendMalformed(res);
        }
        const cents = fixtureCents.get(meterNumber);
        if (cents === undefined) {
            return sendError(res, 404, "METER_NOT_FOUND", `No bill found for meter ${meterNumber}`);
        }
        return sendJson(res, 200, { meterNumber, amountEGP: centsToAmount(cents) });
    }

    // Handles POST /payments — pay a bill. Validates meter and amount,
    // dedupes by paymentReference, and stores the outcome for re-query.
    async function handlePayment(req, res) {
        const body = await readJsonBody(req);
        if (body === null || typeof body !== "object" || Array.isArray(body)) {
            return sendError(res, 400, "VALIDATION_ERROR", "Request body must be a JSON object");
        }
        const { paymentReference, meterNumber, amountEGP } = body;
        if (typeof paymentReference !== "string" || paymentReference.trim() === "") {
            return sendError(res, 400, "VALIDATION_ERROR", "paymentReference must be a non-empty string");
        }
        if (typeof meterNumber !== "string" || meterNumber.trim() === "") {
            return sendError(res, 400, "VALIDATION_ERROR", "meterNumber must be a non-empty string");
        }
        const amountCents = amountToCents(amountEGP);
        if (amountCents === null) {
            return sendError(
                res,
                400,
                "VALIDATION_ERROR",
                "amountEGP must be a decimal string with at most two decimal places"
            );
        }

        const existing = payments.get(paymentReference);
        if (existing) {
            if (existing.meterNumber !== meterNumber || existing.amountCents !== amountCents) {
                return sendError(
                    res,
                    409,
                    "PAYMENT_REFERENCE_CONFLICT",
                    `paymentReference ${paymentReference} was already used with different payment data`
                );
            }
            if (!existing.settled) {
                return sendJson(
                    res,
                    202,
                    processingBody(paymentReference, existing.meterNumber, existing.amountCents)
                );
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
            // Record the payment first, settle it after the delay, and
            // only then respond — so a client timeout never loses it and
            // duplicates (handled above) never execute it twice.
            const record = { meterNumber, amountCents, responseBody: null, settled: false };
            payments.set(paymentReference, record);
            const timer = setTimeout(() => {
                timers.delete(timer);
                record.responseBody = buildPaymentResult(paymentReference, meterNumber, amountCents);
                record.settled = true;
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

        const responseBody = buildPaymentResult(paymentReference, meterNumber, amountCents);
        payments.set(paymentReference, { meterNumber, amountCents, responseBody, settled: true });
        return sendJson(res, 200, responseBody);
    }

    // Handles GET /payments/:paymentReference — stored payment lookup.
    function handlePaymentLookup(res, paymentReference) {
        if (mode === "malformed") {
            return sendMalformed(res);
        }
        if (mode === "http500") {
            return sendServerError(res);
        }
        const existing = payments.get(paymentReference);
        if (existing && !existing.settled) {
            return sendJson(
                res,
                202,
                processingBody(paymentReference, existing.meterNumber, existing.amountCents)
            );
        }
        if (!existing) {
            return sendError(
                res,
                404,
                "PAYMENT_NOT_FOUND",
                `No payment recorded for reference ${paymentReference}`
            );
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
                return sendJson(res, 200, { status: "ok", service: "ElectroCo (mock)" });
            }
            if (req.method === "GET" && segments.length === 2 && segments[0] === "bills") {
                return handleInquiry(res, segments[1]);
            }
            if (req.method === "POST" && segments.length === 1 && segments[0] === "payments") {
                return await handlePayment(req, res);
            }
            if (req.method === "GET" && segments.length === 2 && segments[0] === "payments") {
                return handlePaymentLookup(res, segments[1]);
            }
            return sendError(res, 404, "NOT_FOUND", `No route for ${req.method} ${pathname}`);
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

// Standalone execution: PORT and ELECTROCO_MOCK_MODE from the environment.
if (require.main === module) {
    const port = Number(process.env.PORT) || 9101;
    const mode = process.env.ELECTROCO_MOCK_MODE || "normal";
    const server = createElectroCoMock({ mode });
    server.listen(port, () => {
        console.log(`ElectroCo mock (${mode} mode) listening on port ${port}`);
    });
}

module.exports = { createElectroCoMock, DEFAULT_FIXTURES };
