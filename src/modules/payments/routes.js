const express = require("express");
const config = require("../../config");
const { requireAuth, HttpError } = require("../accounts");
const service = require("./payments.service");
const { parseTopUpNetCallback, verifyTopUpNetSecret } = require("../integrations/topupnet/callback");

// Wraps an async handler so rejected promises reach the error middleware.
function route(handler) {
    return async (req, res, next) => {
        try {
            await handler(req, res);
        } catch (error) {
            next(error);
        }
    };
}

// Sends a payBill result with its mapped HTTP status (200 replay/failed,
// 201 created+completed, 202 unknown).
function sendPayResult(res, result) {
    res.status(result.statusCode || 200).json(result.payment);
}

// Builds the payments router. Dependencies are injectable for tests:
// adapters, pool, and now. Fraud evaluation always goes through the
// payments-facing adapter (fraud.stub.js) to the real Fraud service.
function createPaymentsRouter(deps = {}) {
    const router = express.Router();

    // GET /payable-services — services that are ready to be paid (adapter +
    // fee rule + active catalog rows), so the Pay page lists only those.
    router.get(
        "/payable-services",
        requireAuth("CUSTOMER", "AGENT"),
        route(async (req, res) => {
            res.json(await service.listPayableServices(deps));
        })
    );

    // POST /inquiries — bill inquiry with amount, fee and total.
    router.post(
        "/inquiries",
        requireAuth("CUSTOMER", "AGENT"),
        route(async (req, res) => {
            const { serviceId, input, amountEGP } = req.body || {};
            const customerAccountId =
                req.auth.role === "AGENT" ? req.body?.customerAccountId : req.auth.accountId;

            if (!customerAccountId) {
                throw new HttpError(400, "VALIDATION_ERROR", "customerAccountId is required for agent inquiries");
            }

            const result = await service.createInquiry(
                { customerAccountId, serviceId, input: input || {}, amountEGP },
                deps
            );
            res.status(201).json(result);
        })
    );

    // POST /payments — pay from wallet (Idempotency-Key required).
    router.post(
        "/payments",
        requireAuth("CUSTOMER", "AGENT"),
        route(async (req, res) => {
            const { inquiryId, agentAccountId } = req.body || {};

            const result = await service.payBill(
                {
                    customerAccountId: req.auth.role === "AGENT" ? req.body?.customerAccountId : req.auth.accountId,
                    agentAccountId: req.auth.role === "AGENT" ? req.auth.accountId : agentAccountId || null,
                    inquiryId,
                    idempotencyKey: req.get("Idempotency-Key")
                },
                deps
            );

            sendPayResult(res, result);
        })
    );

    // GET /payments — my payments (own customer/agent payments, newest first).
    router.get(
        "/payments",
        requireAuth(),
        route(async (req, res) => {
            res.json(await service.listMyPayments(req.auth.accountId, deps));
        })
    );

    // GET /payments/{paymentReference} — lookup one payment (owner or support/admin).
    router.get(
        "/payments/:paymentReference",
        requireAuth(),
        route(async (req, res) => {
            const payment = await service.getPaymentByReference(req.params.paymentReference, deps);
            assertCanView(req, payment);
            res.json(payment);
        })
    );

    // GET /payments/{paymentReference}/history — payment + state events
    // (owner customer/agent for their own timeline; support/admin for any).
    router.get(
        "/payments/:paymentReference/history",
        requireAuth(),
        route(async (req, res) => {
            const history = await service.getPaymentHistory(req.params.paymentReference, deps);
            assertCanView(req, history.payment);
            res.json(history);
        })
    );

    // GET /admin/customers/{accountId}/payments — customer payment history (support/admin).
    router.get(
        "/admin/customers/:accountId/payments",
        requireAuth("SUPPORT_EMPLOYEE", "ADMIN"),
        route(async (req, res) => {
            res.json(await service.listPaymentsByCustomer(req.params.accountId, deps));
        })
    );

    // GET /admin/payments/{paymentReference}/audit — audit trail (support/admin).
    router.get(
        "/admin/payments/:paymentReference/audit",
        requireAuth("SUPPORT_EMPLOYEE", "ADMIN"),
        route(async (req, res) => {
            res.json(await service.getPaymentAudit(req.params.paymentReference, deps));
        })
    );

    // POST /callbacks/top-up-net — async biller callback (secret-checked, deduped).
    router.post(
        "/callbacks/top-up-net",
        route(async (req, res) => {
            const secret = deps.topUpNetSecret ?? config.topupnet.secret;
            const provided = req.get("X-TopUpNet-Secret");

            if (!verifyTopUpNetSecret(provided, secret)) {
                throw new HttpError(401, "UNAUTHORIZED", "Invalid TopUpNet callback secret");
            }

            let parsed;
            try {
                parsed = parseTopUpNetCallback(req.body || {});
            } catch (error) {
                throw new HttpError(400, error.code || "MALFORMED_CALLBACK", error.message);
            }

            const payment = await service.handleBillerResult(
                {
                    paymentReference: parsed.paymentReference,
                    outcome: parsed.outcome,
                    reason: parsed.reason,
                    billerReference: parsed.billerReference,
                    externalEventId: parsed.externalEventId,
                    source: "CALLBACK"
                },
                deps
            );

            res.json({ status: "HANDLED", paymentReference: payment.paymentReference, paymentStatus: payment.status });
        })
    );

    return router;
}

// Allows owners (customer/agent of the payment) and support/admin to view.
function assertCanView(req, payment) {
    if (["SUPPORT_EMPLOYEE", "ADMIN"].includes(req.auth.role)) {
        return;
    }
    if (payment.customerAccountId === req.auth.accountId || payment.agentAccountId === req.auth.accountId) {
        return;
    }
    throw new HttpError(403, "FORBIDDEN", "You cannot view this payment");
}

module.exports = { createPaymentsRouter };
