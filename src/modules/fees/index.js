const commissionsService = require("./commissions/commissions.service");
const feeQuotesService = require("./quotes/fee-quotes.service");
const feeRulesService = require("./fee-rules/fee-rules.service");
const paymentLimitsService = require("./payment-limits/payment-limits.service");
const promotionsService = require("./promotions/promotions.service");
const { createFeesRouter } = require("./routes");

// Public module surface: other modules import from here only.
// Milestone 1: commission calculation. Milestone 2: fee quotes (database-
// backed, via Catalog + domain math). Milestone 3: fee-rule administration
// (list/update, routed and audited). Milestone 4: payment-limit
// administration (versioned active policy, routed and audited; fraud and
// payments consume the active policy through here). Milestone 5: promotion
// creation (routed and audited; applied automatically by fee quotes).
module.exports = {
    createFeesRouter,
    calculateCommission: commissionsService.calculateCommission,
    getFeeQuote: feeQuotesService.getFeeQuote,
    listFeeRules: feeRulesService.listFeeRules,
    updateFeeRule: feeRulesService.updateFeeRule,
    hasEffectiveFeeRule: feeRulesService.hasEffectiveFeeRule,
    getActivePaymentLimitPolicy: paymentLimitsService.getActivePaymentLimitPolicy,
    updatePaymentLimitPolicy: paymentLimitsService.updatePaymentLimitPolicy,
    createPromotion: promotionsService.createPromotion
};
