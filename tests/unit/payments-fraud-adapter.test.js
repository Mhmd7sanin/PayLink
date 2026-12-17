const test = require("node:test");
const assert = require("node:assert/strict");

// The Payments-facing adapter (formerly fraud.stub.js) must delegate to the
// real Fraud service (src/modules/fraud) — no direct domain calls, no Fees
// policy mapping in the adapter, and no silent zero defaults for metrics.
const { evaluateFraud } = require("../../src/modules/payments/fraud.stub");

// Actual Fees PaymentLimitPolicyDto shape (src/modules/fees/dto.js), seeded
// values. Passed explicitly so these tests never touch the database; the
// adapter's policy-loading fallback is only used when limitPolicy is omitted
// AND metrics are present (not exercised here — Fees is the public source).
const FEES_POLICY = {
    limitPolicyId: "90000000-0000-4000-8000-000000000001",
    minSinglePaymentEGP: "5.00",
    maxSinglePaymentEGP: "10000.00",
    basicDailyLimitEGP: "5000.00",
    verifiedDailyLimitEGP: "30000.00",
    maxPaymentsInWindow: 5,
    velocityWindowSeconds: 60,
    blockDurationMinutes: 10,
    isActive: true
};

const NOW = new Date("2026-12-10T12:00:00Z");

function baseAccount(overrides = {}) {
    return {
        accountId: "11111111-1111-4111-8111-111111111111",
        userId: "22222222-2222-4222-8222-222222222222",
        fullName: "Test Customer",
        phone: "01000000000",
        role: "CUSTOMER",
        accountStatus: "ACTIVE",
        verificationLevel: "BASIC",
        blockedUntil: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        ...overrides
    };
}

function baseInput(overrides = {}) {
    return {
        account: baseAccount(),
        billAmountEGP: "350.00",
        limitPolicy: FEES_POLICY,
        dailyPaidAmountEGP: "0.00",
        paymentsLastMinute: 0,
        now: NOW,
        ...overrides
    };
}

test("adapter delegates to the real Fraud service: an allowed payment passes", async () => {
    const result = await evaluateFraud(baseInput());

    assert.deepEqual(result, { allowed: true, code: null, reason: null, blockedUntil: null });
});

test("adapter delegates: velocity rejection comes from the real Fraud domain chain", async () => {
    const result = await evaluateFraud(baseInput({ paymentsLastMinute: 6 }));

    assert.equal(result.allowed, false);
    assert.equal(result.code, "VELOCITY_LIMIT_EXCEEDED");
    assert.equal(result.blockedUntil.toISOString(), "2026-12-10T12:10:00.000Z");
});

test("adapter does not map policies itself: the old domain-camelCase shape is rejected", async () => {
    const domainCamelCasePolicy = {
        minSinglePayment: "5.00",
        maxSinglePayment: "10000.00",
        basicDailyLimit: "5000.00",
        verifiedDailyLimit: "30000.00",
        maxPaymentsInWindow: 5,
        velocityWindowSeconds: 60,
        blockDurationMinutes: 10
    };

    await assert.rejects(
        () => evaluateFraud(baseInput({ limitPolicy: domainCamelCasePolicy })),
        /Invalid money amount/
    );
});

test("adapter never defaults missing daily metrics to zero", async () => {
    const missing = baseInput();
    delete missing.dailyPaidAmountEGP;

    await assert.rejects(() => evaluateFraud(missing), /dailyPaidAmountEGP is required/);
});

test("adapter never defaults missing velocity metrics to zero", async () => {
    const missing = baseInput();
    delete missing.paymentsLastMinute;

    await assert.rejects(() => evaluateFraud(missing), /paymentsLastMinute is required/);
});

test("adapter surfaces the real service strict account validation", async () => {
    await assert.rejects(
        () => evaluateFraud(baseInput({ account: baseAccount({ accountStatus: "SUSPENDED" }) })),
        /account\.accountStatus must be ACTIVE or BLOCKED/
    );
});
