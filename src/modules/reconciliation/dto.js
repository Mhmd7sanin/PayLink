const { formatEGP, sumEGP, subtractEGP } = require("../../domain/money");

// Formats a DATE-like value (text 'YYYY-MM-DD' from SQL casts, or a Date).
function formatDate(value) {
    if (value === null || value === undefined) {
        return null;
    }
    if (typeof value === "string") {
        return value.slice(0, 10);
    }
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
}

function moneyOrNull(value) {
    return value === null || value === undefined ? null : formatEGP(value);
}

// Maps a discrepancy DB row to its API object.
function toDiscrepancyDto(row) {
    return {
        discrepancyId: row.discrepancy_id,
        paymentId: row.payment_id || null,
        settlementEntryId: row.settlement_entry_id || null,
        paymentReference: row.payment_reference || null,
        billerReference: row.biller_reference || null,
        discrepancyType: row.discrepancy_type,
        expectedAmountEGP: moneyOrNull(row.expected_amount),
        actualAmountEGP: moneyOrNull(row.actual_amount),
        reason: row.reason || null,
        status: row.status,
        resolutionNote: row.resolution_note || null,
        resolvedByAccountId: row.resolved_by || null,
        resolvedAt: row.resolved_at ? new Date(row.resolved_at).toISOString() : null
    };
}

// Maps one settlement entry, with the payment it references when known.
function toSettlementEntryDto(row) {
    return {
        settlementEntryId: row.settlement_entry_id,
        paymentReference: row.payment_reference,
        billerReference: row.biller_reference || null,
        amountEGP: moneyOrNull(row.amount),
        paymentResult: row.payment_result || null,
        matchStatus: row.match_status,
        payment: row.payment_id
            ? {
                  paymentId: row.payment_id,
                  status: row.payment_status,
                  billAmountEGP: moneyOrNull(row.bill_amount),
                  serviceFeeEGP: moneyOrNull(row.service_fee),
                  totalAmountEGP: moneyOrNull(row.total_amount),
                  createdAt: row.payment_created_at ? new Date(row.payment_created_at).toISOString() : null,
                  customerName: row.customer_name || null,
                  customerPhone: row.customer_phone || null,
                  serviceName: row.service_name || null,
                  billerName: row.biller_name || null,
                  billerCode: row.biller_code || null
              }
            : null
    };
}

// Maps a report DB row plus its discrepancy rows to the API report object.
// submission_id comes from the report row when joined, else 3rd argument.
function toReportDto(reportRow, discrepancyRows, submissionId, entryRows = []) {
    return {
        reportId: reportRow.report_id,
        batchId: reportRow.batch_id,
        submissionId: reportRow.submission_id ?? submissionId ?? null,
        reportDate: formatDate(reportRow.report_date),
        status: reportRow.status,
        generatedAt: reportRow.generated_at ? new Date(reportRow.generated_at).toISOString() : null,
        entries: (entryRows || []).map(toSettlementEntryDto),
        discrepancies: (discrepancyRows || []).map(toDiscrepancyDto)
    };
}

// Maps a settlement batch listing row to its API object.
function toBatchSummaryDto(row) {
    return {
        batchId: row.batch_id,
        billerId: row.biller_id,
        settlementDate: formatDate(row.settlement_date),
        submissionId: row.submission_id || null,
        status: row.status,
        receivedAt: row.received_at ? new Date(row.received_at).toISOString() : null,
        reportId: row.report_id || null,
        discrepancyCount: row.discrepancy_count === null || row.discrepancy_count === undefined
            ? null
            : Number(row.discrepancy_count)
    };
}

// Maps daily-summary aggregate rows to the API object. netFeeIncomeEGP is
// what PayLink keeps from the fee: collected fees minus agent commissions
// (exact decimal subtraction, never floats).
function toDailySummaryDto(date, rows) {
    const billers = rows.map((row) => {
        const totalFeesEGP = formatEGP(row.total_fees);
        const totalCommissionsEGP = formatEGP(row.total_commissions);
        return {
            billerId: row.biller_id,
            billerCode: row.biller_code,
            paymentCount: Number(row.payment_count),
            totalFeesEGP,
            totalCommissionsEGP,
            netFeeIncomeEGP: formatEGP(subtractEGP(totalFeesEGP, totalCommissionsEGP)),
            failureCount: Number(row.failure_count)
        };
    });

    const totalFees = sumEGP(billers.map((biller) => biller.totalFeesEGP));
    const totalCommissions = sumEGP(billers.map((biller) => biller.totalCommissionsEGP));

    return {
        reportDate: date,
        billers,
        totals: {
            paymentCount: billers.reduce((count, biller) => count + biller.paymentCount, 0),
            totalFeesEGP: formatEGP(totalFees),
            totalCommissionsEGP: formatEGP(totalCommissions),
            netFeeIncomeEGP: formatEGP(totalFees.minus(totalCommissions)),
            failureCount: billers.reduce((count, biller) => count + biller.failureCount, 0)
        }
    };
}

module.exports = { formatDate, toDiscrepancyDto, toReportDto, toBatchSummaryDto, toDailySummaryDto };
