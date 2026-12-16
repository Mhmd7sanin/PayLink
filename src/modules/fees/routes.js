const express = require("express");
const feeRulesService = require("./fee-rules/fee-rules.service");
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

// Builds the fees router (fee-rule administration endpoints). All routes
// are ADMIN-only; anonymous requests get 401, other roles get 403.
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

    return router;
}

module.exports = { createFeesRouter };
