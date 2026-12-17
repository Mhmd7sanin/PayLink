const { createPaymentsRouter } = require("./routes");
const service = require("./payments.service");
const { createUnknownRetryScheduler } = require("./retry/retry-scheduler");

// Public module surface: other modules import from here only.
// Fraud boundary: pay.service calls evaluateFraud via fraud.stub.js, a thin
// adapter delegating to the real Fraud service (src/modules/fraud).
module.exports = {
    createPaymentsRouter,
    createUnknownRetryScheduler,
    ...service
};
