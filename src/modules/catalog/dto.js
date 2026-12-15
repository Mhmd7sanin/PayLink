// Maps a biller DB row to its API object.
function toBillerDto(row) {
    return {
        billerId: row.biller_id,
        billerCode: row.biller_code,
        name: row.name,
        status: row.status,
        createdAt: row.created_at ? new Date(row.created_at).toISOString() : null
    };
}

// Maps a service_input_field DB row to its API object.
function toInputFieldDto(row) {
    return {
        fieldKey: row.field_key,
        fieldName: row.field_name,
        dataType: row.data_type,
        isRequired: row.is_required,
        validationRule: row.validation_rule || null,
        displayOrder: row.display_order
    };
}

// Maps a service DB row plus its input-field rows to its API object.
function toServiceDto(serviceRow, inputFieldRows) {
    return {
        serviceId: serviceRow.service_id,
        billerId: serviceRow.biller_id,
        name: serviceRow.name,
        category: serviceRow.category,
        status: serviceRow.status,
        description: serviceRow.description || null,
        inputFields: inputFieldRows.map(toInputFieldDto)
    };
}

// Groups flat service LEFT JOIN input-field rows into Service objects.
// Rows must arrive ordered by service, then displayOrder (repository-owned).
function groupServiceRows(rows) {
    const services = [];
    const byServiceId = new Map();

    for (const row of rows) {
        let entry = byServiceId.get(row.service_id);
        if (!entry) {
            entry = { serviceRow: row, inputFieldRows: [] };
            byServiceId.set(row.service_id, entry);
            services.push(entry);
        }
        if (row.field_id !== null && row.field_id !== undefined) {
            entry.inputFieldRows.push(row);
        }
    }

    return services.map((entry) => toServiceDto(entry.serviceRow, entry.inputFieldRows));
}

module.exports = { toBillerDto, toInputFieldDto, toServiceDto, groupServiceRows };
