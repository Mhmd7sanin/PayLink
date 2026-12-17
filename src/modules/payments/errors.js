const { HttpError, withTransaction } = require("../accounts");

// Builds a payments HTTP error (status + machine-readable code).
function paymentsError(statusCode, code, message) {
    return new HttpError(statusCode, code, message);
}

module.exports = { paymentsError, withTransaction };
