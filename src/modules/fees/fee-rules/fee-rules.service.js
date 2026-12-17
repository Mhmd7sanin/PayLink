const Decimal = require("decimal.js");
const feeRulesRepository = require("./fee-rules.repository");
const { toFeeRuleDto } = require("../dto");
const { HttpError, writeAudit, withTransaction } = require("../../accounts");
const { parseEGP, formatEGP } = require("../../../domain/money");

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
            throw new HttpError(
                400,
                "VALIDATION_ERROR",
                "percentage is not applicable to a FIXED fee rule"
            );
        }
        if (cleanPatch.minimumFeeEGP !== undefined) {
            throw new HttpError(
                400,
                "VALIDATION_ERROR",
                "minimumFeeEGP is not applicable to a FIXED fee rule"
            );
        }
        const resultingFixedAmount =
            cleanPatch.fixedAmountEGP !== undefined ? cleanPatch.fixedAmountEGP : existingRow.fixed_amount;
        if (resultingFixedAmount === null || resultingFixedAmount === undefined) {
            throw new HttpError(
                400,
                "VALIDATION_ERROR",
                "fixedAmountEGP is required for a FIXED fee rule"
            );
        }
        return;
    }

    if (existingRow.calculation_type === "PERCENTAGE") {
        if (cleanPatch.fixedAmountEGP !== undefined) {
            throw new HttpError(
                400,
                "VALIDATION_ERROR",
                "fixedAmountEGP is not applicable to a PERCENTAGE fee rule"
            );
        }
        const resultingPercentage =
            cleanPatch.percentage !== undefined ? cleanPatch.percentage : existingRow.percentage;
        if (resultingPercentage === null || resultingPercentage === undefined) {
            throw new HttpError(
                400,
                "VALIDATION_ERROR",
                "percentage is required for a PERCENTAGE fee rule"
            );
        }
        return;
    }

    throw new HttpError(
        500,
        "FEE_RULE_INVALID",
        `Unsupported fee rule calculation type: ${String(existingRow.calculation_type)}`
    );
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

module.exports = { listFeeRules, updateFeeRule };
