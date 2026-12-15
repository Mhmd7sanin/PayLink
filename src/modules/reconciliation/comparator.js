const { parseEGP, formatEGP } = require("../../domain/money");

// Pure reconciliation comparison (Wave A). Matches settlement entries to
// payments by paymentReference only, then validates the settlement amount
// against the payment bill amount (never the total, which includes the
// service fee). Performs no I/O and does not mutate its inputs.
function comparePayments(payments, settlementEntries) {
    const paymentsByReference = new Map(
        payments.map((payment) => [payment.paymentReference, payment])
    );

    const matched = [];
    const discrepancies = [];

    for (const entry of settlementEntries) {
        const payment = paymentsByReference.get(entry.paymentReference);
        if (!payment) {
            continue;
        }

        const expectedAmount = parseEGP(payment.billAmountEGP);
        const actualAmount = parseEGP(entry.amountEGP);
        const expectedAmountEGP = formatEGP(expectedAmount);
        const actualAmountEGP = formatEGP(actualAmount);

        if (actualAmount.equals(expectedAmount)) {
            matched.push({
                paymentReference: entry.paymentReference,
                billAmountEGP: expectedAmountEGP,
                settlementAmountEGP: actualAmountEGP
            });
        } else {
            discrepancies.push({
                discrepancyType: "AMOUNT_MISMATCH",
                paymentReference: entry.paymentReference,
                billerReference: entry.billerReference ?? null,
                expectedAmountEGP,
                actualAmountEGP,
                reason: `Settlement amount ${actualAmountEGP} does not match bill amount ${expectedAmountEGP}`
            });
        }
    }

    return {
        summary: {
            totalPayments: payments.length,
            totalSettlementEntries: settlementEntries.length,
            matchedCount: matched.length,
            discrepancyCount: discrepancies.length
        },
        matched,
        discrepancies
    };
}

module.exports = { comparePayments };
