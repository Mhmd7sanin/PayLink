const Decimal = require("decimal.js");
const feeRulesRepository = require("./fee-rules.repository");
const { toFeeRuleDto } = require("../dto");
const { HttpError, writeAudit, withTransaction } = require("../../accounts");
const catalog = require("../../catalog");
const { parseEGP, formatEGP } = require("../../../domain/money");

// The brief fixes electricity and water fees to a fixed amount (2.50), so
// those services may only carry FIXED rules; mobile keeps percentage + min.
const FIXED_ONLY_CATEGORIES = Object.freeze(["ELECTRICITY", "WATER"]);

// Rejects a non-fixed rule for a fixed-only service (and surfaces the
// catalog's 404 for an unknown service).
async function assertTypeAllowedForService(serviceId, calculationType) {
    const service = await catalog.getService(serviceId);
    if (FIXED_ONLY_CATEGORIES.includes(service.category) && calculationType !== "FIXED") {
        throw new HttpError(
            400,
            "VALIDATION_ERROR",
            `${service.category} services use a FIXED fee only (brief section 2.6)`
        );
    }
}

// Fee-rule fields an admin may patch (OpenAPI). calculationType, serviceId
// and the effective window are intentionally not editable here.
const ALLOWED_PATCH_FIELDS = ["fixedAmountEGP", "percentage", "minimumFeeEGP", "isActive"];

// Generic UUID shape; malformed ids are a client 400, never a pg 22P02.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Validates a rule id path parameter or throws a 400 VALIDATION_ERROR.
function validateRuleIdOr400(ruleId) {
    if (typeof ruleId !== "string" || !UUID_PATTERN.test(ruleId)) {
        throw new HttpError(400, "VALIDATION_ERROR", `ruleId must be a valid UUID: ${String(ruleId)}`);
    }
    return ruleId;
}

// Validates a nullable EGP money field (string or explicit null to clear);
// returns the canonical formatted string, or null. Throws 400 on invalid.
function validateMoneyField(value, fieldName) {
    if (value === null) {
        return null;
    }
    if (typeof value !== "string" || value.trim() === "") {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} must be a money string or null`);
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
    return formatEGP(amount);
}

// Validates a nullable percentage field against the NUMERIC(9,4) precision
// and domain rules; returns the trimmed source string (never a float).
function validatePercentageField(value, fieldName) {
    if (value === null) {
        return null;
    }
    if (typeof value !== "string" || value.trim() === "") {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} must be a decimal string or null`);
    }

    let percentage;
    try {
        percentage = new Decimal(value.trim());
    } catch {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} must be a valid decimal`);
    }
    if (!percentage.isFinite()) {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} must be a valid decimal`);
    }
    if (percentage.isNegative()) {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} cannot be negative`);
    }
    if (percentage.decimalPlaces() > 4) {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} must have at most 4 decimal places`);
    }
    return value.trim();
}

// Validates the patch shape and each provided field's format, returning a
// clean patch in API naming (only provided fields present). Type-specific
// checks against the rule's calculationType happen in the transaction.
function validatePatch(patch) {
    if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
        throw new HttpError(400, "VALIDATION_ERROR", "patch must be an object");
    }

    for (const field of Object.keys(patch)) {
        if (!ALLOWED_PATCH_FIELDS.includes(field)) {
            throw new HttpError(400, "VALIDATION_ERROR", `Unknown or immutable field in patch: ${field}`);
        }
    }

    const cleanPatch = {};
    if (patch.fixedAmountEGP !== undefined) {
        cleanPatch.fixedAmountEGP = validateMoneyField(patch.fixedAmountEGP, "fixedAmountEGP");
    }
    if (patch.percentage !== undefined) {
        cleanPatch.percentage = validatePercentageField(patch.percentage, "percentage");
    }
    if (patch.minimumFeeEGP !== undefined) {
        cleanPatch.minimumFeeEGP = validateMoneyField(patch.minimumFeeEGP, "minimumFeeEGP");
    }
    if (patch.isActive !== undefined) {
        if (typeof patch.isActive !== "boolean") {
            throw new HttpError(400, "VALIDATION_ERROR", "isActive must be a boolean");
        }
        cleanPatch.isActive = patch.isActive;
    }

    if (Object.keys(cleanPatch).length === 0) {
        throw new HttpError(
            400,
            "VALIDATION_ERROR",
            "patch must include at least one of: fixedAmountEGP, percentage, minimumFeeEGP, isActive"
        );
    }

    return cleanPatch;
}

// Validates the clean patch against the rule's existing calculationType and
// the resulting configuration (not just the incoming patch): irrelevant
// fields are rejected, and the type's required amount must remain present.
function validateAgainstCalculationType(existingRow, cleanPatch) {
    if (existingRow.calculation_type === "FIXED") {
        if (cleanPatch.percentage !== undefined) {
            throw new HttpError(400, "VALIDATION_ERROR", "percentage is not applicable to a FIXED fee rule");
        }
        if (cleanPatch.minimumFeeEGP !== undefined) {
            throw new HttpError(400, "VALIDATION_ERROR", "minimumFeeEGP is not applicable to a FIXED fee rule");
        }
        const resultingFixedAmount =
            cleanPatch.fixedAmountEGP !== undefined ? cleanPatch.fixedAmountEGP : existingRow.fixed_amount;
        if (resultingFixedAmount === null || resultingFixedAmount === undefined) {
            throw new HttpError(400, "VALIDATION_ERROR", "fixedAmountEGP is required for a FIXED fee rule");
        }
        return;
    }

    if (existingRow.calculation_type === "PERCENTAGE") {
        if (cleanPatch.fixedAmountEGP !== undefined) {
            throw new HttpError(400, "VALIDATION_ERROR", "fixedAmountEGP is not applicable to a PERCENTAGE fee rule");
        }
        const resultingPercentage =
            cleanPatch.percentage !== undefined ? cleanPatch.percentage : existingRow.percentage;
        if (resultingPercentage === null || resultingPercentage === undefined) {
            throw new HttpError(400, "VALIDATION_ERROR", "percentage is required for a PERCENTAGE fee rule");
        }
        return;
    }

    throw new HttpError(500, "FEE_RULE_INVALID", `Unsupported fee rule calculation type: ${String(existingRow.calculation_type)}`);
}

// Builds a compact before -> after summary of the changed fields for audit.
function describeChanges(beforeRow, afterRow, cleanPatch) {
    const before = toFeeRuleDto(beforeRow);
    const after = toFeeRuleDto(afterRow);
    const labels = {
        fixedAmountEGP: "fixedAmountEGP",
        percentage: "percentage",
        minimumFeeEGP: "minimumFeeEGP",
        isActive: "isActive"
    };

    return Object.keys(cleanPatch)
        .map((field) => `${labels[field]} ${String(before[field])} -> ${String(after[field])}`)
        .join(", ");
}

// Public: lists every fee rule, including inactive ones (admin surface).
async function listFeeRules() {
    const rows = await feeRulesRepository.findAllFeeRules();
    return rows.map(toFeeRuleDto);
}

const CREATE_FIELDS = ["serviceId", "calculationType", "fixedAmountEGP", "percentage", "minimumFeeEGP", "effectiveFrom", "isActive"];

// Creates a fee rule for a service (a freshly added service has none, and
// without a rule its inquiries fail with FEE_RULE_NOT_FOUND). Validated like
// the patch path, audited in the same transaction.
async function createFeeRule(actorAccountId, data = {}) {
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
        throw new HttpError(400, "VALIDATION_ERROR", "fee rule data must be an object");
    }
    for (const field of Object.keys(data)) {
        if (!CREATE_FIELDS.includes(field)) {
            throw new HttpError(400, "VALIDATION_ERROR", `Unknown field in fee rule: ${field}`);
        }
    }

    const serviceId = validateRuleIdOr400(data.serviceId);
    const calculationType = data.calculationType;
    if (calculationType !== "FIXED" && calculationType !== "PERCENTAGE") {
        throw new HttpError(400, "VALIDATION_ERROR", "calculationType must be FIXED or PERCENTAGE");
    }

    let fixedAmountEGP = null;
    let percentage = null;
    let minimumFeeEGP = null;

    if (calculationType === "FIXED") {
        if (data.percentage !== undefined && data.percentage !== null) {
            throw new HttpError(400, "VALIDATION_ERROR", "percentage is not applicable to a FIXED fee rule");
        }
        if (data.minimumFeeEGP !== undefined && data.minimumFeeEGP !== null) {
            throw new HttpError(400, "VALIDATION_ERROR", "minimumFeeEGP is not applicable to a FIXED fee rule");
        }
        fixedAmountEGP = validateMoneyField(data.fixedAmountEGP, "fixedAmountEGP");
        if (fixedAmountEGP === null) {
            throw new HttpError(400, "VALIDATION_ERROR", "fixedAmountEGP is required for a FIXED fee rule");
        }
    } else {
        if (data.fixedAmountEGP !== undefined && data.fixedAmountEGP !== null) {
            throw new HttpError(400, "VALIDATION_ERROR", "fixedAmountEGP is not applicable to a PERCENTAGE fee rule");
        }
        percentage = validatePercentageField(data.percentage, "percentage");
        if (percentage === null) {
            throw new HttpError(400, "VALIDATION_ERROR", "percentage is required for a PERCENTAGE fee rule");
        }
        if (data.minimumFeeEGP !== undefined && data.minimumFeeEGP !== null) {
            minimumFeeEGP = validateMoneyField(data.minimumFeeEGP, "minimumFeeEGP");
        }
    }

    await assertTypeAllowedForService(serviceId, calculationType);

    let effectiveFrom = null;
    if (data.effectiveFrom !== undefined && data.effectiveFrom !== null) {
        const parsed = new Date(data.effectiveFrom);
        if (Number.isNaN(parsed.getTime())) {
            throw new HttpError(400, "VALIDATION_ERROR", "effectiveFrom must be a valid date");
        }
        effectiveFrom = parsed.toISOString();
    }

    const isActive = data.isActive === undefined ? true : data.isActive;
    if (typeof isActive !== "boolean") {
        throw new HttpError(400, "VALIDATION_ERROR", "isActive must be a boolean");
    }

    try {
        const created = await withTransaction(async (client) => {
            const row = await feeRulesRepository.insertFeeRule(client, {
                serviceId,
                calculationType,
                fixedAmountEGP,
                percentage,
                minimumFeeEGP,
                effectiveFrom,
                isActive
            });
            await writeAudit(client, {
                actorAccountId,
                action: "FEE_RULE_CREATED",
                targetType: "FeeRule",
                targetId: row.rule_id,
                reason: `Fee rule created for service ${serviceId}: ${calculationType}` +
                    (fixedAmountEGP !== null ? ` fixed ${fixedAmountEGP}` : "") +
                    (percentage !== null ? ` ${percentage}%` : "") +
                    (minimumFeeEGP !== null ? ` min ${minimumFeeEGP}` : "")
            });
            return row;
        });
        return toFeeRuleDto(created);
    } catch (error) {
        // service_id is a foreign key: an unknown service is a clear 404.
        if (error && error.code === "23503") {
            throw new HttpError(404, "SERVICE_NOT_FOUND", "Service not found for this fee rule");
        }
        throw error;
    }
}

// True when the service has an active fee rule effective at `at` - the
// question the Pay page asks before offering a service.
async function hasEffectiveFeeRule(serviceId, at = new Date()) {
    const rule = await feeRulesRepository.findEffectiveFeeRuleByServiceId(serviceId, at);
    return Boolean(rule);
}

// Updates a fee rule under a row lock with its audit row in one transaction.
// Basic patch format is validated before the transaction; type-specific and
// resulting-configuration rules are validated against the locked row inside
// it. A failed audit write rolls the update back.
async function updateFeeRule(actorAccountId, ruleId, patch = {}) {
    const cleanRuleId = validateRuleIdOr400(ruleId);
    const cleanPatch = validatePatch(patch);

    const updated = await withTransaction(async (client) => {
        const existing = await feeRulesRepository.findFeeRuleById(cleanRuleId, client, { lock: true });
        if (!existing) {
            throw new HttpError(404, "FEE_RULE_NOT_FOUND", "Fee rule not found");
        }

        validateAgainstCalculationType(existing, cleanPatch);
        if (cleanPatch.percentage !== undefined && cleanPatch.percentage !== null) {
            await assertTypeAllowedForService(existing.service_id, "PERCENTAGE");
        }

        const row = await feeRulesRepository.updateFeeRule(client, cleanRuleId, cleanPatch);
        await writeAudit(client, {
            actorAccountId,
            action: "FEE_RULE_UPDATED",
            targetType: "FeeRule",
            targetId: cleanRuleId,
            reason: `Fee rule updated: ${describeChanges(existing, row, cleanPatch)} (${existing.calculation_type})`
        });
        return row;
    });

    return toFeeRuleDto(updated);
}

module.exports = { listFeeRules, createFeeRule, updateFeeRule, hasEffectiveFeeRule };
