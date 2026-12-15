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
    const presentPaymentReferences = new Set();

    for (const entry of settlementEntries) {
        if (entry.paymentReference === undefined || entry.paymentReference === null) {
            discrepancies.push({
                discrepancyType: "MISSING_PAYMENT_REFERENCE",
                paymentReference: null,
                billerReference: entry.billerReference ?? null,
                expectedAmountEGP: null,
                actualAmountEGP: formatEGP(parseEGP(entry.amountEGP)),
                reason: "Settlement entry is missing paymentReference"
            });
            continue;
        }

        const payment = paymentsByReference.get(entry.paymentReference);
        if (!payment) {
            discrepancies.push({
                discrepancyType: "PAYMENT_NOT_FOUND",
                paymentReference: entry.paymentReference,
                billerReference: entry.billerReference ?? null,
                expectedAmountEGP: null,
                actualAmountEGP: formatEGP(parseEGP(entry.amountEGP)),
                reason: `Settlement entry references unknown payment ${entry.paymentReference}`
            });
            continue;
        }

        presentPaymentReferences.add(entry.paymentReference);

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

    for (const payment of payments) {
        if (payment.status !== "COMPLETED" || presentPaymentReferences.has(payment.paymentReference)) {
            continue;
        }

        discrepancies.push({
            discrepancyType: "MISSING_SETTLEMENT_ENTRY",
            paymentReference: payment.paymentReference,
            billerReference: payment.billerReference ?? null,
            expectedAmountEGP: formatEGP(parseEGP(payment.billAmountEGP)),
            actualAmountEGP: null,
            reason: `Completed payment ${payment.paymentReference} has no settlement entry`
        });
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
