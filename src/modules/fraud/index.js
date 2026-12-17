const { evaluateFraud } = require("./fraud.service");

// Public module surface: other modules import from here only.
// FRAUD_CODES intentionally stays in src/domain/fraud (importable per ADR-001).
module.exports = {
    evaluateFraud
};
