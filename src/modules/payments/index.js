const { createPaymentsRouter } = require("./routes");
const service = require("./payments.service");

// Public module surface: other modules import from here only.
// Fraud boundary note for Sama's swap: payments calls evaluateFraud via
// fraud.stub.js (domain-backed) unless modules/fraud exports its own
// evaluateFraud — then payments.service prefers it automatically.
module.exports = {
    createPaymentsRouter,
    ...service
};
