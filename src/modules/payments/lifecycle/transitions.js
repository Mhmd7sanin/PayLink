const accounts = require("../../accounts");
const { assertTransition } = require("../../../domain/paymentState");
const repository = require("../payments.repository");

// Appends a state-history event inside the caller's transaction.
async function appendEvent(client, paymentId, eventType, previousStatus, newStatus, externalEventId = null, details = null) {
    return repository.insertPaymentEvent(client, {
        paymentId,
        eventType,
        previousStatus,
        newStatus,
        externalEventId,
        details
    });
}

// Moves a payment to a new state (domain-validated) + event + audit, in tx.
// externalEventId is stored on the payment_event row when the transition
// applies an external biller event (callback/retry): the unique partial
// index on it is the dedup key for hard case #6.
async function transitionInTx(client, payment, newStatus, { actorAccountId = null, reason = null, billerReference = null, eventType = newStatus, externalEventId = null } = {}) {
    assertTransition(payment.status, newStatus);

    const updated = await repository.updatePaymentStatus(client, payment.payment_id, {
        status: newStatus,
        billerReference,
        failureReason: reason
    });

    await appendEvent(client, payment.payment_id, eventType, payment.status, newStatus, externalEventId, reason);
    await accounts.writeAudit(client, {
        actorAccountId,
        paymentId: payment.payment_id,
        action: `PAYMENT_${newStatus}`,
        targetType: "Payment",
        targetId: payment.payment_reference,
        reason
    });

    return updated;
}

module.exports = { appendEvent, transitionInTx };
