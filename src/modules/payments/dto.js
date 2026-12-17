const { formatEGP } = require("../../domain/money");

// Maps a payment DB row to its API object.
function toPaymentDto(row) {
    return {
        paymentId: row.payment_id,
        paymentReference: row.payment_reference,
        billerReference: row.biller_reference || null,
        status: row.status,
        billAmountEGP: formatEGP(row.bill_amount),
        serviceFeeEGP: formatEGP(row.service_fee),
        totalAmountEGP: formatEGP(row.total_amount),
        customerAccountId: row.customer_account_id,
        agentAccountId: row.agent_account_id || null,
        serviceId: row.service_id,
        failureReason: row.failure_reason || null,
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString()
    };
}

// Maps a payment_event DB row to its API object.
function toPaymentEventDto(row) {
    return {
        eventId: row.event_id,
        eventType: row.event_type,
        previousStatus: row.previous_status || null,
        newStatus: row.new_status,
        occurredAt: new Date(row.occurred_at).toISOString(),
        details: row.details || null
    };
}

// Maps a bill_inquiry DB row to its API object.
function toInquiryDto(row) {
    return {
        inquiryId: row.inquiry_id,
        serviceId: row.service_id,
        billAmountEGP: formatEGP(row.bill_amount),
        serviceFeeEGP: formatEGP(row.service_fee),
        totalAmountEGP: formatEGP(row.total_amount),
        createdAt: new Date(row.created_at).toISOString()
    };
}

// Maps an audit_log DB row to its API object.
function toAuditLogDto(row) {
    return {
        logId: row.log_id,
        actorAccountId: row.actor_account_id || null,
        action: row.action,
        targetType: row.target_type || null,
        targetId: row.target_id || null,
        reason: row.reason || null,
        details: row.details || null,
        occurredAt: new Date(row.occurred_at).toISOString()
    };
}

module.exports = { toPaymentDto, toPaymentEventDto, toInquiryDto, toAuditLogDto };
