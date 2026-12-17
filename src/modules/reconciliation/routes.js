const express = require("express");
const reconciliationService = require("./reconciliation.service");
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

// Builds the reconciliation router. Reports/batches are SUPPORT_EMPLOYEE or
// ADMIN (support investigation); the daily summary is ADMIN only, per
// contracts.md role gates. Settlement submission is the synchronous manual
// trigger into the same service the reconciliation worker consumes.
function createReconciliationRouter() {
    const router = express.Router();

    // POST /reconciliation/settlements — submit one daily batch and compare.
    router.post(
        "/reconciliation/settlements",
        requireAuth("SUPPORT_EMPLOYEE", "ADMIN"),
        route(async (req, res) => {
            const report = await reconciliationService.submitSettlement(
                req.body || {},
                { actorAccountId: req.auth.accountId }
            );
            res.status(201).json(report);
        })
    );

    // GET /reconciliation/reports/:reportId — one report with discrepancies.
    router.get(
        "/reconciliation/reports/:reportId",
        requireAuth("SUPPORT_EMPLOYEE", "ADMIN"),
        route(async (req, res) => {
            res.json(await reconciliationService.getReport(req.params.reportId));
        })
    );

    // GET /admin/reports/daily-summary — ADMIN-only per-biller daily totals.
    router.get(
        "/admin/reports/daily-summary",
        requireAuth("ADMIN"),
        route(async (req, res) => {
            res.json(await reconciliationService.getDailySummary(req.query.date));
        })
    );

    // GET /admin/reconciliation/batches — Admin Console batch investigation.
    router.get(
        "/admin/reconciliation/batches",
        requireAuth("SUPPORT_EMPLOYEE", "ADMIN"),
        route(async (req, res) => {
            res.json(await reconciliationService.listSettlementBatches());
        })
    );

    return router;
}

module.exports = { createReconciliationRouter };
