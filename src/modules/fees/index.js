const commissionsService = require("./commissions/commissions.service");

// Public module surface: other modules import from here only.
// Milestone 1 exposes commission calculation only; fee quotes, fee-rule /
// promotion / payment-limit administration land in later milestones.
module.exports = {
    calculateCommission: commissionsService.calculateCommission
};
