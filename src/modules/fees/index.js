const commissionsService = require("./commissions/commissions.service");
const feeQuotesService = require("./quotes/fee-quotes.service");
const feeRulesService = require("./fee-rules/fee-rules.service");
const { createFeesRouter } = require("./routes");

// Public module surface: other modules import from here only.
// Milestone 1: commission calculation. Milestone 2: fee quotes (database-
// backed, via Catalog + domain math). Milestone 3: fee-rule administration
// (list/update, routed and audited). Promotion / payment-limit
// administration lands in later milestones.
module.exports = {
    createFeesRouter,
    calculateCommission: commissionsService.calculateCommission,
    getFeeQuote: feeQuotesService.getFeeQuote,
    listFeeRules: feeRulesService.listFeeRules,
    updateFeeRule: feeRulesService.updateFeeRule
};
