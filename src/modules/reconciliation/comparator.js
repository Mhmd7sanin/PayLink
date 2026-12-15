const { parseEGP, formatEGP } = require("../../domain/money");
const { validateStatus } = require("../../domain/paymentState");

// Pure reconciliation comparison (Wave A). Matches settlement entries to
// payments by paymentReference only, then validates the settlement amount
// against the payment bill amount (never the total, which includes the
// service fee) and, when the payment carries one, its billerReference.
// Performs no I/O and does not mutate its inputs. Invalid batches are
// rejected with typed errors before any comparison produces a result.
function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonBlankString(value) {
    return typeof value === "string" && value.trim().length > 0;
}

function parseNonNegativeAmount(value, fieldName) {
    const amount = parseEGP(value);
    if (amount.isNegative()) {
        throw new RangeError(`${fieldName} must not be negative: ${String(value)}`);
    }
    return amount;
}

function validatePayments(payments) {
    if (!Array.isArray(payments)) {
        throw new TypeError("payments must be an array");
    }

    const seenPaymentReferences = new Set();
    payments.forEach((payment, index) => {
        if (!isRecord(payment)) {
            throw new TypeError(`payment must be an object (index ${index})`);
        }
        if (!isNonBlankString(payment.paymentReference)) {
            throw new TypeError(`payment paymentReference must be a non-empty string (index ${index})`);
        }
        if (seenPaymentReferences.has(payment.paymentReference)) {
            throw new TypeError(`Duplicate paymentReference in payments: ${payment.paymentReference}`);
        }
        seenPaymentReferences.add(payment.paymentReference);

        parseNonNegativeAmount(payment.billAmountEGP, "billAmountEGP");
        validateStatus(payment.status);

        if (
            payment.billerReference !== undefined &&
            payment.billerReference !== null &&
            !isNonBlankString(payment.billerReference)
        ) {
            throw new TypeError(`payment billerReference must be a non-empty string (index ${index})`);
        }
    });
}

function validateSettlementEntries(settlementEntries) {
    if (!Array.isArray(settlementEntries)) {
        throw new TypeError("settlementEntries must be an array");
    }

    settlementEntries.forEach((entry, index) => {
        if (!isRecord(entry)) {
            throw new TypeError(`settlement entry must be an object (index ${index})`);
        }
        if (
            entry.paymentReference !== undefined &&
            entry.paymentReference !== null &&
            !isNonBlankString(entry.paymentReference)
        ) {
            throw new TypeError(`settlement entry paymentReference must be a non-empty string (index ${index})`);
        }
        if (!isNonBlankString(entry.billerReference)) {
            throw new TypeError(`settlement entry billerReference must be a non-empty string (index ${index})`);
        }
        parseNonNegativeAmount(entry.amountEGP, "amountEGP");
    });
}

function comparePayments(payments, settlementEntries) {
    validatePayments(payments);
    validateSettlementEntries(settlementEntries);

    const paymentsByReference = new Map(
        payments.map((payment) => [payment.paymentReference, payment])
    );

    const referenceCounts = new Map();
    for (const entry of settlementEntries) {
        if (entry.paymentReference === undefined || entry.paymentReference === null) {
            continue;
        }
        referenceCounts.set(entry.paymentReference, (referenceCounts.get(entry.paymentReference) ?? 0) + 1);
    }
    const duplicatedReferences = new Set(
        [...referenceCounts.entries()].filter(([, count]) => count > 1).map(([reference]) => reference)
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

        if (duplicatedReferences.has(entry.paymentReference)) {
            presentPaymentReferences.add(entry.paymentReference);
            const payment = paymentsByReference.get(entry.paymentReference);
            discrepancies.push({
                discrepancyType: "DUPLICATE_SETTLEMENT_ENTRY",
                paymentReference: entry.paymentReference,
                billerReference: entry.billerReference ?? null,
                expectedAmountEGP: payment ? formatEGP(parseEGP(payment.billAmountEGP)) : null,
                actualAmountEGP: formatEGP(parseEGP(entry.amountEGP)),
                reason: `Duplicate settlement entry for payment ${entry.paymentReference}`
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

        const amountMismatch = !actualAmount.equals(expectedAmount);
        if (amountMismatch) {
            discrepancies.push({
                discrepancyType: "AMOUNT_MISMATCH",
                paymentReference: entry.paymentReference,
                billerReference: entry.billerReference ?? null,
                expectedAmountEGP,
                actualAmountEGP,
                reason: `Settlement amount ${actualAmountEGP} does not match bill amount ${expectedAmountEGP}`
            });
        }

        const billerReferenceMismatch =
            payment.billerReference !== undefined &&
            payment.billerReference !== null &&
            payment.billerReference !== entry.billerReference;
        if (billerReferenceMismatch) {
            discrepancies.push({
                discrepancyType: "BILLER_REFERENCE_MISMATCH",
                paymentReference: entry.paymentReference,
                billerReference: entry.billerReference ?? null,
                expectedAmountEGP,
                actualAmountEGP,
                reason: `Settlement biller reference ${entry.billerReference} does not match payment biller reference ${payment.billerReference}`
            });
        }

        if (!amountMismatch && !billerReferenceMismatch) {
            matched.push({
                paymentReference: entry.paymentReference,
                billAmountEGP: expectedAmountEGP,
                settlementAmountEGP: actualAmountEGP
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
