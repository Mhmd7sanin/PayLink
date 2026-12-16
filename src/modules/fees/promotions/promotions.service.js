const promotionsRepository = require("./promotions.repository");
const { toPromotionDto } = require("../dto");
const { HttpError, writeAudit, withTransaction } = require("../../accounts");

// Complete creation payload (OpenAPI PromotionCreateRequest).
const ALLOWED_FIELDS = ["billerId", "name", "startDate", "endDate", "isActive"];

// Generic UUID shape; malformed ids are a client 400, never a pg 22P02.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// PostgreSQL foreign-key constraint on promotion.biller_id (001_init.sql).
// Only this violation maps to BILLER_NOT_FOUND; unrelated FK violations
// (e.g. the audit actor) propagate unchanged.
const BILLER_FK_CONSTRAINT = "promotion_biller_id_fkey";

// Validates a required non-empty string field, returning it trimmed.
function requireNonEmptyString(value, fieldName) {
    if (typeof value !== "string" || value.trim() === "") {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} must be a non-empty string`);
    }
    return value.trim();
}

// Validates a required date field (string or Date), returning a Date.
function requireValidDate(value, fieldName) {
    if (value === null || value === undefined) {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} is required`);
    }
    if (typeof value !== "string" && !(value instanceof Date)) {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} must be a valid date`);
    }
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} must be a valid date`);
    }
    return date;
}

// Maps only the promotion biller foreign-key violation to a 404; every other
// database error propagates unchanged (never silently a validation error).
function mapBillerForeignKeyViolation(error) {
    if (
        error &&
        error.code === "23503" &&
        error.constraint === BILLER_FK_CONSTRAINT
    ) {
        return new HttpError(404, "BILLER_NOT_FOUND", "Biller not found");
    }
    return error;
}

// Creates a promotion with its audit row in one transaction. Biller
// existence is validated by the promotion.biller_id foreign key (no Catalog
// lookup): a nonexistent biller is a 404, while an existing DISABLED biller
// is accepted and its promotion stays dormant until the biller is active.
// isActive defaults to true only when omitted; explicit null is invalid.
async function createPromotion(actorAccountId, data = {}) {
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
        throw new HttpError(400, "VALIDATION_ERROR", "promotion data must be an object");
    }

    for (const field of Object.keys(data)) {
        if (!ALLOWED_FIELDS.includes(field)) {
            throw new HttpError(400, "VALIDATION_ERROR", `Unexpected field in promotion: ${field}`);
        }
    }

    const { billerId, name, startDate, endDate, isActive = true } = data;

    if (billerId === undefined) {
        throw new HttpError(400, "VALIDATION_ERROR", "billerId is required");
    }
    if (typeof billerId !== "string" || !UUID_PATTERN.test(billerId)) {
        throw new HttpError(400, "VALIDATION_ERROR", `billerId must be a valid UUID: ${String(billerId)}`);
    }

    const cleanName = requireNonEmptyString(name, "name");
    const cleanStartDate = requireValidDate(startDate, "startDate");
    const cleanEndDate = requireValidDate(endDate, "endDate");

    if (cleanEndDate.getTime() <= cleanStartDate.getTime()) {
        throw new HttpError(400, "VALIDATION_ERROR", "endDate must be after startDate");
    }

    if (typeof isActive !== "boolean") {
        throw new HttpError(400, "VALIDATION_ERROR", "isActive must be a boolean");
    }

    let created;
    try {
        created = await withTransaction(async (client) => {
            const row = await promotionsRepository.insertPromotion(client, {
                billerId,
                name: cleanName,
                startDate: cleanStartDate,
                endDate: cleanEndDate,
                isActive
            });
            await writeAudit(client, {
                actorAccountId,
                action: "PROMOTION_CREATED",
                targetType: "Promotion",
                targetId: row.promotion_id,
                reason:
                    `Promotion created: ${cleanName} for biller ${billerId}, ` +
                    `${cleanStartDate.toISOString()} -> ${cleanEndDate.toISOString()}, isActive ${isActive}`,
                details: JSON.stringify({
                    billerId,
                    name: cleanName,
                    startDate: cleanStartDate.toISOString(),
                    endDate: cleanEndDate.toISOString(),
                    isActive
                })
            });
            return row;
        });
    } catch (error) {
        throw mapBillerForeignKeyViolation(error);
    }

    return toPromotionDto(created);
}

module.exports = { createPromotion };
