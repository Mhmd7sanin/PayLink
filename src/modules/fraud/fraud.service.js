const { checkFraud } = require("../../domain/fraud");
const { parseEGP } = require("../../domain/money");

// Fraud service boundary (Milestone 1): maps the caller-supplied account DTO,
// payment metrics, and limit policy into the pure domain context and delegates
// the decision to src/domain/fraud.js. Synchronous, no database access —
// Payments (the payment-table owner) loads the metrics:
//   dailyPaidAmountEGP  eligible previous bill amounts today, EXCLUDING the
//                       current INITIATED payment (the domain adds billAmountEGP)
//   paymentsLastMinute  attempts in limitPolicy.velocityWindowSeconds,
//                       INCLUDING the current INITIATED attempt
// limitPolicy is the Fees PaymentLimitPolicyDto (EGP-suffixed money fields);
// it is mapped to the domain policy shape below. limitPolicyId/isActive are
// metadata and are excluded. The old domain-camelCase shape is not accepted.
// The domain keeps its defaults for direct callers; this service never relies
// on them — account/blockedUntil/status and both metrics must be explicit.

// Canonical ISO UTC shape produced by Date#toISOString(), which is what the
// Accounts DTO emits for blockedUntil (src/modules/accounts/dto.js):
// YYYY-MM-DDTHH:mm:ss.sssZ
const CANONICAL_ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// Validates a caller-supplied blockedUntil: the property must exist on the
// account DTO, and the value must be null or a canonical ISO UTC timestamp.
// The regex plus a toISOString() round-trip reject non-ISO strings (which
// Date would otherwise parse) and invalid calendar dates (which Date may
// normalize, e.g. Feb 30 -> Mar 2, instead of rejecting).
function validateBlockedUntil(account) {
    if (
        !Object.prototype.hasOwnProperty.call(account, "blockedUntil") ||
        account.blockedUntil === undefined
    ) {
        throw new TypeError(
            "account.blockedUntil must be explicitly provided (null or a valid ISO date string)"
        );
    }

    const { blockedUntil } = account;

    if (blockedUntil === null) {
        return;
    }

    const parsed = typeof blockedUntil === "string" ? new Date(blockedUntil) : null;

    const isValidDateString =
        parsed !== null &&
        CANONICAL_ISO_UTC_PATTERN.test(blockedUntil) &&
        !Number.isNaN(parsed.getTime()) &&
        parsed.toISOString() === blockedUntil;

    if (!isValidDateString) {
        throw new TypeError(
            `account.blockedUntil must be null or a valid ISO date string: ${String(blockedUntil)}`
        );
    }
}

function validateDailyPaidAmount(dailyPaidAmountEGP) {
    if (
        dailyPaidAmountEGP === undefined ||
        dailyPaidAmountEGP === null ||
        dailyPaidAmountEGP === ""
    ) {
        throw new TypeError("dailyPaidAmountEGP is required");
    }

    // Format/decimal-place errors propagate from the domain money parser.
    if (parseEGP(dailyPaidAmountEGP).isNegative()) {
        throw new RangeError(`dailyPaidAmountEGP cannot be negative: ${String(dailyPaidAmountEGP)}`);
    }
}

function validatePaymentsLastMinute(paymentsLastMinute) {
    if (paymentsLastMinute === undefined || paymentsLastMinute === null) {
        throw new TypeError("paymentsLastMinute is required");
    }

    if (!Number.isSafeInteger(paymentsLastMinute) || paymentsLastMinute < 0) {
        throw new TypeError(
            `paymentsLastMinute must be a non-negative safe integer: ${String(paymentsLastMinute)}`
        );
    }
}

// Maps the Fees PaymentLimitPolicyDto to the exact shape domain/fraud
// expects: the four EGP-suffixed money fields are renamed, the three integer
// fields are forwarded unchanged, and limitPolicyId/isActive are excluded.
// Non-object policies pass through so the domain keeps throwing its existing
// "Limit policy is required" error.
function toDomainLimitPolicy(limitPolicy) {
    if (!limitPolicy || typeof limitPolicy !== "object") {
        return limitPolicy;
    }

    return {
        minSinglePayment: limitPolicy.minSinglePaymentEGP,
        maxSinglePayment: limitPolicy.maxSinglePaymentEGP,
        basicDailyLimit: limitPolicy.basicDailyLimitEGP,
        verifiedDailyLimit: limitPolicy.verifiedDailyLimitEGP,
        maxPaymentsInWindow: limitPolicy.maxPaymentsInWindow,
        velocityWindowSeconds: limitPolicy.velocityWindowSeconds,
        blockDurationMinutes: limitPolicy.blockDurationMinutes
    };
}

function evaluateFraud(input) {
    if (!input || typeof input !== "object") {
        throw new TypeError("evaluateFraud input is required");
    }

    const { account, billAmountEGP, limitPolicy, dailyPaidAmountEGP, paymentsLastMinute, now } = input;

    if (!account || typeof account !== "object" || Array.isArray(account)) {
        throw new TypeError("account is required and must be an object");
    }

    if (account.accountStatus !== "ACTIVE" && account.accountStatus !== "BLOCKED") {
        throw new TypeError(
            `account.accountStatus must be ACTIVE or BLOCKED: ${String(account.accountStatus)}`
        );
    }

    validateBlockedUntil(account);
    validateDailyPaidAmount(dailyPaidAmountEGP);
    validatePaymentsLastMinute(paymentsLastMinute);

    return checkFraud({
        accountStatus: account.accountStatus,
        blockedUntil: account.blockedUntil,
        verificationLevel: account.verificationLevel,
        billAmountEGP,
        dailyPaidAmountEGP,
        paymentsLastMinute,
        limitPolicy: toDomainLimitPolicy(limitPolicy),
        now
    });
}

module.exports = { evaluateFraud };
