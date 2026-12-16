const commissionsService = require("./commissions/commissions.service");
const feeQuotesService = require("./quotes/fee-quotes.service");
const feeRulesService = require("./fee-rules/fee-rules.service");
const paymentLimitsService = require("./payment-limits/payment-limits.service");
const { createFeesRouter } = require("./routes");

// Public module surface: other modules import from here only.
// Milestone 1: commission calculation. Milestone 2: fee quotes (database-
// backed, via Catalog + domain math). Milestone 3: fee-rule administration
// (list/update, routed and audited). Milestone 4: payment-limit
// administration (versioned active policy, routed and audited; fraud and
// payments consume the active policy through here). Promotion
// administration lands in a later milestone.
module.exports = {
    createFeesRouter,
    calculateCommission: commissionsService.calculateCommission,
    getFeeQuote: feeQuotesService.getFeeQuote,
    listFeeRules: feeRulesService.listFeeRules,
    updateFeeRule: feeRulesService.updateFeeRule,
    getActivePaymentLimitPolicy: paymentLimitsService.getActivePaymentLimitPolicy,
    updatePaymentLimitPolicy: paymentLimitsService.updatePaymentLimitPolicy
};
