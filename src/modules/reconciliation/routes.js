const express = require("express");
const reconciliationService = require("./reconciliation.service");
const { RECONCILIATION_ACCESS } = require("./access");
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

// Builds the reconciliation router. Roles come from access.js (one source of
// truth): agents and support/admin can view, support/admin submit and
// resolve, the daily summary is ADMIN only. Settlement submission is the
// synchronous manual trigger into the same service the worker consumes.
function createReconciliationRouter() {
    const router = express.Router();

    // POST /reconciliation/settlements — submit one daily batch and compare.
    router.post(
        "/reconciliation/settlements",
        requireAuth(...RECONCILIATION_ACCESS.SUBMIT),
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
        requireAuth(...RECONCILIATION_ACCESS.VIEW),
        route(async (req, res) => {
            res.json(await reconciliationService.getReport(req.params.reportId));
        })
    );

    // PATCH /reconciliation/discrepancies/:discrepancyId — close or reopen
    // one discrepancy (RESOLVED / IGNORED / OPEN) with a note, audited.
    router.patch(
        "/reconciliation/discrepancies/:discrepancyId",
        requireAuth(...RECONCILIATION_ACCESS.RESOLVE),
        route(async (req, res) => {
            const { resolution, note } = req.body || {};
            res.json(
                await reconciliationService.resolveDiscrepancy(
                    req.params.discrepancyId,
                    { resolution, note },
                    { actorAccountId: req.auth.accountId }
                )
            );
        })
    );

    // GET /admin/reports/daily-summary — ADMIN-only per-biller daily totals.
    router.get(
        "/admin/reports/daily-summary",
        requireAuth(...RECONCILIATION_ACCESS.DAILY_SUMMARY),
        route(async (req, res) => {
            res.json(await reconciliationService.getDailySummary(req.query.date));
        })
    );

    // GET /admin/reconciliation/batches — batch investigation (agent+).
    router.get(
        "/admin/reconciliation/batches",
        requireAuth(...RECONCILIATION_ACCESS.VIEW),
        route(async (req, res) => {
            res.json(await reconciliationService.listSettlementBatches());
        })
    );

    return router;
}

module.exports = { createReconciliationRouter };
