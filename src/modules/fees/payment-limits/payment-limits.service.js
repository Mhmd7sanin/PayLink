const paymentLimitsRepository = require("./payment-limits.repository");
const { toPaymentLimitPolicyDto } = require("../dto");
const { HttpError, writeAudit, withTransaction } = require("../../accounts");
const { parseEGP, formatEGP } = require("../../../domain/money");

// Complete PUT policy shape (OpenAPI PaymentLimitPolicy). No field may be
// missing or unexpected; isActive must be present and true.
const MONEY_FIELDS = [
    "minSinglePaymentEGP",
    "maxSinglePaymentEGP",
    "basicDailyLimitEGP",
    "verifiedDailyLimitEGP"
];
const INTEGER_FIELDS = [
    "maxPaymentsInWindow",
    "velocityWindowSeconds",
    "blockDurationMinutes"
];
const REQUIRED_FIELDS = [...MONEY_FIELDS, ...INTEGER_FIELDS, "isActive"];

// Validates a required EGP money field (string, exact decimal via money
// utilities, never a Number); returns the canonical formatted string.
function validateMoneyField(value, fieldName) {
    if (typeof value !== "string" || value.trim() === "") {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} must be a money string`);
    }

    let amount;
    try {
        amount = parseEGP(value.trim());
    } catch {
        throw new HttpError(
            400,
            "VALIDATION_ERROR",
            `${fieldName} must be a valid EGP amount with at most 2 decimal places`
        );
    }
    if (amount.isNegative()) {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} cannot be negative`);
    }
    return amount;
}

// Validates a positive-integer field without coercing strings or floats.
function validatePositiveIntegerField(value, fieldName) {
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} must be a positive integer`);
    }
    return value;
}

// Validates the complete requested policy, returning canonical clean values
// (formatted money strings, passthrough integers). Throws 400 on any
// missing, unexpected, mistyped or cross-field violation.
function validatePolicy(policy) {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
        throw new HttpError(400, "VALIDATION_ERROR", "policy must be an object");
    }

    for (const field of Object.keys(policy)) {
        if (!REQUIRED_FIELDS.includes(field)) {
            throw new HttpError(400, "VALIDATION_ERROR", `Unexpected field in policy: ${field}`);
        }
    }
    for (const field of REQUIRED_FIELDS) {
        if (policy[field] === undefined) {
            throw new HttpError(400, "VALIDATION_ERROR", `Missing required field: ${field}`);
        }
    }

    if (policy.isActive !== true) {
        throw new HttpError(
            400,
            "VALIDATION_ERROR",
            "isActive must be true: a PUT always leaves exactly one active policy"
        );
    }

    const amounts = {};
    for (const field of MONEY_FIELDS) {
        amounts[field] = validateMoneyField(policy[field], field);
    }

    if (amounts.minSinglePaymentEGP.greaterThan(amounts.maxSinglePaymentEGP)) {
        throw new HttpError(
            400,
            "VALIDATION_ERROR",
            "minSinglePaymentEGP must not exceed maxSinglePaymentEGP"
        );
    }
    if (amounts.basicDailyLimitEGP.lessThanOrEqualTo(0)) {
        throw new HttpError(400, "VALIDATION_ERROR", "basicDailyLimitEGP must be positive");
    }
    if (amounts.verifiedDailyLimitEGP.lessThanOrEqualTo(0)) {
        throw new HttpError(400, "VALIDATION_ERROR", "verifiedDailyLimitEGP must be positive");
    }
    if (amounts.verifiedDailyLimitEGP.lessThan(amounts.basicDailyLimitEGP)) {
        throw new HttpError(
            400,
            "VALIDATION_ERROR",
            "verifiedDailyLimitEGP must not be lower than basicDailyLimitEGP"
        );
    }

    const cleanPolicy = {
        minSinglePaymentEGP: formatEGP(amounts.minSinglePaymentEGP),
        maxSinglePaymentEGP: formatEGP(amounts.maxSinglePaymentEGP),
        basicDailyLimitEGP: formatEGP(amounts.basicDailyLimitEGP),
        verifiedDailyLimitEGP: formatEGP(amounts.verifiedDailyLimitEGP)
    };
    for (const field of INTEGER_FIELDS) {
        cleanPolicy[field] = validatePositiveIntegerField(policy[field], field);
    }

    return cleanPolicy;
}

// Public: returns the single active payment limit policy as the same DTO
// shape used by the administration API (fraud/payments consume it through
// the fees public interface). Missing configuration is a 500, not a 404.
async function getActivePaymentLimitPolicy() {
    const row = await paymentLimitsRepository.findActivePaymentLimitPolicy();
    if (!row) {
        throw new HttpError(
            500,
            "PAYMENT_LIMIT_POLICY_NOT_FOUND",
            "No active payment limit policy is configured"
        );
    }
    return toPaymentLimitPolicyDto(row);
}

// Versioned update: under a transaction-level advisory lock (which also
// serializes updates when no active row exists), the previous active
// version is deactivated and a new active version inserted, with the audit
// record in the same transaction. Historical rows are never overwritten or
// deleted, and a successful PUT always leaves exactly one active policy —
// including recovery when none was active.
async function updatePaymentLimitPolicy(actorAccountId, policy) {
    const cleanPolicy = validatePolicy(policy);

    return withTransaction(async (client) => {
        await paymentLimitsRepository.acquirePaymentLimitPolicyUpdateLock(client);

        const previous = await paymentLimitsRepository.findActivePaymentLimitPolicy(client, {
            lock: true
        });

        let previousDto = null;
        if (previous) {
            previousDto = toPaymentLimitPolicyDto(previous);
            await paymentLimitsRepository.deactivatePaymentLimitPolicy(
                client,
                previous.limit_policy_id
            );
        }

        const inserted = await paymentLimitsRepository.insertPaymentLimitPolicy(client, {
            ...cleanPolicy,
            updatedByAccountId: actorAccountId
        });
        const newDto = toPaymentLimitPolicyDto(inserted);

        const details = JSON.stringify({
            previousPolicyId: previous ? previous.limit_policy_id : null,
            before: previousDto,
            after: newDto
        });

        await writeAudit(client, {
            actorAccountId,
            action: "PAYMENT_LIMIT_POLICY_UPDATED",
            targetType: "PaymentLimitPolicy",
            targetId: inserted.limit_policy_id,
            reason:
                `Payment limit policy updated: previous ${previous ? previous.limit_policy_id : "none"}` +
                ` -> new ${inserted.limit_policy_id}; minSinglePaymentEGP ${formatEGP(cleanPolicy.minSinglePaymentEGP)}, ` +
                `maxSinglePaymentEGP ${formatEGP(cleanPolicy.maxSinglePaymentEGP)}, ` +
                `basicDailyLimitEGP ${formatEGP(cleanPolicy.basicDailyLimitEGP)}, ` +
                `verifiedDailyLimitEGP ${formatEGP(cleanPolicy.verifiedDailyLimitEGP)}, ` +
                `maxPaymentsInWindow ${cleanPolicy.maxPaymentsInWindow}, ` +
                `velocityWindowSeconds ${cleanPolicy.velocityWindowSeconds}, ` +
                `blockDurationMinutes ${cleanPolicy.blockDurationMinutes}`,
            details
        });

        return newDto;
    });
}

module.exports = { getActivePaymentLimitPolicy, updatePaymentLimitPolicy };
