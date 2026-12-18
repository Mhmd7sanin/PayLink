const { comparePayments } = require("./comparator");
const { createReconciliationRouter } = require("./routes");
const reconciliationService = require("./reconciliation.service");
const events = require("./events");
const publisher = require("./publisher");
const { resolveSubmissionId, deriveSubmissionId } = require("./submission-id");

// Public module surface: other modules import from here only.
// submitSettlement follows contracts.md: ({ billerId, settlementDate,
// fileName, entries }, options?) -> ReconciliationReport.
module.exports = {
    comparePayments,
    createReconciliationRouter,
    submitSettlement: reconciliationService.submitSettlement,
    getReport: reconciliationService.getReport,
    getDailySummary: reconciliationService.getDailySummary,
    listSettlementBatches: reconciliationService.listSettlementBatches,
    resolveDiscrepancy: reconciliationService.resolveDiscrepancy,
    ...events,
    publishSettlementSubmitted: publisher.publishSettlementSubmitted,
    closePublisher: publisher.closePublisher,
    resolveSubmissionId,
    deriveSubmissionId
};
