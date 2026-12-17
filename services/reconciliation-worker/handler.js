const { SettlementSubmitted } = require("../../src/modules/reconciliation/events");

// Broker-independent settlement-submission handler for the reconciliation
// worker (ADR-003). The RabbitMQ consumer in index.js adapts each message
// to { name, payload } (or a bare payload) and calls this function; all
// comparison and persistence live in the reconciliation service, shared
// with the synchronous POST /reconciliation/settlements trigger.
//
// ACK/retry semantics are the consumer's job: this handler lets validation
// errors (HttpError 4xx / TypeError / RangeError) propagate as poison and
// infrastructure errors propagate as transient (requeue). Redelivery after
// commit-before-ACK is safe: the payload's stable submissionId (stamped by
// the publisher, preserved verbatim here) deduplicates in the service via
// the one_batch_per_submission unique index, returning the existing
// report instead of creating a second batch.
async function handleSettlementSubmitted(message, dependencies = {}) {
    const { submitSettlement } = dependencies;
    if (typeof submitSettlement !== "function") {
        throw new TypeError("dependencies.submitSettlement is required");
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
        throw new TypeError("settlement message is required");
    }

    const isEnvelope = "payload" in message || "name" in message;
    const name = isEnvelope ? message.name : SettlementSubmitted;
    const payload = isEnvelope ? message.payload : message;

    if (name !== SettlementSubmitted) {
        throw new TypeError(`Unsupported settlement event: ${String(name)} (expected ${SettlementSubmitted})`);
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new TypeError("settlement payload is required");
    }

    const report = await submitSettlement(payload, { actorAccountId: null });
    return {
        outcome: "PROCESSED",
        reportId: report.reportId,
        batchId: report.batchId,
        discrepancyCount: Array.isArray(report.discrepancies) ? report.discrepancies.length : 0
    };
}

module.exports = { handleSettlementSubmitted };
