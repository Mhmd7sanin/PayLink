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

test("reports PAYMENT_NOT_FOUND for a settlement entry whose paymentReference is not in the provided payments", () => {
    const payments = [];
    const settlementEntries = [makeSettlementEntry({
        paymentReference: "PAY-20261215-999999",
        billerReference: "EC-999999",
        amountEGP: "350.00"
    })];

    const result = comparePayments(payments, settlementEntries);

    assert.deepEqual(result, {
        summary: {
            totalPayments: 0,
            totalSettlementEntries: 1,
            matchedCount: 0,
            discrepancyCount: 1
        },
        matched: [],
        discrepancies: [
            {
                discrepancyType: "PAYMENT_NOT_FOUND",
                paymentReference: "PAY-20261215-999999",
                billerReference: "EC-999999",
                expectedAmountEGP: null,
                actualAmountEGP: "350.00",
                reason: "Settlement entry references unknown payment PAY-20261215-999999"
            }
        ]
    });
});

test("reports MISSING_SETTLEMENT_ENTRY for a COMPLETED payment with no settlement entry", () => {
    const payments = [makePayment()];
    const settlementEntries = [];

    const result = comparePayments(payments, settlementEntries);

    assert.deepEqual(result, {
        summary: {
            totalPayments: 1,
            totalSettlementEntries: 0,
            matchedCount: 0,
            discrepancyCount: 1
        },
        matched: [],
        discrepancies: [
            {
                discrepancyType: "MISSING_SETTLEMENT_ENTRY",
                paymentReference: "PAY-20261215-000001",
                billerReference: "EC-000001",
                expectedAmountEGP: "350.00",
                actualAmountEGP: null,
                reason: "Completed payment PAY-20261215-000001 has no settlement entry"
            }
        ]
    });
});

test("does not report MISSING_SETTLEMENT_ENTRY for FAILED, REJECTED, and REFUNDED payments absent from settlement", () => {
    const payments = [
        makePayment({
            paymentReference: "PAY-20261215-000101",
            billerReference: "EC-000101",
            billAmountEGP: "100.00",
            totalAmountEGP: "102.50",
            status: "FAILED"
        }),
        makePayment({
            paymentReference: "PAY-20261215-000102",
            billerReference: "EC-000102",
            billAmountEGP: "200.00",
            totalAmountEGP: "202.50",
            status: "REJECTED"
        }),
        makePayment({
            paymentReference: "PAY-20261215-000103",
            billerReference: "EC-000103",
            billAmountEGP: "75.25",
            totalAmountEGP: "77.75",
            status: "REFUNDED"
        })
    ];
    const settlementEntries = [];

    const result = comparePayments(payments, settlementEntries);

    assert.deepEqual(result, {
        summary: {
            totalPayments: 3,
            totalSettlementEntries: 0,
            matchedCount: 0,
            discrepancyCount: 0
        },
        matched: [],
        discrepancies: []
    });
});

test("returns PAYMENT_NOT_FOUND and AMOUNT_MISMATCH in settlement entry order before MISSING_SETTLEMENT_ENTRY in payment order", () => {
    const payments = [
        makePayment({
            paymentReference: "PAY-20261215-000201",
            billerReference: "EC-000201",
            billAmountEGP: "100.00",
            totalAmountEGP: "102.50",
            status: "COMPLETED"
        }),
        makePayment({
            paymentReference: "PAY-20261215-000202",
            billerReference: "EC-000202",
            billAmountEGP: "200.00",
            totalAmountEGP: "202.50",
            status: "COMPLETED"
        })
    ];
    const settlementEntries = [
        makeSettlementEntry({
            paymentReference: "PAY-20261215-999998",
            billerReference: "EC-999998",
            amountEGP: "350.00"
        }),
        makeSettlementEntry({
            paymentReference: "PAY-20261215-000201",
            billerReference: "EC-000201",
            amountEGP: "90.00"
        })
    ];

    const result = comparePayments(payments, settlementEntries);

    assert.deepEqual(result, {
        summary: {
            totalPayments: 2,
            totalSettlementEntries: 2,
            matchedCount: 0,
            discrepancyCount: 3
        },
        matched: [],
        discrepancies: [
            {
                discrepancyType: "PAYMENT_NOT_FOUND",
                paymentReference: "PAY-20261215-999998",
                billerReference: "EC-999998",
                expectedAmountEGP: null,
                actualAmountEGP: "350.00",
                reason: "Settlement entry references unknown payment PAY-20261215-999998"
            },
            {
                discrepancyType: "AMOUNT_MISMATCH",
                paymentReference: "PAY-20261215-000201",
                billerReference: "EC-000201",
                expectedAmountEGP: "100.00",
                actualAmountEGP: "90.00",
                reason: "Settlement amount 90.00 does not match bill amount 100.00"
            },
            {
                discrepancyType: "MISSING_SETTLEMENT_ENTRY",
                paymentReference: "PAY-20261215-000202",
                billerReference: "EC-000202",
                expectedAmountEGP: "200.00",
                actualAmountEGP: null,
                reason: "Completed payment PAY-20261215-000202 has no settlement entry"
            }
        ]
    });
});

test("reports MISSING_PAYMENT_REFERENCE for an entry without a paymentReference and still reports the COMPLETED payment as missing", () => {
    const payments = [makePayment()];
    const settlementEntries = [makeSettlementEntry({ paymentReference: undefined })];

    const result = comparePayments(payments, settlementEntries);

    assert.deepEqual(result, {
        summary: {
            totalPayments: 1,
            totalSettlementEntries: 1,
            matchedCount: 0,
            discrepancyCount: 2
        },
        matched: [],
        discrepancies: [
            {
                discrepancyType: "MISSING_PAYMENT_REFERENCE",
                paymentReference: null,
                billerReference: "EC-000001",
                expectedAmountEGP: null,
                actualAmountEGP: "350.00",
                reason: "Settlement entry is missing paymentReference"
            },
            {
                discrepancyType: "MISSING_SETTLEMENT_ENTRY",
                paymentReference: "PAY-20261215-000001",
                billerReference: "EC-000001",
                expectedAmountEGP: "350.00",
                actualAmountEGP: null,
                reason: "Completed payment PAY-20261215-000001 has no settlement entry"
            }
        ]
    });
});

test("reports MISSING_PAYMENT_REFERENCE for an entry with a null paymentReference and still reports the COMPLETED payment as missing", () => {
    const payments = [makePayment()];
    const settlementEntries = [makeSettlementEntry({ paymentReference: null })];

    const result = comparePayments(payments, settlementEntries);

    assert.deepEqual(result, {
        summary: {
            totalPayments: 1,
            totalSettlementEntries: 1,
            matchedCount: 0,
            discrepancyCount: 2
        },
        matched: [],
        discrepancies: [
            {
                discrepancyType: "MISSING_PAYMENT_REFERENCE",
                paymentReference: null,
                billerReference: "EC-000001",
                expectedAmountEGP: null,
                actualAmountEGP: "350.00",
                reason: "Settlement entry is missing paymentReference"
            },
            {
                discrepancyType: "MISSING_SETTLEMENT_ENTRY",
                paymentReference: "PAY-20261215-000001",
                billerReference: "EC-000001",
                expectedAmountEGP: "350.00",
                actualAmountEGP: null,
                reason: "Completed payment PAY-20261215-000001 has no settlement entry"
            }
        ]
    });
});
