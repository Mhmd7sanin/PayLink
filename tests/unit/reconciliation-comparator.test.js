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

test("reports DUPLICATE_SETTLEMENT_ENTRY for every occurrence of a duplicated reference on an existing payment and matches none", () => {
    const payments = [makePayment()];
    const settlementEntries = [makeSettlementEntry(), makeSettlementEntry()];

    const result = comparePayments(payments, settlementEntries);

    assert.deepEqual(result, {
        summary: {
            totalPayments: 1,
            totalSettlementEntries: 2,
            matchedCount: 0,
            discrepancyCount: 2
        },
        matched: [],
        discrepancies: [
            {
                discrepancyType: "DUPLICATE_SETTLEMENT_ENTRY",
                paymentReference: "PAY-20261215-000001",
                billerReference: "EC-000001",
                expectedAmountEGP: "350.00",
                actualAmountEGP: "350.00",
                reason: "Duplicate settlement entry for payment PAY-20261215-000001"
            },
            {
                discrepancyType: "DUPLICATE_SETTLEMENT_ENTRY",
                paymentReference: "PAY-20261215-000001",
                billerReference: "EC-000001",
                expectedAmountEGP: "350.00",
                actualAmountEGP: "350.00",
                reason: "Duplicate settlement entry for payment PAY-20261215-000001"
            }
        ]
    });
});

test("reports DUPLICATE_SETTLEMENT_ENTRY for duplicated unknown references without PAYMENT_NOT_FOUND", () => {
    const payments = [];
    const settlementEntries = [
        makeSettlementEntry({ paymentReference: "PAY-20261215-999999", billerReference: "EC-999999", amountEGP: "350.00" }),
        makeSettlementEntry({ paymentReference: "PAY-20261215-999999", billerReference: "EC-999999", amountEGP: "340.00" })
    ];

    const result = comparePayments(payments, settlementEntries);

    assert.deepEqual(result, {
        summary: {
            totalPayments: 0,
            totalSettlementEntries: 2,
            matchedCount: 0,
            discrepancyCount: 2
        },
        matched: [],
        discrepancies: [
            {
                discrepancyType: "DUPLICATE_SETTLEMENT_ENTRY",
                paymentReference: "PAY-20261215-999999",
                billerReference: "EC-999999",
                expectedAmountEGP: null,
                actualAmountEGP: "350.00",
                reason: "Duplicate settlement entry for payment PAY-20261215-999999"
            },
            {
                discrepancyType: "DUPLICATE_SETTLEMENT_ENTRY",
                paymentReference: "PAY-20261215-999999",
                billerReference: "EC-999999",
                expectedAmountEGP: null,
                actualAmountEGP: "340.00",
                reason: "Duplicate settlement entry for payment PAY-20261215-999999"
            }
        ]
    });
});

test("does not treat paymentReferences differing only by case as duplicates", () => {
    const payments = [
        makePayment({ paymentReference: "PAY-20261215-000301", billerReference: "EC-000301" }),
        makePayment({ paymentReference: "pay-20261215-000301", billerReference: "EC-000301" })
    ];
    const settlementEntries = [
        makeSettlementEntry({ paymentReference: "PAY-20261215-000301", billerReference: "EC-000301" }),
        makeSettlementEntry({ paymentReference: "pay-20261215-000301", billerReference: "EC-000301" })
    ];

    const result = comparePayments(payments, settlementEntries);

    assert.deepEqual(result.summary, {
        totalPayments: 2,
        totalSettlementEntries: 2,
        matchedCount: 2,
        discrepancyCount: 0
    });
    assert.deepEqual(result.discrepancies, []);
});

test("reports BILLER_REFERENCE_MISMATCH when paymentReference and amount match but billerReference differs", () => {
    const payments = [makePayment()];
    const settlementEntries = [makeSettlementEntry({ billerReference: "EC-999999" })];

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
                discrepancyType: "BILLER_REFERENCE_MISMATCH",
                paymentReference: "PAY-20261215-000001",
                billerReference: "EC-999999",
                expectedAmountEGP: "350.00",
                actualAmountEGP: "350.00",
                reason: "Settlement biller reference EC-999999 does not match payment biller reference EC-000001"
            }
        ]
    });
});

test("does not report BILLER_REFERENCE_MISMATCH when the payment billerReference is null or absent", () => {
    const absentBillerPayment = makePayment({
        paymentReference: "PAY-20261215-000402",
        billAmountEGP: "200.00",
        totalAmountEGP: "202.50"
    });
    delete absentBillerPayment.billerReference;
    const payments = [
        makePayment({ paymentReference: "PAY-20261215-000401", billerReference: null }),
        absentBillerPayment
    ];
    const settlementEntries = [
        makeSettlementEntry({ paymentReference: "PAY-20261215-000401" }),
        makeSettlementEntry({
            paymentReference: "PAY-20261215-000402",
            amountEGP: "200.00"
        })
    ];

    const result = comparePayments(payments, settlementEntries);

    assert.deepEqual(result.summary, {
        totalPayments: 2,
        totalSettlementEntries: 2,
        matchedCount: 2,
        discrepancyCount: 0
    });
    assert.deepEqual(result.discrepancies, []);
});

test("reports AMOUNT_MISMATCH before BILLER_REFERENCE_MISMATCH when both amount and billerReference differ", () => {
    const payments = [makePayment()];
    const settlementEntries = [makeSettlementEntry({ billerReference: "EC-999999", amountEGP: "340.00" })];

    const result = comparePayments(payments, settlementEntries);

    assert.deepEqual(result.matched, []);
    assert.deepEqual(result.discrepancies, [
        {
            discrepancyType: "AMOUNT_MISMATCH",
            paymentReference: "PAY-20261215-000001",
            billerReference: "EC-999999",
            expectedAmountEGP: "350.00",
            actualAmountEGP: "340.00",
            reason: "Settlement amount 340.00 does not match bill amount 350.00"
        },
        {
            discrepancyType: "BILLER_REFERENCE_MISMATCH",
            paymentReference: "PAY-20261215-000001",
            billerReference: "EC-999999",
            expectedAmountEGP: "350.00",
            actualAmountEGP: "340.00",
            reason: "Settlement biller reference EC-999999 does not match payment biller reference EC-000001"
        }
    ]);
    assert.deepEqual(result.summary, {
        totalPayments: 1,
        totalSettlementEntries: 1,
        matchedCount: 0,
        discrepancyCount: 2
    });
});

test("compares billerReference exactly without case normalization", () => {
    const payments = [makePayment({ billerReference: "EC-000401" })];
    const settlementEntries = [makeSettlementEntry({ billerReference: "ec-000401" })];

    const result = comparePayments(payments, settlementEntries);

    assert.deepEqual(result.matched, []);
    assert.deepEqual(result.discrepancies, [
        {
            discrepancyType: "BILLER_REFERENCE_MISMATCH",
            paymentReference: "PAY-20261215-000001",
            billerReference: "ec-000401",
            expectedAmountEGP: "350.00",
            actualAmountEGP: "350.00",
            reason: "Settlement biller reference ec-000401 does not match payment biller reference EC-000401"
        }
    ]);
});

test("rejects non-array payments and settlementEntries arguments independently", () => {
    for (const payments of [null, undefined, {}, "payments"]) {
        assert.throws(() => comparePayments(payments, []), { name: "TypeError", message: /payments must be an array/ });
    }
    for (const settlementEntries of [null, undefined, {}, "entries"]) {
        assert.throws(() => comparePayments([], settlementEntries), { name: "TypeError", message: /settlementEntries must be an array/ });
    }
});

test("rejects null, undefined, and array records on both sides", () => {
    for (const payments of [[null], [undefined], [[]]]) {
        assert.throws(() => comparePayments(payments, []), { name: "TypeError", message: /payment must be an object/ });
    }
    for (const settlementEntries of [[null], [undefined], [[]]]) {
        assert.throws(() => comparePayments([], settlementEntries), { name: "TypeError", message: /settlement entry must be an object/ });
    }
});

test("rejects empty, whitespace-only, and non-string payment paymentReferences", () => {
    for (const paymentReference of ["", "   ", 123, null]) {
        assert.throws(
            () => comparePayments([makePayment({ paymentReference })], []),
            { name: "TypeError", message: /paymentReference/ }
        );
    }
});

test("rejects malformed settlement paymentReferences while allowing null and undefined", () => {
    for (const paymentReference of ["", "   ", 123]) {
        assert.throws(
            () => comparePayments([], [makeSettlementEntry({ paymentReference })]),
            { name: "TypeError", message: /paymentReference/ }
        );
    }
    assert.doesNotThrow(() => comparePayments([], [makeSettlementEntry({ paymentReference: null })]));
    assert.doesNotThrow(() => comparePayments([], [makeSettlementEntry({ paymentReference: undefined })]));
});

test("rejects missing, null, blank, whitespace-only, and non-string settlement billerReference values", () => {
    for (const billerReference of [undefined, null, "", "   ", 123]) {
        assert.throws(
            () => comparePayments([], [makeSettlementEntry({ billerReference })]),
            { name: "TypeError", message: /billerReference/ }
        );
    }
});

test("rejects invalid non-null payment billerReference values", () => {
    for (const billerReference of ["", "   ", 123]) {
        assert.throws(
            () => comparePayments([makePayment({ billerReference })], []),
            { name: "TypeError", message: /billerReference/ }
        );
    }
});

test("rejects invalid money precision and negative amounts on both sides", () => {
    assert.throws(
        () => comparePayments([makePayment({ billAmountEGP: "10.001" })], []),
        { name: "RangeError", message: /at most 2 decimal places/ }
    );
    assert.throws(
        () => comparePayments([makePayment({ billAmountEGP: "-5.00" })], []),
        { name: "RangeError", message: /must not be negative/ }
    );
    assert.throws(
        () => comparePayments([], [makeSettlementEntry({ amountEGP: "10.001" })]),
        { name: "RangeError", message: /at most 2 decimal places/ }
    );
    assert.throws(
        () => comparePayments([], [makeSettlementEntry({ amountEGP: "-1.00" })]),
        { name: "RangeError", message: /must not be negative/ }
    );
});

test("rejects payments with invalid statuses", () => {
    for (const status of ["NOPE", undefined, null]) {
        assert.throws(
            () => comparePayments([makePayment({ status })], []),
            { name: "TypeError", message: /Invalid payment status/ }
        );
    }
});

test("rejects duplicate paymentReferences in the payments input", () => {
    assert.throws(
        () => comparePayments([makePayment(), makePayment()], []),
        { name: "TypeError", message: /Duplicate paymentReference/ }
    );
});

test("ignores paymentResult without validating it", () => {
    const payments = [makePayment()];
    const settlementEntries = [makeSettlementEntry({ paymentResult: { unvalidated: true } })];

    const result = comparePayments(payments, settlementEntries);

    assert.deepEqual(result.summary, {
        totalPayments: 1,
        totalSettlementEntries: 1,
        matchedCount: 1,
        discrepancyCount: 0
    });
    assert.deepEqual(result.discrepancies, []);
});

// --- Hard Case #7: paid at biller but marked FAILED in PayLink -------------
// Canonical successful settlement results (Option B contract completion):
// PAID, SUCCESS, SUCCEEDED, COMPLETED (result code compared case-insensitively;
// payment/biller references themselves stay exact, never normalized).

test("Hard Case #7: reports PAID_AT_BILLER_MARKED_FAILED when settlement says PAID but PayLink payment is FAILED", () => {
    const payments = [makePayment({ status: "FAILED" })];
    const settlementEntries = [makeSettlementEntry({ paymentResult: "PAID" })];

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
                discrepancyType: "PAID_AT_BILLER_MARKED_FAILED",
                paymentReference: "PAY-20261215-000001",
                billerReference: "EC-000001",
                expectedAmountEGP: "350.00",
                actualAmountEGP: "350.00",
                reason: "Settlement reports payment PAY-20261215-000001 as paid (paymentResult: PAID) but PayLink payment is FAILED"
            }
        ]
    });
});

test("Hard Case #7: every canonical successful paymentResult flags a FAILED payment", () => {
    for (const paymentResult of ["PAID", "SUCCESS", "SUCCEEDED", "COMPLETED", "paid"]) {
        const payments = [makePayment({ status: "FAILED" })];
        const settlementEntries = [makeSettlementEntry({ paymentResult })];

        const result = comparePayments(payments, settlementEntries);

        assert.equal(result.summary.matchedCount, 0, paymentResult);
        assert.equal(result.discrepancies.length, 1, paymentResult);
        assert.equal(result.discrepancies[0].discrepancyType, "PAID_AT_BILLER_MARKED_FAILED", paymentResult);
    }
});

test("Hard Case #7: a FAILED payment with a non-successful or absent paymentResult is not flagged as paid at biller", () => {
    for (const paymentResult of ["FAILED", "REFUSED", null, undefined]) {
        const payments = [makePayment({ status: "FAILED" })];
        const settlementEntries = [makeSettlementEntry({ paymentResult })];

        const result = comparePayments(payments, settlementEntries);

        assert.equal(result.summary.matchedCount, 1, String(paymentResult));
        assert.deepEqual(result.discrepancies, [], String(paymentResult));
    }
});

test("Hard Case #7: a COMPLETED payment reported as PAID at the biller still matches", () => {
    const payments = [makePayment({ status: "COMPLETED" })];
    const settlementEntries = [makeSettlementEntry({ paymentResult: "PAID" })];

    const result = comparePayments(payments, settlementEntries);

    assert.equal(result.summary.matchedCount, 1);
    assert.deepEqual(result.discrepancies, []);
});

test("Hard Case #7: AMOUNT_MISMATCH and PAID_AT_BILLER_MARKED_FAILED are both reported for a FAILED payment", () => {
    const payments = [makePayment({ status: "FAILED" })];
    const settlementEntries = [makeSettlementEntry({ paymentResult: "PAID", amountEGP: "340.00" })];

    const result = comparePayments(payments, settlementEntries);

    assert.equal(result.summary.matchedCount, 0);
    assert.deepEqual(
        result.discrepancies.map((d) => d.discrepancyType),
        ["AMOUNT_MISMATCH", "PAID_AT_BILLER_MARKED_FAILED"]
    );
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

// --- Settling twice never happens (cross-batch safety) ----------------------

test("a payment already settled in an earlier batch is flagged PAYMENT_ALREADY_SETTLED and not matched again", () => {
    const result = comparePayments(
        [{ paymentReference: "PAY-1", billAmountEGP: "100.00", billerReference: "EC-1", status: "COMPLETED", alreadySettled: true }],
        [{ paymentReference: "PAY-1", billerReference: "EC-1", amountEGP: "100.00", paymentResult: "PAID" }]
    );

    assert.deepEqual(result.matched, []);
    assert.deepEqual(result.discrepancies.map((d) => d.discrepancyType), ["PAYMENT_ALREADY_SETTLED"]);
    assert.match(result.discrepancies[0].reason, /already settled/);
});

