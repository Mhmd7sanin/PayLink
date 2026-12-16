const commissionsService = require("./commissions/commissions.service");
const feeQuotesService = require("./quotes/fee-quotes.service");

// Public module surface: other modules import from here only.
// Milestone 1: commission calculation. Milestone 2: fee quotes (database-
// backed, via Catalog + domain math). Fee-rule / promotion / payment-limit
// administration lands in later milestones.
module.exports = {
    calculateCommission: commissionsService.calculateCommission,
    getFeeQuote: feeQuotesService.getFeeQuote
};
