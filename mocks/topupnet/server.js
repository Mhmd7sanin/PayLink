const express = require("express");

const { parseEGP, formatEGP } = require("../../src/domain/money");
const { createSettlementBatches, settlementOptionsFromEnv } = require("../support/settlement-batch");

// TopUpNet mock biller server (project-defined simulation, not a real
// TopUpNet API). One small Express app per biller, with a failure-mode
// knob selected via the factory `mode` option (or TOPUPNET_MOCK_MODE env
// when run standalone). GET /topups/:paymentReference/status exists only
// in this mock, to support the shared adapter queryStatus() contract in
// tests; no official TopUpNet status endpoint is claimed.
//
// Requiring this file does not start a server; tests use the factory:
//   const { createTopUpNetMockApp } = require("./server");
//   const app = createTopUpNetMockApp({ mode, callbackUrl, secret, fetchImpl });

const MOCK_MODES = Object.freeze([
    "accepted-success",
    "accepted-failed",
    "delayed-callback",
    "duplicate-callback",
    "missing-callback",
    "refused-immediately"
]);

const FAILED_REASON = "TopUpNet rejected the top-up";
const REFUSED_REASON = "TopUpNet refused the top-up";

function sendError(res, statusCode, code, message) {
    return res.status(statusCode).json({ error: { code, message } });
}

function createTopUpNetMockApp({
    mode = "accepted-success",
    callbackUrl,
    secret,
    callbackDelayMs = 100,
    delayedCallbackMs = 5000,
    fetchImpl,
    settlement: settlementOptions = {}
} = {}) {
    if (!MOCK_MODES.includes(mode)) {
        throw new Error(`Unknown TopUpNet mock mode: ${mode}`);
    }

    const doFetch = fetchImpl ?? ((...args) => globalThis.fetch(...args));
    const transactions = new Map();
    let sequence = 0;

    // Every N settled top-ups the mock sends its settlement file.
    const settlement = createSettlementBatches({
        billerCode: "TOPUPNET",
        ...settlementOptionsFromEnv(),
        ...settlementOptions
    });

    async function sendCallback(payload) {
        if (!callbackUrl) {
            return;
        }

        const headers = { "Content-Type": "application/json" };
        if (secret) {
            headers["X-TopUpNet-Secret"] = secret;
        }

        try {
            await doFetch(callbackUrl, {
                method: "POST",
                headers,
                body: JSON.stringify(payload)
            });
        } catch (error) {
            console.error(
                `TopUpNet mock callback failed for ${payload.paymentReference}: ${error.message}`
            );
        }
    }

    function scheduleFinalCallback(txn, result, reason, delayMs, duplicate) {
        txn.callbackScheduled = true;

        setTimeout(async () => {
            txn.finalResult = result;
            txn.status = result === "SUCCESS" ? "SUCCEEDED" : "REFUSED";
            if (result === "SUCCESS") {
                settlement.recordPayment({
                    paymentReference: txn.paymentReference,
                    billerReference: txn.billerReference,
                    amountEGP: txn.amountEGP
                });
            }

            const payload = {
                paymentReference: txn.paymentReference,
                billerReference: txn.billerReference,
                result,
                externalEventId: txn.externalEventId,
                reason: reason ?? null
            };

            await sendCallback(payload);

            if (duplicate) {
                await sendCallback(payload);
            }
        }, delayMs);
    }

    const app = express();
    app.use(express.json());

    app.get("/health", (req, res) => {
        res.json({ status: "ok", service: "TopUpNet Mock" });
    });

    app.post("/topups", (req, res) => {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const { paymentReference, phone_number: phoneNumber, amountEGP } = body;

        if (typeof paymentReference !== "string" || paymentReference.trim() === "") {
            return sendError(res, 400, "VALIDATION_ERROR", "paymentReference is required");
        }

        if (typeof phoneNumber !== "string" || phoneNumber.trim() === "") {
            return sendError(res, 400, "VALIDATION_ERROR", "phone_number is required");
        }

        if (amountEGP === undefined || amountEGP === null || amountEGP === "") {
            return sendError(res, 400, "VALIDATION_ERROR", "amountEGP is required");
        }

        let normalizedAmount;
        try {
            normalizedAmount = formatEGP(parseEGP(amountEGP));
        } catch {
            return sendError(res, 400, "VALIDATION_ERROR", `Invalid amountEGP: ${String(amountEGP)}`);
        }

        // Idempotency: the check-and-insert below contains no await, so
        // concurrent duplicate POSTs cannot create a second transaction.
        const existing = transactions.get(paymentReference);
        if (existing) {
            if (existing.phone_number !== phoneNumber || existing.amountEGP !== normalizedAmount) {
                return sendError(
                    res,
                    409,
                    "PAYMENT_REFERENCE_CONFLICT",
                    `paymentReference ${paymentReference} was already used with a different payload`
                );
            }
            return res.status(existing.initialStatusCode).json(existing.initialResponse);
        }

        sequence += 1;
        const billerReference = `TN-${String(sequence).padStart(6, "0")}`;

        const refusedImmediately = mode === "refused-immediately";
        const initialResponse = refusedImmediately
            ? { paymentReference, billerReference, status: "REFUSED", reason: REFUSED_REASON }
            : { paymentReference, billerReference, status: "ACCEPTED" };

        const txn = {
            paymentReference,
            phone_number: phoneNumber,
            amountEGP: normalizedAmount,
            billerReference,
            externalEventId: `TN-CB-${paymentReference}-1`,
            status: refusedImmediately ? "REFUSED" : "PENDING",
            finalResult: refusedImmediately ? "FAILED" : null,
            callbackScheduled: false,
            initialStatusCode: refusedImmediately ? 200 : 202,
            initialResponse
        };
        transactions.set(paymentReference, txn);

        if (mode === "accepted-success") {
            scheduleFinalCallback(txn, "SUCCESS", null, callbackDelayMs, false);
        } else if (mode === "accepted-failed") {
            scheduleFinalCallback(txn, "FAILED", FAILED_REASON, callbackDelayMs, false);
        } else if (mode === "delayed-callback") {
            scheduleFinalCallback(txn, "SUCCESS", null, delayedCallbackMs, false);
        } else if (mode === "duplicate-callback") {
            scheduleFinalCallback(txn, "SUCCESS", null, callbackDelayMs, true);
        }

        return res.status(txn.initialStatusCode).json(txn.initialResponse);
    });

    // Mock-only extension (not an official TopUpNet endpoint): lets tests
    // exercise the shared adapter queryStatus() retry flow.
    app.get("/topups/:paymentReference/status", (req, res) => {
        const txn = transactions.get(req.params.paymentReference);

        if (!txn) {
            return sendError(
                res,
                404,
                "NOT_FOUND",
                `Unknown paymentReference: ${req.params.paymentReference}`
            );
        }

        return res.json({
            paymentReference: txn.paymentReference,
            billerReference: txn.billerReference,
            status: txn.status
        });
    });

    app.use((req, res) => {
        return sendError(res, 404, "NOT_FOUND", "Not found");
    });

    app.use((error, req, res, next) => {
        void next; // 4-argument signature marks this as the error handler

        const statusCode =
            typeof error?.status === "number"
                ? error.status
                : typeof error?.statusCode === "number"
                  ? error.statusCode
                  : 500;

        if (statusCode === 400) {
            return sendError(res, 400, "VALIDATION_ERROR", "Request body must be valid JSON");
        }

        console.error("TopUpNet mock unhandled error:", error);
        return sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
    });

    return app;
}

function parseOptionalNonNegativeInteger(value) {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

if (require.main === module) {
    const port = Number(process.env.TOPUPNET_MOCK_PORT) || 4010;
    const mode = process.env.TOPUPNET_MOCK_MODE || "accepted-success";

    const app = createTopUpNetMockApp({
        mode,
        callbackUrl: process.env.PAYLINK_CALLBACK_URL || "http://localhost:3000/callbacks/top-up-net",
        secret: process.env.TOPUPNET_SECRET,
        callbackDelayMs: parseOptionalNonNegativeInteger(process.env.TOPUPNET_CALLBACK_DELAY_MS),
        delayedCallbackMs: parseOptionalNonNegativeInteger(process.env.TOPUPNET_DELAYED_CALLBACK_MS)
    });

    app.listen(port, "0.0.0.0", () => {
        console.log(`TopUpNet mock listening on port ${port} (mode: ${mode})`);
    });
}

module.exports = { createTopUpNetMockApp, MOCK_MODES };
