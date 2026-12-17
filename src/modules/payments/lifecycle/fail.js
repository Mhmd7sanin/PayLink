const accounts = require("../../accounts");
const { assertTransition } = require("../../../domain/paymentState");
const { toPaymentDto } = require("../dto");
const { transitionInTx } = require("./transitions");

// Fails a payment in tx: →FAILED (release hold) →REFUNDED, events+audit.
async function failInTx(client, paymentRow, { reason, actorAccountId = null, externalEventId = null } = {}) {
    const payment = toPaymentDto(paymentRow);
    assertTransition(payment.status, "FAILED");

    const failed = await transitionInTx(client, paymentRow, "FAILED", {
        actorAccountId,
        reason,
        eventType: "FAILED",
        externalEventId
    });

    await accounts.releaseHold(client, {
        walletId: paymentRow.wallet_id,
        paymentId: paymentRow.payment_id,
        totalEGP: payment.totalAmountEGP
    });

    return transitionInTx(client, failed, "REFUNDED", {
        actorAccountId,
        reason,
        eventType: "REFUNDED"
    });
}

module.exports = { failInTx };
