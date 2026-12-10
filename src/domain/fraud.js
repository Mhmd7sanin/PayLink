const { parseEGP, formatEGP } = require("./money");

// Fraud checks as a Chain of Responsibility (brief sections 2.2/2.6):
// blocked account -> single-payment limits -> daily limit -> velocity.
// The first failing check wins and stops the chain.
// This module is pure: callers load the account, today's paid total
// (bill amounts only, fee excluded) and the recent-payment count from
// the database, and pass the active limit policy in as configuration.

const FRAUD_CODES = Object.freeze({
    ACCOUNT_BLOCKED: "ACCOUNT_BLOCKED",
    BELOW_MINIMUM_SINGLE_PAYMENT: "BELOW_MINIMUM_SINGLE_PAYMENT",
    ABOVE_MAXIMUM_SINGLE_PAYMENT: "ABOVE_MAXIMUM_SINGLE_PAYMENT",
    DAILY_LIMIT_EXCEEDED: "DAILY_LIMIT_EXCEEDED",
    VELOCITY_LIMIT_EXCEEDED: "VELOCITY_LIMIT_EXCEEDED"
});

function parseDateOrNull(value, label) {
    if (value === null || value === undefined) {
        return null;
    }

    const date = value instanceof Date ? value : new Date(value);

    if (Number.isNaN(date.getTime())) {
        throw new TypeError(`Invalid ${label}: ${String(value)}`);
    }

    return date;
}

function requireCount(value, fieldName) {
    const count = Number(value);

    if (!Number.isInteger(count) || count < 0) {
        throw new TypeError(`${fieldName} must be a non-negative integer: ${String(value)}`);
    }

    return count;
}

function requirePositiveInteger(value, fieldName) {
    const number = Number(value);

    if (!Number.isInteger(number) || number <= 0) {
        throw new TypeError(`${fieldName} must be a positive integer: ${String(value)}`);
    }

    return number;
}

function normalizeLimitPolicy(limitPolicy) {
    if (!limitPolicy || typeof limitPolicy !== "object") {
        throw new TypeError("Limit policy is required");
    }

    return {
        minSinglePayment: parseEGP(limitPolicy.minSinglePayment),
        maxSinglePayment: parseEGP(limitPolicy.maxSinglePayment),
        basicDailyLimit: parseEGP(limitPolicy.basicDailyLimit),
        verifiedDailyLimit: parseEGP(limitPolicy.verifiedDailyLimit),
        maxPaymentsInWindow: requirePositiveInteger(
            limitPolicy.maxPaymentsInWindow,
            "maxPaymentsInWindow"
        ),
        velocityWindowSeconds: requirePositiveInteger(
            limitPolicy.velocityWindowSeconds,
            "velocityWindowSeconds"
        ),
        blockDurationMinutes: requirePositiveInteger(
            limitPolicy.blockDurationMinutes,
            "blockDurationMinutes"
        )
    };
}

function normalizeContext(context = {}) {
    if (!context || typeof context !== "object") {
        throw new TypeError("Fraud check context is required");
    }

    const accountStatus = context.accountStatus || "ACTIVE";

    if (accountStatus !== "ACTIVE" && accountStatus !== "BLOCKED") {
        throw new TypeError(`Invalid account status: ${String(context.accountStatus)}`);
    }

    if (context.verificationLevel !== "BASIC" && context.verificationLevel !== "VERIFIED") {
        throw new TypeError(`Invalid verification level: ${String(context.verificationLevel)}`);
    }

    return {
        accountStatus,
        blockedUntil: parseDateOrNull(context.blockedUntil, "blockedUntil"),
        verificationLevel: context.verificationLevel,
        billAmount: parseEGP(context.billAmountEGP),
        dailyPaidAmount: parseEGP(context.dailyPaidAmountEGP ?? "0"),
        paymentsLastMinute: requireCount(context.paymentsLastMinute ?? 0, "paymentsLastMinute"),
        limitPolicy: normalizeLimitPolicy(context.limitPolicy),
        now: parseDateOrNull(context.now, "current date") || new Date()
    };
}

function failure(code, reason, blockedUntil = null) {
    return { allowed: false, code, reason, blockedUntil };
}

function checkBlockedAccount(context) {
    if (context.blockedUntil && context.blockedUntil > context.now) {
        return failure(
            FRAUD_CODES.ACCOUNT_BLOCKED,
            `Account is blocked until ${context.blockedUntil.toISOString()}`,
            context.blockedUntil
        );
    }

    if (context.accountStatus === "BLOCKED") {
        return failure(FRAUD_CODES.ACCOUNT_BLOCKED, "Account is blocked", context.blockedUntil);
    }

    return null;
}

function checkSinglePaymentLimits(context) {
    if (context.billAmount.lessThan(context.limitPolicy.minSinglePayment)) {
        return failure(
            FRAUD_CODES.BELOW_MINIMUM_SINGLE_PAYMENT,
            `Bill amount ${formatEGP(context.billAmount)} EGP is below the minimum single payment of ${formatEGP(context.limitPolicy.minSinglePayment)} EGP`
        );
    }

    if (context.billAmount.greaterThan(context.limitPolicy.maxSinglePayment)) {
        return failure(
            FRAUD_CODES.ABOVE_MAXIMUM_SINGLE_PAYMENT,
            `Bill amount ${formatEGP(context.billAmount)} EGP exceeds the maximum single payment of ${formatEGP(context.limitPolicy.maxSinglePayment)} EGP`
        );
    }

    return null;
}

function checkDailyLimit(context) {
    const limit =
        context.verificationLevel === "VERIFIED"
            ? context.limitPolicy.verifiedDailyLimit
            : context.limitPolicy.basicDailyLimit;

    if (context.dailyPaidAmount.plus(context.billAmount).greaterThan(limit)) {
        return failure(
            FRAUD_CODES.DAILY_LIMIT_EXCEEDED,
            `Daily payment limit of ${formatEGP(limit)} EGP for ${context.verificationLevel} accounts would be exceeded`
        );
    }

    return null;
}

function checkVelocity(context) {
    if (context.paymentsLastMinute > context.limitPolicy.maxPaymentsInWindow) {
        const blockedUntil = new Date(
            context.now.getTime() + context.limitPolicy.blockDurationMinutes * 60 * 1000
        );

        return failure(
            FRAUD_CODES.VELOCITY_LIMIT_EXCEEDED,
            `More than ${context.limitPolicy.maxPaymentsInWindow} payments within ${context.limitPolicy.velocityWindowSeconds} seconds; account blocked for ${context.limitPolicy.blockDurationMinutes} minutes`,
            blockedUntil
        );
    }

    return null;
}

// Chain order matters: the first handler that returns a failure decides.
const fraudChecks = [
    { name: "blockedAccount", check: checkBlockedAccount },
    { name: "singlePaymentLimits", check: checkSinglePaymentLimits },
    { name: "dailyLimit", check: checkDailyLimit },
    { name: "velocity", check: checkVelocity }
];

function checkFraud(context) {
    const normalized = normalizeContext(context);

    for (const fraudCheck of fraudChecks) {
        const result = fraudCheck.check(normalized);

        if (result) {
            return result;
        }
    }

    return { allowed: true, code: null, reason: null, blockedUntil: null };
}

module.exports = {
    FRAUD_CODES,
    fraudChecks,
    checkFraud
};
