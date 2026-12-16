const accounts = require("../../accounts");
const repository = require("../payments.repository");
const { toPaymentDto } = require("../dto");
const { paymentsError, withTransaction } = require("../errors");
const {
    publishPaymentCompleted,
    publishPaymentFailed,
    publishPaymentUnknown
} = require("../publisher");
const { completeInTx } = require("./complete");
const { failInTx } = require("./fail");
const { transitionInTx } = require("./transitions");
const {
    poolClient,
    resolveBillerCode,
    getServiceAdapter,
    mapAdapterError,
    isUnknownOutcomeError,
    outcomeFromAdapterResult
} = require("../shared");

const UNKNOWN_RETRY_DELAYS_MINUTES = Object.freeze([1, 5, 15]);

// Single entry for every biller outcome (sync pay, callback, retry query).
async function handleBillerResult({ paymentReference, outcome, reason = null, billerReference = null, externalEventId = null, source = "SYNC", actorAccountId = null } = {}, deps = {}) {
    if (!paymentReference) {
        throw paymentsError(400, "VALIDATION_ERROR", "paymentReference is required");
    }

    const outcomeKey = String(outcome || "").toUpperCase();
    const normalized = outcomeKey === "SUCCESS" || outcomeKey === "PAID" ? "SUCCEEDED" : outcomeKey;

    // Duplicate callback/retry delivery: ignore + log, change nothing.
    if (externalEventId) {
        const existing = await repository.findPaymentEventByExternalId(externalEventId, poolClient(deps));
        if (existing) {
            await accounts.writeAudit(null, {
                actorAccountId,
                paymentId: existing.payment_id,
                action: "DUPLICATE_BILLER_EVENT_IGNORED",
                targetType: "Payment",
                targetId: paymentReference,
                externalEventId,
                reason: `Duplicate ${source} event ignored`
            }).catch(() => {});
            const current = await repository.findPaymentByReference(paymentReference, poolClient(deps));
            return toPaymentDto(current);
        }
    }

    const paymentRow = await repository.findPaymentByReference(paymentReference, poolClient(deps));
    if (!paymentRow) {
        throw paymentsError(404, "PAYMENT_NOT_FOUND", `Payment not found: ${paymentReference}`);
    }

    const payment = toPaymentDto(paymentRow);

    if (["COMPLETED", "REJECTED", "REFUNDED"].includes(payment.status)) {
        return payment; // final states never move again
    }

    if (normalized === "SUCCEEDED") {
        if (payment.status === "INITIATED" || payment.status === "FUNDS_HELD") {
            throw paymentsError(409, "INVALID_PAYMENT_STATE", `Cannot complete payment in ${payment.status} without a hold`);
        }
        const updated = await withTransaction((client) =>
            completeInTx(client, paymentRow, { billerReference, actorAccountId })
        );
        const dto = toPaymentDto(updated);
        await publishPaymentCompleted(dto);
        return dto;
    }

    if (normalized === "REFUSED") {
        if (payment.status === "INITIATED") {
            const updated = await withTransaction((client) =>
                transitionInTx(client, paymentRow, "REJECTED", { actorAccountId, reason, eventType: "REJECTED" })
            );
            return toPaymentDto(updated);
        }
        const updated = await withTransaction((client) =>
            failInTx(client, paymentRow, { reason: reason || "Biller refused the payment", actorAccountId })
        );
        const dto = toPaymentDto(updated);
        await publishPaymentFailed(dto, reason);
        return dto;
    }

    // UNKNOWN / PENDING: stay held, never refund automatically.
    if (payment.status === "SENT_TO_BILLER") {
        const updated = await withTransaction((client) =>
            transitionInTx(client, paymentRow, "UNKNOWN", {
                actorAccountId,
                reason: reason || "Biller outcome unknown",
                billerReference,
                eventType: "UNKNOWN"
            })
        );
        const dto = toPaymentDto(updated);
        await publishPaymentUnknown(dto, reason);
        return dto;
    }

    return payment;
}

// Re-queries one UNKNOWN payment via its adapter and applies the result.
async function queryUnknownPayment(paymentId, deps = {}) {
    const paymentRow = await repository.findPaymentById(paymentId, poolClient(deps));
    if (!paymentRow) {
        throw paymentsError(404, "PAYMENT_NOT_FOUND", "Payment not found");
    }
    if (paymentRow.status !== "UNKNOWN") {
        return toPaymentDto(paymentRow);
    }

    const resolved = await resolveBillerCode(paymentRow.service_id);
    const adapter = await getServiceAdapter(resolved, deps);
    const payment = toPaymentDto(paymentRow);

    let result;
    try {
        result = await adapter.queryStatus({
            paymentReference: payment.paymentReference,
            billerReference: payment.billerReference || undefined
        });
    } catch (error) {
        if (isUnknownOutcomeError(error)) {
            return payment; // still unknown — stays held for next retry/settlement
        }
        throw mapAdapterError(error, "BILLER_QUERY_FAILED");
    }

    const outcome = outcomeFromAdapterResult(result);
    if (outcome === "UNKNOWN") {
        return payment;
    }

    return handleBillerResult(
        {
            paymentReference: payment.paymentReference,
            outcome,
            reason: result.reason || null,
            billerReference: result.billerReference || null,
            externalEventId: result.externalEventId || null,
            source: "RETRY_QUERY"
        },
        deps
    );
}

// Schedules/executes UNKNOWN retries at 1/5/15 minutes (Command pattern).
async function retryUnknownPayments(deps = {}) {
    const now = deps.now || new Date();
    const client = poolClient(deps);
    const rows = await repository.findUnknownPayments(client, deps.limit || 50);
    const results = [];

    for (const row of rows) {
        const updatedAt = new Date(row.updated_at).getTime();
        const due = UNKNOWN_RETRY_DELAYS_MINUTES.some((minutes) => now.getTime() - updatedAt >= minutes * 60 * 1000);
        if (!due) continue;
        try {
            results.push(await queryUnknownPayment(row.payment_id, deps));
        } catch (error) {
            console.error(`Retry failed for payment ${row.payment_id}:`, error.code || error.message);
        }
    }

    return results;
}

module.exports = {
    handleBillerResult,
    queryUnknownPayment,
    retryUnknownPayments,
    UNKNOWN_RETRY_DELAYS_MINUTES
};
