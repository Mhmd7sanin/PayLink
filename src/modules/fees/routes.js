const express = require("express");
const feeRulesService = require("./fee-rules/fee-rules.service");
const paymentLimitsService = require("./payment-limits/payment-limits.service");
const promotionsService = require("./promotions/promotions.service");
const { requireAuth } = require("../accounts");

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

// Builds the fees router (fee-rule, payment-limit and promotion
// administration endpoints). All routes are ADMIN-only; anonymous requests
// get 401, other roles get 403.
function createFeesRouter() {
    const router = express.Router();

    // GET /admin/fee-rules — ADMIN only: lists all fee rules, including inactive.
    router.get(
        "/admin/fee-rules",
        requireAuth("ADMIN"),
        route(async (req, res) => {
            res.json(await feeRulesService.listFeeRules());
        })
    );

    // PATCH /admin/fee-rules/:ruleId — ADMIN only: updates a fee rule (audited).
    // POST /admin/fee-rules — ADMIN only: creates a rule (e.g. for a new service).
    router.post(
        "/admin/fee-rules",
        requireAuth("ADMIN"),
        route(async (req, res) => {
            res.status(201).json(await feeRulesService.createFeeRule(req.auth.accountId, req.body || {}));
        })
    );

    router.patch(
        "/admin/fee-rules/:ruleId",
        requireAuth("ADMIN"),
        route(async (req, res) => {
            const updated = await feeRulesService.updateFeeRule(
                req.auth.accountId,
                req.params.ruleId,
                req.body || {}
            );
            res.json(updated);
        })
    );

    // GET /admin/payment-limits — ADMIN only: the single active policy.
    router.get(
        "/admin/payment-limits",
        requireAuth("ADMIN"),
        route(async (req, res) => {
            res.json(await paymentLimitsService.getActivePaymentLimitPolicy());
        })
    );

    // PUT /admin/payment-limits — ADMIN only: creates a new active policy
    // version (audited); never deactivates without a replacement.
    router.put(
        "/admin/payment-limits",
        requireAuth("ADMIN"),
        route(async (req, res) => {
            const updated = await paymentLimitsService.updatePaymentLimitPolicy(
                req.auth.accountId,
                req.body || {}
            );
            res.json(updated);
        })
    );

    // POST /admin/promotions — ADMIN only: creates a promotion (audited).
    router.post(
        "/admin/promotions",
        requireAuth("ADMIN"),
        route(async (req, res) => {
            const created = await promotionsService.createPromotion(
                req.auth.accountId,
                req.body || {}
            );
            res.status(201).json(created);
        })
    );

    return router;
}

module.exports = { createFeesRouter };
