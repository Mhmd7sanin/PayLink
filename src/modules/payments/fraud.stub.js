const { checkFraud } = require("../../domain/fraud");

// TEMPORARY fraud boundary (frozen contract, contracts §2):
// evaluateFraud({ account, billAmountEGP, limitPolicy, now })
//   -> { allowed, code, reason, blockedUntil }
// Sama's real src/modules/fraud service will load the DB context
// (today's paid total, velocity count, active policy) and replace this
// stub. Payments must only depend on this signature — never on where
// the context numbers come from. Until then, daily/velocity counters
// are zero-filled from the caller-provided fields when present.

const { getActivePaymentLimitPolicy } = require("../fees");

// Evaluates fraud via the pure domain chain with stub-loaded context.
async function evaluateFraud({ account, billAmountEGP, dailyPaidAmountEGP = "0", paymentsLastMinute = 0, limitPolicy, now = new Date() } = {}) {
    if (!account) {
        throw new TypeError("evaluateFraud requires an account");
    }

    const policy = limitPolicy || (await getActivePaymentLimitPolicy());

    return checkFraud({
        accountStatus: account.accountStatus || account.account_status || "ACTIVE",
        blockedUntil: account.blockedUntil || account.blocked_until || null,
        verificationLevel: account.verificationLevel || account.verification_level || "BASIC",
        billAmountEGP,
        dailyPaidAmountEGP,
        paymentsLastMinute,
        limitPolicy: {
            minSinglePayment: policy.minSinglePaymentEGP ?? policy.minSinglePayment,
            maxSinglePayment: policy.maxSinglePaymentEGP ?? policy.maxSinglePayment,
            basicDailyLimit: policy.basicDailyLimitEGP ?? policy.basicDailyLimit,
            verifiedDailyLimit: policy.verifiedDailyLimitEGP ?? policy.verifiedDailyLimit,
            maxPaymentsInWindow: policy.maxPaymentsInWindow,
            velocityWindowSeconds: policy.velocityWindowSeconds,
            blockDurationMinutes: policy.blockDurationMinutes
        },
        now
    });
}

module.exports = { evaluateFraud };
