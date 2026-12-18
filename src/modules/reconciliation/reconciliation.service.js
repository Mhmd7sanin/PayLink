const repository = require("./reconciliation.repository");
const { comparePayments, isSuccessfulPaymentResult } = require("./comparator");
const { toReportDto, toBatchSummaryDto, toDailySummaryDto, toDiscrepancyDto } = require("./dto");
const { DISCREPANCY_STATUSES } = require("./access");
const { HttpError, writeAudit, withTransaction } = require("../accounts");
const { parseEGP, formatEGP } = require("../../domain/money");
const { resolveSubmissionId } = require("./submission-id");

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// Validates a UUID path/body identifier or throws a 400 VALIDATION_ERROR.
function requireUuid(value, fieldName) {
    if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} must be a UUID`);
    }
    return value;
}

// Validates a YYYY-MM-DD calendar date string or throws a 400.
function requireDateString(value, fieldName) {
    if (typeof value !== "string" || !DATE_PATTERN.test(value)) {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} must be a date (YYYY-MM-DD)`);
    }
    const parsed = new Date(`${value}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} must be a valid calendar date`);
    }
    return value;
}

// Validates one settlement amount or throws a 400 INVALID_AMOUNT.
function requireAmountEGP(value, fieldName) {
    let amount;
    try {
        amount = parseEGP(value);
    } catch {
        throw new HttpError(400, "INVALID_AMOUNT", `${fieldName} is invalid: ${String(value)}`);
    }
    if (amount.isNegative()) {
        throw new HttpError(400, "INVALID_AMOUNT", `${fieldName} must not be negative: ${String(value)}`);
    }
    return formatEGP(amount);
}

// Validates and cleans a settlement submission into the internal DTO shape.
// References are identifiers: validated non-blank when present, stored and
// compared exactly (never trimmed or normalized) per Decision #1 Option B.
function validateSettlementInput(input) {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
        throw new HttpError(400, "VALIDATION_ERROR", "settlement submission must be an object");
    }

    const billerId = requireUuid(input.billerId, "billerId");
    const settlementDate = requireDateString(input.settlementDate, "settlementDate");

    let fileName = null;
    if (input.fileName !== undefined && input.fileName !== null) {
        if (typeof input.fileName !== "string") {
            throw new HttpError(400, "VALIDATION_ERROR", "fileName must be a string");
        }
        fileName = input.fileName === "" ? null : input.fileName;
    }

    if (!Array.isArray(input.entries)) {
        throw new HttpError(400, "VALIDATION_ERROR", "entries must be an array");
    }

    const entries = input.entries.map((entry, index) => {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
            throw new HttpError(400, "VALIDATION_ERROR", `entries[${index}] must be an object`);
        }
        if (typeof entry.billerReference !== "string" || entry.billerReference.trim() === "") {
            throw new HttpError(400, "VALIDATION_ERROR", `entries[${index}].billerReference must be a non-empty string`);
        }

        let paymentReference = null;
        if (entry.paymentReference !== undefined && entry.paymentReference !== null) {
            if (typeof entry.paymentReference !== "string" || entry.paymentReference.trim() === "") {
                throw new HttpError(400, "VALIDATION_ERROR", `entries[${index}].paymentReference must be a non-empty string`);
            }
            paymentReference = entry.paymentReference;
        }

        let paymentResult = null;
        if (entry.paymentResult !== undefined && entry.paymentResult !== null) {
            if (typeof entry.paymentResult !== "string") {
                throw new HttpError(400, "VALIDATION_ERROR", `entries[${index}].paymentResult must be a string`);
            }
            paymentResult = entry.paymentResult === "" ? null : entry.paymentResult;
        }

        return {
            paymentReference,
            billerReference: entry.billerReference,
            amountEGP: requireAmountEGP(entry.amountEGP, `entries[${index}].amountEGP`),
            paymentResult
        };
    });

    // Idempotency identity: explicit submissionId (producer/API supplied,
    // preserved across RabbitMQ redelivery) or a deterministic content hash
    // derived from the cleaned submission — never a random value, so a
    // retry of the identical submission resolves to the identical id.
    let submissionId = null;
    if (input.submissionId !== undefined && input.submissionId !== null) {
        if (typeof input.submissionId !== "string" || input.submissionId.trim() === "") {
            throw new HttpError(400, "VALIDATION_ERROR", "submissionId must be a non-empty string");
        }
        submissionId = input.submissionId;
    }
    if (submissionId === null) {
        submissionId = resolveSubmissionId({ billerId, settlementDate, entries });
    }

    return { billerId, settlementDate, fileName, submissionId, entries };
}

// Counts how many forward-pass discrepancies the comparator emits for one
// entry. Types, amounts and reasons come solely from comparePayments; this
// count only maps persisted discrepancy rows back to their settlement entry
// (the comparator output carries no entry index, by design).
function forwardDiscrepancyCount(entry, payment, isDuplicate) {
    if (entry.paymentReference === null || isDuplicate || !payment) {
        return 1;
    }
    let count = 0;
    if (!parseEGP(entry.amountEGP).equals(parseEGP(payment.billAmountEGP))) {
        count += 1;
    }
    if (payment.billerReference !== null && payment.billerReference !== undefined &&
        payment.billerReference !== entry.billerReference) {
        count += 1;
    }
    if (payment.status === "FAILED" && isSuccessfulPaymentResult(entry.paymentResult)) {
        count += 1;
    }
    return count;
}

// Submits one biller settlement batch: validates, runs the pure comparator
// against the relevant PayLink payments, and persists batch + entries +
// report + discrepancies atomically (one transaction; any failure rolls
// back everything). Discrepancies never rewrite payment states or move
// money. Returns the generated ReconciliationReport.
//
// Signature follows contracts.md: submitSettlement({ billerId, settlementDate,
// fileName, entries }); options.actorAccountId (audit/report attribution,
// from the authenticated caller) is optional — worker submissions pass none.
async function submitSettlement(input, { actorAccountId = null } = {}) {
    const clean = validateSettlementInput(input);
    const paymentReferences = clean.entries
        .map((entry) => entry.paymentReference)
        .filter((reference) => reference !== null);

    const report = await withTransaction(async (client) => {
        const biller = await repository.findBillerById(clean.billerId, client);
        if (!biller) {
            throw new HttpError(404, "BILLER_NOT_FOUND", "Biller not found");
        }

        // Idempotency gate (database-enforced): claim this submissionId
        // first. ON CONFLICT DO NOTHING waits out a concurrent inserter; on
        // conflict the winner's batch/report already exist, so return them
        // unchanged instead of creating a duplicate batch/report. This is
        // what makes RabbitMQ redelivery after commit-before-ACK safe.
        const batch = await repository.insertSettlementBatch(client, {
            billerId: clean.billerId,
            settlementDate: clean.settlementDate,
            fileName: clean.fileName,
            submissionId: clean.submissionId
        });
        if (!batch) {
            const existingBatch = await repository.findBatchBySubmissionId(clean.submissionId, client);
            const existingReport = existingBatch
                ? await repository.findReportByBatchId(existingBatch.batch_id, client)
                : null;
            if (!existingBatch || !existingReport) {
                throw new Error(`Duplicate submission ${clean.submissionId} has no persisted report`);
            }
            const existingDiscrepancies = await repository.findDiscrepanciesByReport(existingReport.report_id, client);
            return toReportDto(existingReport, existingDiscrepancies, clean.submissionId);
        }

        const paymentRows = await repository.findPaymentsForReconciliation(
            { billerId: clean.billerId, settlementDate: clean.settlementDate, paymentReferences },
            client
        );
        const paymentsByReference = new Map(paymentRows.map((row) => [row.payment_reference, row]));
        const comparatorPayments = paymentRows.map((row) => ({
            paymentReference: row.payment_reference,
            billerReference: row.biller_reference,
            billAmountEGP: formatEGP(row.bill_amount),
            totalAmountEGP: formatEGP(row.total_amount),
            status: row.status,
            alreadySettled: Boolean(row.already_settled)
        }));

        let comparison;
        try {
            comparison = comparePayments(comparatorPayments, clean.entries);
        } catch (error) {
            if (error instanceof TypeError || error instanceof RangeError) {
                throw new HttpError(400, "VALIDATION_ERROR", error.message);
            }
            throw error;
        }

        const matchedReferences = new Set(comparison.matched.map((m) => m.paymentReference));
        const referenceCounts = new Map();
        for (const entry of clean.entries) {
            if (entry.paymentReference !== null) {
                referenceCounts.set(entry.paymentReference,
                    (referenceCounts.get(entry.paymentReference) ?? 0) + 1);
            }
        }

        const insertedEntries = [];
        for (const entry of clean.entries) {
            const isMatched = entry.paymentReference !== null &&
                matchedReferences.has(entry.paymentReference);
            const paymentRow = entry.paymentReference !== null
                ? paymentsByReference.get(entry.paymentReference)
                : undefined;
            const row = await repository.insertSettlementEntry(client, {
                batchId: batch.batch_id,
                matchedPaymentId: isMatched ? paymentRow.payment_id : null,
                paymentReference: entry.paymentReference,
                billerReference: entry.billerReference,
                amountEGP: entry.amountEGP,
                paymentResult: entry.paymentResult,
                matchStatus: isMatched ? "MATCHED" : "DIFFERENCE"
            });
            insertedEntries.push(row);
        }

        const insertedReport = await repository.insertReport(client, {
            batchId: batch.batch_id,
            generatedByAccountId: actorAccountId,
            reportDate: clean.settlementDate
        });

        // Forward discrepancies arrive in entry order, then reverse-pass
        // MISSING_SETTLEMENT_ENTRY rows. Map each forward row to its entry
        // (or none) using the per-entry counts; payment ids come from the
        // referenced payment when one exists.
        let cursor = 0;
        for (let index = 0; index < clean.entries.length; index += 1) {
            const entry = clean.entries[index];
            const paymentRow = entry.paymentReference !== null
                ? paymentsByReference.get(entry.paymentReference)
                : undefined;
            const payment = paymentRow ? {
                billAmountEGP: formatEGP(paymentRow.bill_amount),
                billerReference: paymentRow.biller_reference,
                status: paymentRow.status
            } : undefined;
            const isDuplicate = entry.paymentReference !== null &&
                (referenceCounts.get(entry.paymentReference) ?? 0) > 1;
            const count = forwardDiscrepancyCount(entry, payment, isDuplicate);
            for (let i = 0; i < count; i += 1) {
                const discrepancy = comparison.discrepancies[cursor];
                cursor += 1;
                if (discrepancy) {
                    await repository.insertDiscrepancy(client, {
                        reportId: insertedReport.report_id,
                        paymentId: discrepancy.paymentReference && paymentsByReference.has(discrepancy.paymentReference)
                            ? paymentsByReference.get(discrepancy.paymentReference).payment_id
                            : null,
                        settlementEntryId: insertedEntries[index].settlement_entry_id,
                        discrepancyType: discrepancy.discrepancyType,
                        expectedAmountEGP: discrepancy.expectedAmountEGP,
                        actualAmountEGP: discrepancy.actualAmountEGP,
                        reason: discrepancy.reason
                    });
                }
            }
        }
        for (; cursor < comparison.discrepancies.length; cursor += 1) {
            const discrepancy = comparison.discrepancies[cursor];
            await repository.insertDiscrepancy(client, {
                reportId: insertedReport.report_id,
                paymentId: discrepancy.paymentReference && paymentsByReference.has(discrepancy.paymentReference)
                    ? paymentsByReference.get(discrepancy.paymentReference).payment_id
                    : null,
                settlementEntryId: null,
                discrepancyType: discrepancy.discrepancyType,
                expectedAmountEGP: discrepancy.expectedAmountEGP,
                actualAmountEGP: discrepancy.actualAmountEGP,
                reason: discrepancy.reason
            });
        }

        await repository.updateSettlementBatchStatus(client, batch.batch_id, "PROCESSED");

        await writeAudit(client, {
            actorAccountId,
            action: "SETTLEMENT_PROCESSED",
            targetType: "SettlementBatch",
            targetId: batch.batch_id,
            reason: `Settlement batch processed for ${clean.settlementDate}: ` +
                `${comparison.summary.matchedCount} matched, ${comparison.summary.discrepancyCount} discrepanc${comparison.summary.discrepancyCount === 1 ? "y" : "ies"}`
        });

        const discrepancyRows = await repository.findDiscrepanciesByReport(insertedReport.report_id, client);
        return toReportDto(insertedReport, discrepancyRows, clean.submissionId);
    });

    return report;
}

// Returns one persisted report with its discrepancies, or throws 404.
async function getReport(reportId) {
    requireUuid(reportId, "reportId");
    const report = await repository.findReportById(reportId);
    if (!report) {
        throw new HttpError(404, "REPORT_NOT_FOUND", "Reconciliation report not found");
    }
    const [discrepancyRows, entryRows] = await Promise.all([
        repository.findDiscrepanciesByReport(reportId),
        repository.findSettlementEntriesByBatch(report.batch_id)
    ]);
    return toReportDto(report, discrepancyRows, undefined, entryRows);
}

// Closes (RESOLVED/IGNORED) or reopens (OPEN) one discrepancy, keeping the
// who/when/why trail and an audit row. Support/admin work; agents only view.
async function resolveDiscrepancy(discrepancyId, { resolution, note } = {}, { actorAccountId = null } = {}) {
    requireUuid(discrepancyId, "discrepancyId");
    if (!DISCREPANCY_STATUSES.includes(resolution)) {
        throw new HttpError(
            400,
            "VALIDATION_ERROR",
            `resolution must be one of: ${DISCREPANCY_STATUSES.join(", ")}`
        );
    }

    const existing = await repository.findDiscrepancyById(discrepancyId);
    if (!existing) {
        throw new HttpError(404, "DISCREPANCY_NOT_FOUND", "Reconciliation discrepancy not found");
    }

    const resolved = await withTransaction(async (client) => {
        const row = await repository.updateDiscrepancyResolution(client, discrepancyId, {
            status: resolution,
            note: note || null,
            // Reopening clears the trail; only a close records the resolver.
            resolvedBy: resolution === "OPEN" ? null : actorAccountId
        });
        await writeAudit(client, {
            actorAccountId,
            action: resolution === "OPEN" ? "RECONCILIATION_DISCREPANCY_REOPENED" : "RECONCILIATION_DISCREPANCY_CLOSED",
            targetType: "ReconciliationDiscrepancy",
            targetId: discrepancyId,
            reason: note || `Marked ${resolution}`,
            details: JSON.stringify({ resolution, reportId: existing.report_id, discrepancyType: existing.discrepancy_type })
        });
        return row;
    });

    return toDiscrepancyDto(resolved);
}

// Returns per-biller totals for one date (defaults to today, UTC).
async function getDailySummary(date) {
    const reportDate = date === undefined || date === null || date === ""
        ? new Date().toISOString().slice(0, 10)
        : requireDateString(date, "date");
    const rows = await repository.findDailySummaryRows(reportDate);
    return toDailySummaryDto(reportDate, rows);
}

// Lists settlement batches newest first with report links and counts.
async function listSettlementBatches() {
    const rows = await repository.listSettlementBatches();
    return rows.map(toBatchSummaryDto);
}

module.exports = { submitSettlement, getReport, getDailySummary, listSettlementBatches, resolveDiscrepancy };
