const pool = require("../../../db/pool");

// Returns the given transaction client, or the shared pool when none is given.
function db(client) {
    return client || pool;
}

// Flat service + input-field projection (one row per field, null field_id when none).
const JOINED_COLUMNS = `
    s.service_id, s.biller_id, s.name, s.category, s.status, s.description,
    f.field_id, f.field_key, f.field_name, f.data_type, f.is_required,
    f.validation_rule, f.display_order`;

// Lists one biller's services with their input fields in a single JOIN query,
// ordered by service name, then field displayOrder.
async function findServicesWithFieldsByBillerId(billerId, { activeOnly = false } = {}, client) {
    const result = await db(client).query(
        `SELECT ${JOINED_COLUMNS}
         FROM service s
         LEFT JOIN service_input_field f ON f.service_id = s.service_id
         WHERE s.biller_id = $1${activeOnly ? " AND s.status = 'ACTIVE'" : ""}
         ORDER BY s.name ASC, s.service_id ASC, f.display_order ASC, f.field_id ASC`,
        [billerId]
    );
    return result.rows;
}

// Finds one service with its input fields in a single JOIN query (any status).
async function findServiceWithFieldsById(serviceId, client) {
    const result = await db(client).query(
        `SELECT ${JOINED_COLUMNS}
         FROM service s
         LEFT JOIN service_input_field f ON f.service_id = s.service_id
         WHERE s.service_id = $1
         ORDER BY f.display_order ASC, f.field_id ASC`,
        [serviceId]
    );
    return result.rows;
}

const SERVICE_COLUMNS = "service_id, biller_id, name, category, status, description";

// Inserts a service row (status defaults to ACTIVE) and returns it.
async function insertService(client, { billerId, name, category, description }) {
    const result = await db(client).query(
        `INSERT INTO service (biller_id, name, category, status, description)
         VALUES ($1, $2, $3, 'ACTIVE', $4)
         RETURNING ${SERVICE_COLUMNS}`,
        [billerId, name, category, description]
    );
    return result.rows[0];
}

// Inserts one service_input_field row and returns it.
async function insertInputField(client, serviceId, { fieldKey, fieldName, dataType, isRequired, validationRule, displayOrder }) {
    const result = await db(client).query(
        `INSERT INTO service_input_field (service_id, field_key, field_name, data_type, is_required, validation_rule, display_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING field_id, service_id, field_key, field_name, data_type, is_required, validation_rule, display_order`,
        [serviceId, fieldKey, fieldName, dataType, isRequired, validationRule, displayOrder]
    );
    return result.rows[0];
}

// Updates only the provided name/category/status/description fields and returns the row.
async function updateService(client, serviceId, patch) {
    const assignments = [];
    const values = [];

    if (patch.name !== undefined) {
        values.push(patch.name);
        assignments.push(`name = $${values.length}`);
    }
    if (patch.category !== undefined) {
        values.push(patch.category);
        assignments.push(`category = $${values.length}`);
    }
    if (patch.status !== undefined) {
        values.push(patch.status);
        assignments.push(`status = $${values.length}`);
    }
    if (patch.description !== undefined) {
        values.push(patch.description);
        assignments.push(`description = $${values.length}`);
    }

    values.push(serviceId);
    const result = await db(client).query(
        `UPDATE service SET ${assignments.join(", ")} WHERE service_id = $${values.length} RETURNING ${SERVICE_COLUMNS}`,
        values
    );
    return result.rows[0] || null;
}

module.exports = {
    findServicesWithFieldsByBillerId,
    findServiceWithFieldsById,
    insertService,
    insertInputField,
    updateService
};
