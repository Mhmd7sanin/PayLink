const pool = require("../../db/pool");

// Reconciliation-owned persistence (settlement_batch, settlement_entry,
// reconciliation_report, reconciliation_discrepancy). Other modules' tables
// (biller, payment, service, commission) are only read here, never written.
// Every function accepts an optional transaction client; SQL is parameterized.

function db(client) {
    return client || pool;
}

// Finds a biller row by id (read-only existence check), or null.
async function findBillerById(billerId, client) {
    const result = await db(client).query(
        "SELECT biller_id, biller_code, name, status FROM biller WHERE biller_id = $1",
        [billerId]
    );
    return result.rows[0] || null;
}

// Inserts a settlement batch (status RECEIVED until processed) and returns
// it, or null when the submissionId already exists (idempotent retry /
// RabbitMQ redelivery). Uniqueness is enforced by the
// one_batch_per_submission partial unique index; ON CONFLICT DO NOTHING
// waits for a concurrent inserter to commit or roll back, so the caller can
// then read the winner's batch — no application-level race window.
async function insertSettlementBatch(client, { billerId, settlementDate, fileName, submissionId }) {
    const result = await db(client).query(
        `INSERT INTO settlement_batch (biller_id, settlement_date, file_name, submission_id, status)
         VALUES ($1, $2, $3, $4, 'RECEIVED')
         ON CONFLICT (submission_id) WHERE submission_id IS NOT NULL DO NOTHING
         RETURNING batch_id, biller_id, settlement_date::text AS settlement_date, file_name,
                   submission_id, status, received_at`,
        [billerId, settlementDate, fileName, submissionId]
    );
    return result.rows[0] || null;
}

// Finds a settlement batch by its submission id (idempotent-retry lookup).
async function findBatchBySubmissionId(submissionId, client) {
    const result = await db(client).query(
        `SELECT batch_id, biller_id, settlement_date::text AS settlement_date, file_name,
                submission_id, status, received_at
         FROM settlement_batch WHERE submission_id = $1`,
        [submissionId]
    );
    return result.rows[0] || null;
}

// Finds the report row for a batch, or null when none exists yet.
async function findReportByBatchId(batchId, client) {
    const result = await db(client).query(
        `SELECT report_id, batch_id, generated_by_account_id,
                report_date::text AS report_date, status, generated_at
         FROM reconciliation_report WHERE batch_id = $1`,
        [batchId]
    );
    return result.rows[0] || null;
}

// Updates a settlement batch status (RECEIVED -> PROCESSED) within the caller tx.
async function updateSettlementBatchStatus(client, batchId, status) {
    await db(client).query(
        "UPDATE settlement_batch SET status = $2 WHERE batch_id = $1",
        [batchId, status]
    );
}

// Inserts one settlement entry with its submitted paymentReference (Option B
// primary match key) and returns the row including its generated id.
async function insertSettlementEntry(client, {
    batchId,
    matchedPaymentId,
    paymentReference,
    billerReference,
    amountEGP,
    paymentResult,
    matchStatus
}) {
    const result = await db(client).query(
        `INSERT INTO settlement_entry
             (batch_id, matched_payment_id, payment_reference, biller_reference, amount, payment_result, match_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING settlement_entry_id, batch_id, matched_payment_id, payment_reference,
                   biller_reference, amount::text AS amount, payment_result, match_status`,
        [batchId, matchedPaymentId, paymentReference, billerReference, amountEGP, paymentResult, matchStatus]
    );
    return result.rows[0];
}

// Fetches the PayLink payments relevant to one daily settlement: payments of
// the biller (via service) created on the settlement date, plus any payment
// explicitly referenced by a settlement entry (so a referenced payment is
// judged on its merits instead of a blanket PAYMENT_NOT_FOUND). Read-only.
//
// Biller settlement files may arrive as several incremental batches for the
// same biller and date (the mock simulator sends only the payments recorded
// since its previous file). A date-scoped payment that already has a
// settlement entry in an earlier PROCESSED batch for the same biller and
// settlement date was settled by that batch, so it is excluded here instead
// of being re-flagged MISSING_SETTLEMENT_ENTRY by every later batch. The
// exclusion is scoped to the same biller + date only, and never applies to
// the referenced branch: a payment explicitly referenced by the current
// batch is always returned and judged on its merits. (The current batch is
// inserted as RECEIVED before this query and has no entries yet, so it can
// never exclude its own payments.)
//
// The day is the Africa/Cairo business day (the same boundary as the daily
// summary and the fraud daily limit). already_settled says an earlier batch
// already has an entry for the payment, so an explicitly referenced one is
// flagged by the comparator instead of being matched (and settled) twice.
async function findPaymentsForReconciliation({ billerId, settlementDate, paymentReferences }, client) {
    const result = await db(client).query(
        `SELECT p.payment_id, p.payment_reference, p.biller_reference,
                p.bill_amount::text AS bill_amount, p.service_fee::text AS service_fee, p.total_amount::text AS total_amount,
                p.status, p.service_id,
                EXISTS (SELECT 1 FROM settlement_entry se WHERE se.payment_reference = p.payment_reference) AS already_settled
         FROM payment p
         JOIN service s ON s.service_id = p.service_id
         WHERE ((s.biller_id = $1
                AND p.created_at >= ($2::date::timestamp AT TIME ZONE 'Africa/Cairo')
                AND p.created_at < (($2::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'Africa/Cairo')
                AND NOT EXISTS (
                    SELECT 1
                    FROM settlement_entry prior_entry
                    JOIN settlement_batch prior_batch
                      ON prior_batch.batch_id = prior_entry.batch_id
                    WHERE prior_batch.biller_id = $1
                      AND prior_batch.settlement_date = $2::date
                      AND prior_batch.status = 'PROCESSED'
                      AND prior_entry.payment_reference = p.payment_reference
                ))
            OR p.payment_reference = ANY($3::text[]))
         ORDER BY p.created_at ASC, p.payment_reference ASC`,
        [billerId, settlementDate, paymentReferences]
    );
    return result.rows;
}

// Inserts the reconciliation report for a batch and returns it.
async function insertReport(client, { batchId, generatedByAccountId, reportDate }) {
    const result = await db(client).query(
        `INSERT INTO reconciliation_report (batch_id, generated_by_account_id, report_date, status)
         VALUES ($1, $2, $3, 'GENERATED')
         RETURNING report_id, batch_id, report_date::text AS report_date, status, generated_at`,
        [batchId, generatedByAccountId, reportDate]
    );
    return result.rows[0];
}

// Inserts one discrepancy row (OPEN for support) and returns it.
async function insertDiscrepancy(client, {
    reportId,
    paymentId,
    settlementEntryId,
    discrepancyType,
    expectedAmountEGP,
    actualAmountEGP,
    reason
}) {
    const result = await db(client).query(
        `INSERT INTO reconciliation_discrepancy
             (report_id, payment_id, settlement_entry_id, discrepancy_type, expected_amount, actual_amount, reason, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'OPEN')
         RETURNING discrepancy_id, report_id, payment_id, settlement_entry_id, discrepancy_type,
                   expected_amount::text AS expected_amount, actual_amount::text AS actual_amount, reason, status`,
        [reportId, paymentId, settlementEntryId, discrepancyType, expectedAmountEGP, actualAmountEGP, reason]
    );
    return result.rows[0];
}

// Finds a report row by id (with its batch submission id), or null.
async function findReportById(reportId, client) {
    const result = await db(client).query(
        `SELECT r.report_id, r.batch_id, r.generated_by_account_id,
                r.report_date::text AS report_date, r.status, r.generated_at,
                sb.submission_id
         FROM reconciliation_report r
         LEFT JOIN settlement_batch sb ON sb.batch_id = r.batch_id
         WHERE r.report_id = $1`,
        [reportId]
    );
    return result.rows[0] || null;
}

// Lists a batch's settlement entries with whatever PayLink knows about each
// referenced payment (customer, service, biller). Unmatched references keep
// their file data and a null payment.
async function findSettlementEntriesByBatch(batchId, client) {
    const result = await db(client).query(
        `SELECT se.settlement_entry_id, se.payment_reference, se.biller_reference,
                se.amount::text AS amount, se.payment_result, se.match_status,
                p.payment_id, p.status AS payment_status,
                p.bill_amount::text AS bill_amount, p.service_fee::text AS service_fee, p.total_amount::text AS total_amount,
                p.created_at AS payment_created_at,
                u.full_name AS customer_name, u.phone AS customer_phone,
                sv.name AS service_name, b.name AS biller_name, b.biller_code
         FROM settlement_entry se
         LEFT JOIN payment p ON p.payment_reference = se.payment_reference
         LEFT JOIN account a ON a.account_id = p.customer_account_id
         LEFT JOIN app_user u ON u.user_id = a.user_id
         LEFT JOIN service sv ON sv.service_id = p.service_id
         LEFT JOIN biller b ON b.biller_id = sv.biller_id
         WHERE se.batch_id = $1
         ORDER BY se.payment_reference, se.settlement_entry_id`,
        [batchId]
    );
    return result.rows;
}

// Lists a report's discrepancies (with the payment/settlement references they
// relate to, resolved read-only) for support display.
async function findDiscrepanciesByReport(reportId, client) {
    const result = await db(client).query(
        `SELECT d.discrepancy_id, d.payment_id, d.settlement_entry_id, d.discrepancy_type,
                d.expected_amount::text AS expected_amount,
                d.actual_amount::text AS actual_amount, d.reason, d.status,
                d.resolved_by, d.resolved_at, d.resolution_note,
                COALESCE(p.payment_reference, se.payment_reference) AS payment_reference,
                se.biller_reference AS biller_reference
         FROM reconciliation_discrepancy d
         LEFT JOIN payment p ON p.payment_id = d.payment_id
         LEFT JOIN settlement_entry se ON se.settlement_entry_id = d.settlement_entry_id
         WHERE d.report_id = $1`,
        [reportId]
    );
    return result.rows;
}

// Loads one discrepancy row (any status) by id.
async function findDiscrepancyById(discrepancyId, client) {
    const result = await db(client).query(
        `SELECT discrepancy_id, report_id, payment_id, settlement_entry_id, discrepancy_type,
                expected_amount::text AS expected_amount, actual_amount::text AS actual_amount,
                reason, status, resolved_by, resolved_at, resolution_note
         FROM reconciliation_discrepancy
         WHERE discrepancy_id = $1`,
        [discrepancyId]
    );
    return result.rows[0] || null;
}

// Sets a discrepancy's status (and its resolution trail). Reopening clears
// the resolution fields; closing stamps who/when/why.
async function updateDiscrepancyResolution(client, discrepancyId, { status, note = null, resolvedBy = null }) {
    const result = await db(client).query(
        `UPDATE reconciliation_discrepancy
         SET status = $2,
             resolution_note = $3,
             resolved_by = $4::uuid,
             resolved_at = CASE WHEN $2 = 'OPEN' THEN NULL ELSE now() END
         WHERE discrepancy_id = $1
         RETURNING discrepancy_id, report_id, payment_id, settlement_entry_id, discrepancy_type,
                   expected_amount::text AS expected_amount, actual_amount::text AS actual_amount,
                   reason, status, resolved_by, resolved_at, resolution_note`,
        [discrepancyId, status, note, resolvedBy]
    );
    return result.rows[0];
}

// Lists settlement batches newest first with their report id and discrepancy
// count (Admin Console batch investigation).
async function listSettlementBatches(client) {
    const result = await db(client).query(
        `SELECT sb.batch_id, sb.biller_id, sb.settlement_date::text AS settlement_date,
                sb.submission_id, sb.status, sb.received_at, rr.report_id,
                COUNT(rd.discrepancy_id)::int AS discrepancy_count
         FROM settlement_batch sb
         LEFT JOIN reconciliation_report rr ON rr.batch_id = sb.batch_id
         LEFT JOIN reconciliation_discrepancy rd ON rd.report_id = rr.report_id
         GROUP BY sb.batch_id, sb.biller_id, sb.settlement_date, sb.submission_id, sb.status, sb.received_at, rr.report_id
         ORDER BY sb.received_at DESC, sb.batch_id DESC`
    );
    return result.rows;
}

// Per-biller daily totals computed from payment/commission rows (no summary
// table): paymentCount = payments created that day; totalFeesEGP = captured
// fees (COMPLETED only; failed holds are released, never captured);
// totalCommissionsEGP = commission rows of that day's payments; failureCount
// = FAILED or REFUNDED payments that day. NUMERIC sums stay exact in SQL.
// The day is the Africa/Cairo business day (same boundary as the fraud daily
// limit): payments made just after midnight Cairo time are stored on the
// previous UTC date, so a UTC day would file them under yesterday.
async function findDailySummaryRows(date, client) {
    const result = await db(client).query(
        `SELECT b.biller_id, b.biller_code,
                COUNT(p.payment_id)::int AS payment_count,
                COALESCE(SUM(p.service_fee) FILTER (WHERE p.status = 'COMPLETED'), 0)::text AS total_fees,
                COALESCE(SUM(c.amount), 0)::text AS total_commissions,
                COUNT(*) FILTER (WHERE p.status IN ('FAILED', 'REFUNDED'))::int AS failure_count
         FROM payment p
         JOIN service s ON s.service_id = p.service_id
         JOIN biller b ON b.biller_id = s.biller_id
         LEFT JOIN commission c ON c.payment_id = p.payment_id
         WHERE p.created_at >= ($1::date::timestamp AT TIME ZONE 'Africa/Cairo')
           AND p.created_at < (($1::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'Africa/Cairo')
         GROUP BY b.biller_id, b.biller_code
         ORDER BY b.biller_code ASC`,
        [date]
    );
    return result.rows;
}

module.exports = {
    findBillerById,
    insertSettlementBatch,
    findBatchBySubmissionId,
    findReportByBatchId,
    updateSettlementBatchStatus,
    insertSettlementEntry,
    findPaymentsForReconciliation,
    insertReport,
    insertDiscrepancy,
    findReportById,
    findDiscrepanciesByReport,
    findSettlementEntriesByBatch,
    findDiscrepancyById,
    updateDiscrepancyResolution,
    listSettlementBatches,
    findDailySummaryRows
};
