const billersRepository = require("./billers.repository");
const { toBillerDto } = require("../dto");
const { HttpError, writeAudit, withTransaction } = require("../../accounts");

const CATALOG_STATUSES = ["ACTIVE", "DISABLED"];

// Loads a biller row or throws a 404 BILLER_NOT_FOUND error.
async function getBillerRowOr404(billerId, client) {
    const row = await billersRepository.findBillerById(billerId, client);
    if (!row) {
        throw new HttpError(404, "BILLER_NOT_FOUND", "Biller not found");
    }
    return row;
}

// Validates a required non-empty string field, returning it trimmed.
function requireNonEmptyString(value, fieldName) {
    if (typeof value !== "string" || value.trim() === "") {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} must be a non-empty string`);
    }
    return value.trim();
}

// Validates an optional catalog status value.
function validateStatus(value) {
    if (!CATALOG_STATUSES.includes(value)) {
        throw new HttpError(400, "VALIDATION_ERROR", `status must be one of: ${CATALOG_STATUSES.join(", ")}`);
    }
    return value;
}

// Maps a PostgreSQL unique violation (23505) to a 409 duplicate error.
function mapUniqueViolation(error, code, message) {
    if (error && error.code === "23505") {
        return new HttpError(409, code, message);
    }
    return error;
}

// Public: lists ACTIVE billers only (biller data, no nested services).
async function listBillers() {
    const rows = await billersRepository.findBillers({ activeOnly: true });
    return rows.map(toBillerDto);
}

// Private (Catalog-internal, not exported publicly): lists every biller,
// including DISABLED, for ADMIN read/management endpoints.
async function listAllBillers() {
    const rows = await billersRepository.findBillers({ activeOnly: false });
    return rows.map(toBillerDto);
}

// Creates a biller with its audit row in one transaction (ADMIN, audited).
async function createBiller(actorAccountId, { billerCode, name } = {}) {
    const cleanCode = requireNonEmptyString(billerCode, "billerCode");
    const cleanName = requireNonEmptyString(name, "name");

    let created;
    try {
        created = await withTransaction(async (client) => {
            const row = await billersRepository.insertBiller(client, {
                billerCode: cleanCode,
                name: cleanName
            });
            await writeAudit(client, {
                actorAccountId,
                action: "BILLER_CREATED",
                targetType: "Biller",
                targetId: row.biller_id,
                reason: `Biller created: ${cleanCode} (${cleanName})`
            });
            return row;
        });
    } catch (error) {
        throw mapUniqueViolation(error, "DUPLICATE_BILLER_CODE", "A biller with this billerCode already exists");
    }

    return toBillerDto(created);
}

// Updates a biller's name/status with its audit row in one transaction.
async function updateBiller(actorAccountId, billerId, patch = {}) {
    const cleanPatch = {};
    if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
        throw new HttpError(400, "VALIDATION_ERROR", "patch must be an object");
    }
    if (patch.name !== undefined) {
        cleanPatch.name = requireNonEmptyString(patch.name, "name");
    }
    if (patch.status !== undefined) {
        cleanPatch.status = validateStatus(patch.status);
    }
    if (Object.keys(cleanPatch).length === 0) {
        throw new HttpError(400, "VALIDATION_ERROR", "patch must include name and/or status");
    }

    await getBillerRowOr404(billerId);

    const updated = await withTransaction(async (client) => {
        const row = await billersRepository.updateBiller(client, billerId, cleanPatch);
        await writeAudit(client, {
            actorAccountId,
            action: "BILLER_UPDATED",
            targetType: "Biller",
            targetId: billerId,
            reason: cleanPatch.status !== undefined
                ? `Biller status updated to ${cleanPatch.status}`
                : "Biller updated"
        });
        return row;
    });

    return toBillerDto(updated);
}

// Disables a biller (status change only, never a delete) with audit in one transaction.
async function disableBiller(actorAccountId, billerId) {
    await getBillerRowOr404(billerId);

    const updated = await withTransaction(async (client) => {
        const row = await billersRepository.updateBiller(client, billerId, { status: "DISABLED" });
        await writeAudit(client, {
            actorAccountId,
            action: "BILLER_DISABLED",
            targetType: "Biller",
            targetId: billerId,
            reason: "Biller disabled"
        });
        return row;
    });

    return toBillerDto(updated);
}

module.exports = {
    CATALOG_STATUSES,
    getBillerRowOr404,
    listBillers,
    listAllBillers,
    createBiller,
    updateBiller,
    disableBiller
};
