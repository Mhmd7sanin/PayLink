const servicesRepository = require("./services.repository");
const billersRepository = require("../billers/billers.repository");
const { groupServiceRows } = require("../dto");
const { HttpError, writeAudit, withTransaction } = require("../../accounts");

const SERVICE_CATEGORIES = ["ELECTRICITY", "WATER", "MOBILE_TOP_UP"];
const SERVICE_STATUSES = ["ACTIVE", "DISABLED"];

// Loads a biller row or throws a 404 BILLER_NOT_FOUND error.
async function getBillerRowOr404(billerId, client) {
    const row = await billersRepository.findBillerById(billerId, client);
    if (!row) {
        throw new HttpError(404, "BILLER_NOT_FOUND", "Biller not found");
    }
    return row;
}

// Loads a service's joined rows or throws a 404 SERVICE_NOT_FOUND error.
async function getServiceRowsOr404(serviceId, client) {
    const rows = await servicesRepository.findServiceWithFieldsById(serviceId, client);
    if (rows.length === 0) {
        throw new HttpError(404, "SERVICE_NOT_FOUND", "Service not found");
    }
    return rows;
}

// Validates a required non-empty string field, returning it trimmed.
function requireNonEmptyString(value, fieldName) {
    if (typeof value !== "string" || value.trim() === "") {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} must be a non-empty string`);
    }
    return value.trim();
}

// Validates an enum value against its allowlist.
function validateEnum(value, allowed, fieldName) {
    if (!allowed.includes(value)) {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} must be one of: ${allowed.join(", ")}`);
    }
    return value;
}

// Validates an optional description (string or explicit null to clear).
function validateDescription(value) {
    if (value === null) {
        return null;
    }
    if (typeof value !== "string") {
        throw new HttpError(400, "VALIDATION_ERROR", "description must be a string or null");
    }
    return value;
}

// Maps a PostgreSQL unique violation (23505) to a 409 duplicate error.
function mapUniqueViolation(error, isFieldConflict) {
    if (error && error.code === "23505") {
        if (isFieldConflict && typeof error.constraint === "string" && error.constraint.includes("field")) {
            return new HttpError(409, "DUPLICATE_FIELD_KEY", "A service input field with this fieldKey already exists for this service");
        }
        return new HttpError(409, "DUPLICATE_SERVICE_NAME", "A service with this name already exists for this biller");
    }
    return error;
}

// Validates and normalizes the optional inputFields payload of a create request.
function validateInputFields(inputFields) {
    if (inputFields === undefined) {
        return [];
    }
    if (!Array.isArray(inputFields)) {
        throw new HttpError(400, "VALIDATION_ERROR", "inputFields must be an array");
    }

    const seenKeys = new Set();
    return inputFields.map((field, index) => {
        if (field === null || typeof field !== "object" || Array.isArray(field)) {
            throw new HttpError(400, "VALIDATION_ERROR", `inputFields[${index}] must be an object`);
        }

        const fieldKey = requireNonEmptyString(field.fieldKey, `inputFields[${index}].fieldKey`);
        if (seenKeys.has(fieldKey)) {
            throw new HttpError(400, "VALIDATION_ERROR", `duplicate inputField fieldKey: ${fieldKey}`);
        }
        seenKeys.add(fieldKey);

        let isRequired = true;
        if (field.isRequired !== undefined) {
            if (typeof field.isRequired !== "boolean") {
                throw new HttpError(400, "VALIDATION_ERROR", `inputFields[${index}].isRequired must be a boolean`);
            }
            isRequired = field.isRequired;
        }

        let validationRule = null;
        if (field.validationRule !== undefined && field.validationRule !== null) {
            if (typeof field.validationRule !== "string") {
                throw new HttpError(400, "VALIDATION_ERROR", `inputFields[${index}].validationRule must be a string or null`);
            }
            validationRule = field.validationRule;
        }

        let displayOrder = index + 1;
        if (field.displayOrder !== undefined) {
            if (!Number.isInteger(field.displayOrder) || field.displayOrder < 0) {
                throw new HttpError(400, "VALIDATION_ERROR", `inputFields[${index}].displayOrder must be a non-negative integer`);
            }
            displayOrder = field.displayOrder;
        }

        return {
            fieldKey,
            fieldName: requireNonEmptyString(field.fieldName, `inputFields[${index}].fieldName`),
            dataType: requireNonEmptyString(field.dataType, `inputFields[${index}].dataType`),
            isRequired,
            validationRule,
            displayOrder
        };
    });
}

// Public: lists a biller's ACTIVE services with inputFields.
// Unknown or DISABLED biller -> 404 (public callers only see usable data).
async function listServices(billerId) {
    const biller = await getBillerRowOr404(billerId);
    if (biller.status !== "ACTIVE") {
        throw new HttpError(404, "BILLER_NOT_FOUND", "Biller not found");
    }
    const rows = await servicesRepository.findServicesWithFieldsByBillerId(billerId, { activeOnly: true });
    return groupServiceRows(rows);
}

// Private (Catalog-internal, not exported publicly): lists every service of a
// biller (ACTIVE and DISABLED) for ADMIN read/management endpoints.
async function listAllServicesForBiller(billerId) {
    await getBillerRowOr404(billerId);
    const rows = await servicesRepository.findServicesWithFieldsByBillerId(billerId, { activeOnly: false });
    return groupServiceRows(rows);
}

// Public: returns one ACTIVE service (under an ACTIVE biller) with inputFields.
async function getService(serviceId) {
    const rows = await servicesRepository.findServiceWithFieldsById(serviceId);
    if (rows.length === 0 || rows[0].status !== "ACTIVE") {
        throw new HttpError(404, "SERVICE_NOT_FOUND", "Service not found");
    }
    const biller = await billersRepository.findBillerById(rows[0].biller_id);
    if (!biller || biller.status !== "ACTIVE") {
        throw new HttpError(404, "SERVICE_NOT_FOUND", "Service not found");
    }
    return groupServiceRows(rows)[0];
}

// Private (Catalog-internal, not exported publicly): returns one service
// (any status, any biller status) with inputFields for ADMIN endpoints.
async function getServiceForAdmin(serviceId) {
    const rows = await getServiceRowsOr404(serviceId);
    return groupServiceRows(rows)[0];
}

// Creates a service, all its inputFields and the audit row in one transaction.
async function createService(actorAccountId, data = {}) {
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
        throw new HttpError(400, "VALIDATION_ERROR", "service data must be an object");
    }
    const billerId = requireNonEmptyString(data.billerId, "billerId");
    const name = requireNonEmptyString(data.name, "name");
    const category = validateEnum(data.category, SERVICE_CATEGORIES, "category");
    const description = data.description === undefined ? null : validateDescription(data.description);
    const inputFields = validateInputFields(data.inputFields);

    await getBillerRowOr404(billerId);

    let created;
    try {
        created = await withTransaction(async (client) => {
            const serviceRow = await servicesRepository.insertService(client, {
                billerId,
                name,
                category,
                description
            });
            for (const field of inputFields) {
                await servicesRepository.insertInputField(client, serviceRow.service_id, field);
            }
            await writeAudit(client, {
                actorAccountId,
                action: "SERVICE_CREATED",
                targetType: "Service",
                targetId: serviceRow.service_id,
                reason: `Service created: ${name} (${category}) for biller ${billerId}`
            });
            return serviceRow;
        });
    } catch (error) {
        throw mapUniqueViolation(error, true);
    }

    const rows = await servicesRepository.findServiceWithFieldsById(created.service_id);
    return groupServiceRows(rows)[0];
}

// Updates name/category/status/description (inputFields are never edited here)
// with its audit row in one transaction.
async function updateService(actorAccountId, serviceId, patch = {}) {
    if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
        throw new HttpError(400, "VALIDATION_ERROR", "patch must be an object");
    }
    if (patch.inputFields !== undefined) {
        throw new HttpError(400, "VALIDATION_ERROR", "inputFields cannot be updated through PATCH");
    }

    const cleanPatch = {};
    if (patch.name !== undefined) {
        cleanPatch.name = requireNonEmptyString(patch.name, "name");
    }
    if (patch.category !== undefined) {
        cleanPatch.category = validateEnum(patch.category, SERVICE_CATEGORIES, "category");
    }
    if (patch.status !== undefined) {
        cleanPatch.status = validateEnum(patch.status, SERVICE_STATUSES, "status");
    }
    if (patch.description !== undefined) {
        cleanPatch.description = validateDescription(patch.description);
    }
    if (Object.keys(cleanPatch).length === 0) {
        throw new HttpError(400, "VALIDATION_ERROR", "patch must include name, category, status and/or description");
    }

    await getServiceRowsOr404(serviceId);

    try {
        await withTransaction(async (client) => {
            const row = await servicesRepository.updateService(client, serviceId, cleanPatch);
            if (!row) {
                throw new HttpError(404, "SERVICE_NOT_FOUND", "Service not found");
            }
            await writeAudit(client, {
                actorAccountId,
                action: "SERVICE_UPDATED",
                targetType: "Service",
                targetId: serviceId,
                reason: cleanPatch.status !== undefined
                    ? `Service status updated to ${cleanPatch.status}`
                    : "Service updated"
            });
            return row;
        });
    } catch (error) {
        if (error && error.statusCode && error.code) {
            throw error;
        }
        throw mapUniqueViolation(error, false);
    }

    const rows = await servicesRepository.findServiceWithFieldsById(serviceId);
    return groupServiceRows(rows)[0];
}

module.exports = {
    listServices,
    listAllServicesForBiller,
    getService,
    getServiceForAdmin,
    createService,
    updateService
};
