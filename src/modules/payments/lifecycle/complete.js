const accounts = require("../../accounts");
const fees = require("../../fees");
const { assertTransition } = require("../../../domain/paymentState");
const repository = require("../payments.repository");
const { toPaymentDto } = require("../dto");
const { paymentsError } = require("../errors");
const { transitionInTx } = require("./transitions");

// Completes a payment in tx: FUNDS_HELD→COMPLETED via capture (+commission).
async function completeInTx(client, paymentRow, { billerReference = null, actorAccountId = null, externalEventId = null } = {}) {
    const payment = toPaymentDto(paymentRow);
    assertTransition(payment.status, "COMPLETED");

    await accounts.captureHold(client, {
        walletId: paymentRow.wallet_id,
        paymentId: paymentRow.payment_id,
        billAmountEGP: payment.billAmountEGP,
        serviceFeeEGP: payment.serviceFeeEGP
    });

    if (payment.agentAccountId) {
        const commission = fees.calculateCommission({
            serviceFeeEGP: payment.serviceFeeEGP,
            agentAccountId: payment.agentAccountId
        });

        if (commission.isEligible && commission.commissionAmountEGP.greaterThan(0)) {
            const commissionRow = await repository.insertCommission(client, {
                paymentId: paymentRow.payment_id,
                agentAccountId: payment.agentAccountId,
                rate: commission.commissionRatePercent,
                amountEGP: commission.commissionAmountEGP
            });

            const agentWallet = await accounts.getWalletByAccountId(payment.agentAccountId);
            if (!agentWallet) {
                throw paymentsError(404, "WALLET_NOT_FOUND", "Agent wallet not found");
            }

            await accounts.creditCommission(client, {
                actorAccountId: payment.agentAccountId,
                agentAccountId: payment.agentAccountId,
                walletId: agentWallet.wallet_id,
                paymentId: paymentRow.payment_id,
                commissionId: commissionRow.commission_id,
                amountEGP: commission.commissionAmountEGP
            });
        }
    }

    return transitionInTx(client, paymentRow, "COMPLETED", {
        actorAccountId,
        billerReference,
        eventType: "COMPLETED",
        externalEventId
    });
}

module.exports = { completeInTx };
