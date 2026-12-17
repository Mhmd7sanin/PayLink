const { evaluateFraud: evaluateFraudWithRealService } = require("../fraud");
const { getActivePaymentLimitPolicy } = require("../fees");

// Payments-facing fraud boundary: delegates to the real Fraud service
// (src/modules/fraud/index.js -> evaluateFraud). This adapter's only job is
// supplying the active limit policy from Fees' public API when the caller
// did not provide one. The Fees-to-domain policy mapping lives solely in
// the Fraud service, and the domain is never called from here.
//
// Daily/velocity metrics are Payments-owned context and are forwarded
// unchanged: when the caller does not provide them, the Fraud service's
// strict validation errors surface instead of silently defaulting to zero.
// (Payment-metric queries are the Payments integration dependency — see
// the Fraud integration plan; they are not invented here.)
async function evaluateFraud({
    account,
    billAmountEGP,
    dailyPaidAmountEGP,
    paymentsLastMinute,
    limitPolicy,
    now
} = {}) {
    const policy = limitPolicy || (await getActivePaymentLimitPolicy());

    return evaluateFraudWithRealService({
        account,
        billAmountEGP,
        limitPolicy: policy,
        dailyPaidAmountEGP,
        paymentsLastMinute,
        now
    });
}

module.exports = { evaluateFraud };
