const test = require("node:test");
const assert = require("node:assert/strict");

const { comparePayments } = require("../../src/modules/reconciliation/comparator");

function makePayment(overrides = {}) {
    return {
        paymentReference: "PAY-20261215-000001",
        billerReference: "EC-000001",
        billAmountEGP: "350.00",
        totalAmountEGP: "352.50",
        status: "COMPLETED",
        ...overrides
    };
}

function makeSettlementEntry(overrides = {}) {
    return {
        paymentReference: "PAY-20261215-000001",
        billerReference: "EC-000001",
        amountEGP: "350.00",
        ...overrides
    };
}

test("matches a settlement entry when paymentReference and amount match billAmount, excluding the service fee", () => {
    const payments = [makePayment()];
    const settlementEntries = [makeSettlementEntry()];

    const result = comparePayments(payments, settlementEntries);

    assert.deepEqual(result, {
        summary: {
            totalPayments: 1,
            totalSettlementEntries: 1,
            matchedCount: 1,
            discrepancyCount: 0
        },
        matched: [
            {
                paymentReference: "PAY-20261215-000001",
                billAmountEGP: "350.00",
                settlementAmountEGP: "350.00"
            }
        ],
        discrepancies: []
    });
});

test("reports AMOUNT_MISMATCH for a matched reference whose amount differs, without PAYMENT_NOT_FOUND or MISSING_SETTLEMENT_ENTRY", () => {
    const payments = [makePayment()];
    const settlementEntries = [makeSettlementEntry({ amountEGP: "340.00" })];

    const result = comparePayments(payments, settlementEntries);

    assert.deepEqual(result, {
        summary: {
            totalPayments: 1,
            totalSettlementEntries: 1,
            matchedCount: 0,
            discrepancyCount: 1
        },
        matched: [],
        discrepancies: [
            {
                discrepancyType: "AMOUNT_MISMATCH",
                paymentReference: "PAY-20261215-000001",
                billerReference: "EC-000001",
                expectedAmountEGP: "350.00",
                actualAmountEGP: "340.00",
                reason: "Settlement amount 340.00 does not match bill amount 350.00"
            }
        ]
    });
});

test("preserves settlement entry input order in matched results and counts the summary", () => {
    const payments = [
        makePayment({
            paymentReference: "PAY-20261215-00000A",
            billerReference: "EC-00000A",
            billAmountEGP: "100.00",
            totalAmountEGP: "102.50"
        }),
        makePayment({
            paymentReference: "PAY-20261215-00000B",
            billerReference: "EC-00000B",
            billAmountEGP: "200.00",
            totalAmountEGP: "202.50"
        }),
        makePayment({
            paymentReference: "PAY-20261215-00000C",
            billerReference: "EC-00000C",
            billAmountEGP: "50.00",
            totalAmountEGP: "52.50"
        })
    ];
    const settlementEntries = [
        makeSettlementEntry({
            paymentReference: "PAY-20261215-00000C",
            billerReference: "EC-00000C",
            amountEGP: "50.00"
        }),
        makeSettlementEntry({
            paymentReference: "PAY-20261215-00000A",
            billerReference: "EC-00000A",
            amountEGP: "90.00"
        }),
        makeSettlementEntry({
            paymentReference: "PAY-20261215-00000B",
            billerReference: "EC-00000B",
            amountEGP: "200.00"
        })
    ];

    const result = comparePayments(payments, settlementEntries);

    assert.deepEqual(result.summary, {
        totalPayments: 3,
        totalSettlementEntries: 3,
        matchedCount: 2,
        discrepancyCount: 1
    });
    assert.deepEqual(result.matched, [
        {
            paymentReference: "PAY-20261215-00000C",
            billAmountEGP: "50.00",
            settlementAmountEGP: "50.00"
        },
        {
            paymentReference: "PAY-20261215-00000B",
            billAmountEGP: "200.00",
            settlementAmountEGP: "200.00"
        }
    ]);
    assert.deepEqual(result.discrepancies, [
        {
            discrepancyType: "AMOUNT_MISMATCH",
            paymentReference: "PAY-20261215-00000A",
            billerReference: "EC-00000A",
            expectedAmountEGP: "100.00",
            actualAmountEGP: "90.00",
            reason: "Settlement amount 90.00 does not match bill amount 100.00"
        }
    ]);
});

test("does not mutate its inputs and returns identical results on repeated calls", () => {
    const payments = [makePayment()];
    const settlementEntries = [makeSettlementEntry()];
    const paymentsBefore = structuredClone(payments);
    const settlementEntriesBefore = structuredClone(settlementEntries);

    const firstResult = comparePayments(payments, settlementEntries);
    const secondResult = comparePayments(payments, settlementEntries);

    assert.deepEqual(payments, paymentsBefore);
    assert.deepEqual(settlementEntries, settlementEntriesBefore);
    assert.deepEqual(secondResult, firstResult);
});
