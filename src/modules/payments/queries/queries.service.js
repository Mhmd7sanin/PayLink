const repository = require("../payments.repository");
const { toPaymentDto, toPaymentEventDto, toAuditLogDto } = require("../dto");
const { paymentsError } = require("../errors");
const { poolClient } = require("../shared");

// Returns one payment by reference (404 when missing).
async function getPaymentByReference(paymentReference, deps = {}) {
    const row = await repository.findPaymentByReference(paymentReference, poolClient(deps));
    if (!row) {
        throw paymentsError(404, "PAYMENT_NOT_FOUND", `Payment not found: ${paymentReference}`);
    }
    return toPaymentDto(row);
}

// Returns a payment plus its full state-event history (support view).
async function getPaymentHistory(paymentReference, deps = {}) {
    const row = await repository.findPaymentByReference(paymentReference, poolClient(deps));
    if (!row) {
        throw paymentsError(404, "PAYMENT_NOT_FOUND", `Payment not found: ${paymentReference}`);
    }
    const events = await repository.listPaymentEvents(row.payment_id, poolClient(deps));
    return {
        payment: toPaymentDto(row),
        events: events.map(toPaymentEventDto)
    };
}

// Returns the audit trail (who/when/why) for one payment, oldest first.
async function getPaymentAudit(paymentReference, deps = {}) {
    const row = await repository.findPaymentByReference(paymentReference, poolClient(deps));
    if (!row) {
        throw paymentsError(404, "PAYMENT_NOT_FOUND", `Payment not found: ${paymentReference}`);
    }
    const auditRows = await repository.listPaymentAudit(row.payment_id, poolClient(deps));
    return auditRows.map(toAuditLogDto);
}

module.exports = { getPaymentByReference, getPaymentHistory, getPaymentAudit };
