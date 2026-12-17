const test = require("node:test");
const assert = require("node:assert/strict");

const fraudModule = require("../../src/modules/fraud");
const { evaluateFraud } = fraudModule;

// The actual Fees PaymentLimitPolicyDto shape (src/modules/fees/dto.js):
// EGP-suffixed money fields plus limitPolicyId/isActive metadata. Values are
// the seeded active policy (brief section 2.6). The Service accepts only this
// shape and maps it to the domain policy internally (Milestone 2).
const LIMIT_POLICY = {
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

// DTO-shaped account fixture, mirroring accounts' toAccountDto output
// (src/modules/accounts/dto.js): blockedUntil is an ISO string or null.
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
        limitPolicy: LIMIT_POLICY,
        dailyPaidAmountEGP: "0.00",
        paymentsLastMinute: 0,
        now: NOW,
        ...overrides
    };
}

test("an allowed payment passes with the exact domain result shape", () => {
    const result = evaluateFraud(baseInput());

    assert.deepEqual(result, { allowed: true, code: null, reason: null, blockedUntil: null });
});

test("an explicit null blockedUntil is valid and means no active temporary block", () => {
    const account = baseAccount({ blockedUntil: null });
    assert.equal(Object.prototype.hasOwnProperty.call(account, "blockedUntil"), true);

    assert.equal(evaluateFraud(baseInput({ account })).allowed, true);
});

test("the public surface exports only evaluateFraud", () => {
    assert.deepEqual(Object.keys(fraudModule), ["evaluateFraud"]);
    assert.equal(typeof fraudModule.evaluateFraud, "function");
});

test("a BLOCKED account status is rejected as ACCOUNT_BLOCKED", () => {
    const result = evaluateFraud(baseInput({ account: baseAccount({ accountStatus: "BLOCKED" }) }));

    assert.deepEqual(result, {
        allowed: false,
        code: "ACCOUNT_BLOCKED",
        reason: "Account is blocked",
        blockedUntil: null
    });
});

test("a future blockedUntil ISO string blocks and is returned as a Date", () => {
    const result = evaluateFraud(
        baseInput({
            account: baseAccount({ blockedUntil: "2026-12-10T12:05:00.000Z" })
        })
    );

    assert.equal(result.allowed, false);
    assert.equal(result.code, "ACCOUNT_BLOCKED");
    assert.ok(result.blockedUntil instanceof Date);
    assert.equal(result.blockedUntil.toISOString(), "2026-12-10T12:05:00.000Z");
});

test("an expired blockedUntil no longer blocks", () => {
    const result = evaluateFraud(
        baseInput({
            account: baseAccount({ blockedUntil: "2026-12-10T11:50:00.000Z" })
        })
    );

    assert.equal(result.allowed, true);
});

test("single-payment minimum boundary: 4.99 rejected, 5.00 allowed", () => {
    assert.equal(evaluateFraud(baseInput({ billAmountEGP: "4.99" })).code, "BELOW_MINIMUM_SINGLE_PAYMENT");
    assert.equal(evaluateFraud(baseInput({ billAmountEGP: "5.00" })).allowed, true);
});

test("single-payment maximum boundary: 10000.00 allowed (VERIFIED), 10000.01 rejected", () => {
    const verified = { account: baseAccount({ verificationLevel: "VERIFIED" }) };

    assert.equal(evaluateFraud(baseInput({ ...verified, billAmountEGP: "10000.00" })).allowed, true);
    assert.equal(
        evaluateFraud(baseInput({ ...verified, billAmountEGP: "10000.01" })).code,
        "ABOVE_MAXIMUM_SINGLE_PAYMENT"
    );
});

test("daily limit (BASIC): previous paid total excludes the current bill, domain adds it", () => {
    // 4800.00 previously paid today (current bill excluded) + 200.00 = exactly 5000 -> allowed.
    assert.equal(
        evaluateFraud(baseInput({ billAmountEGP: "200.00", dailyPaidAmountEGP: "4800.00" })).allowed,
        true
    );
    assert.equal(
        evaluateFraud(baseInput({ billAmountEGP: "200.01", dailyPaidAmountEGP: "4800.00" })).code,
        "DAILY_LIMIT_EXCEEDED"
    );
});

test("daily limit picks the VERIFIED limit from the mapped verificationLevel", () => {
    const verified = { account: baseAccount({ verificationLevel: "VERIFIED" }) };

    assert.equal(
        evaluateFraud(
            baseInput({ ...verified, billAmountEGP: "10000.00", dailyPaidAmountEGP: "20000.00" })
        ).allowed,
        true
    );
    assert.equal(
        evaluateFraud(
            baseInput({ ...verified, billAmountEGP: "10000.00", dailyPaidAmountEGP: "20000.01" })
        ).code,
        "DAILY_LIMIT_EXCEEDED"
    );
});

test("velocity counts include the current attempt: 5th allowed, 6th rejected for 10 minutes", () => {
    assert.equal(evaluateFraud(baseInput({ paymentsLastMinute: 5 })).allowed, true);

    const blocked = evaluateFraud(baseInput({ paymentsLastMinute: 6 }));

    assert.equal(blocked.allowed, false);
    assert.equal(blocked.code, "VELOCITY_LIMIT_EXCEEDED");
    assert.equal(blocked.blockedUntil.toISOString(), "2026-12-10T12:10:00.000Z");
});

test("the injected now is forwarded deterministically, never re-read from the clock", () => {
    const input = baseInput({
        account: baseAccount({ blockedUntil: "2026-12-10T12:05:00.000Z" }),
        paymentsLastMinute: 6
    });

    // Identical input (blocked account wins before velocity) gives identical results.
    assert.deepEqual(evaluateFraud(input), evaluateFraud(input));

    // The same account is blocked at 12:00 but free at 12:06, purely via injected now.
    assert.equal(evaluateFraud(input).code, "ACCOUNT_BLOCKED");
    assert.equal(
        evaluateFraud(baseInput({ ...input, now: new Date("2026-12-10T12:06:00Z") })).allowed,
        false // velocity still blocks: paymentsLastMinute 6 > 5
    );
    assert.equal(
        evaluateFraud(
            baseInput({
                account: baseAccount({ blockedUntil: "2026-12-10T12:05:00.000Z" }),
                now: new Date("2026-12-10T12:06:00Z")
            })
        ).allowed,
        true
    );
});

test("the first failing check still wins through the service", () => {
    const result = evaluateFraud(
        baseInput({
            account: baseAccount({ accountStatus: "BLOCKED" }),
            billAmountEGP: "1.00",
            paymentsLastMinute: 99
        })
    );

    assert.equal(result.code, "ACCOUNT_BLOCKED");
});

test("failure results keep the exact domain shape and a customer-facing reason", () => {
    const result = evaluateFraud(baseInput({ billAmountEGP: "4.99" }));

    assert.deepEqual(Object.keys(result).sort(), ["allowed", "blockedUntil", "code", "reason"]);
    assert.match(result.reason, /below the minimum single payment of 5\.00 EGP/);
    assert.equal(result.blockedUntil, null);
});

test("missing input and missing/non-object account throw clear TypeErrors", () => {
    assert.throws(() => evaluateFraud(), /evaluateFraud input is required/);
    assert.throws(() => evaluateFraud(null), /evaluateFraud input is required/);
    assert.throws(() => evaluateFraud(baseInput({ account: undefined })), /account is required/);
    assert.throws(() => evaluateFraud(baseInput({ account: null })), /account is required/);
    assert.throws(() => evaluateFraud(baseInput({ account: "customer-1" })), /account is required/);
    assert.throws(() => evaluateFraud(baseInput({ account: [] })), /account is required/);
});

test("accountStatus must be explicitly ACTIVE or BLOCKED", () => {
    const withoutStatus = baseAccount();
    delete withoutStatus.accountStatus;

    for (const accountStatus of [undefined, null, "active", "SUSPENDED"]) {
        const account = accountStatus === undefined
            ? withoutStatus
            : baseAccount({ accountStatus });

        assert.throws(
            () => evaluateFraud(baseInput({ account })),
            /account\.accountStatus must be ACTIVE or BLOCKED/
        );
    }
});

test("blockedUntil property must explicitly exist: missing or undefined throws", () => {
    const withoutBlockedUntil = baseAccount();
    delete withoutBlockedUntil.blockedUntil;

    assert.throws(
        () => evaluateFraud(baseInput({ account: withoutBlockedUntil })),
        /account\.blockedUntil must be explicitly provided/
    );
    assert.throws(
        () => evaluateFraud(baseInput({ account: baseAccount({ blockedUntil: undefined }) })),
        /account\.blockedUntil must be explicitly provided/
    );
});

test("a canonical ISO UTC timestamp as produced by the Accounts DTO is accepted", () => {
    // Accounts DTO blockedUntil comes from Date#toISOString() (dto.js).
    const dtoTimestamp = new Date("2026-12-10T12:05:00Z").toISOString();
    assert.equal(dtoTimestamp, "2026-12-10T12:05:00.000Z");

    const future = evaluateFraud(baseInput({ account: baseAccount({ blockedUntil: dtoTimestamp }) }));
    assert.equal(future.code, "ACCOUNT_BLOCKED");
    assert.equal(future.blockedUntil.toISOString(), dtoTimestamp);

    const pastDtoTimestamp = new Date("2026-12-10T11:50:00Z").toISOString();
    assert.equal(
        evaluateFraud(baseInput({ account: baseAccount({ blockedUntil: pastDtoTimestamp }) })).allowed,
        true
    );
});

test("blockedUntil values other than null or a canonical ISO UTC timestamp throw", () => {
    for (const blockedUntil of [
        "not-a-date",
        "",
        123,
        "12/10/2026",
        "2026-02-30T12:05:00.000Z",
        "2026-12-10T12:05:00Z",
        "2026-12-10T12:05:00.000+00:00"
    ]) {
        assert.throws(
            () => evaluateFraud(baseInput({ account: baseAccount({ blockedUntil }) })),
            /account\.blockedUntil must be null or a valid ISO date string/
        );
    }
});

test("dailyPaidAmountEGP must be explicitly provided; zero is valid", () => {
    const missing = baseInput();
    delete missing.dailyPaidAmountEGP;

    assert.throws(() => evaluateFraud(missing), /dailyPaidAmountEGP is required/);
    assert.throws(() => evaluateFraud(baseInput({ dailyPaidAmountEGP: null })), /dailyPaidAmountEGP is required/);
    assert.throws(() => evaluateFraud(baseInput({ dailyPaidAmountEGP: "" })), /dailyPaidAmountEGP is required/);
    assert.equal(evaluateFraud(baseInput({ dailyPaidAmountEGP: "0.00" })).allowed, true);
    assert.equal(evaluateFraud(baseInput({ dailyPaidAmountEGP: 0 })).allowed, true);
});

test("dailyPaidAmountEGP invalid values throw clear errors", () => {
    assert.throws(() => evaluateFraud(baseInput({ dailyPaidAmountEGP: "abc" })), /Invalid money amount/);
    assert.throws(
        () => evaluateFraud(baseInput({ dailyPaidAmountEGP: "1.234" })),
        (error) => error instanceof RangeError && /at most 2 decimal places/.test(error.message)
    );
    assert.throws(
        () => evaluateFraud(baseInput({ dailyPaidAmountEGP: "-1.00" })),
        /dailyPaidAmountEGP cannot be negative/
    );
});

test("paymentsLastMinute must be explicitly provided; zero is valid", () => {
    const missing = baseInput();
    delete missing.paymentsLastMinute;

    assert.throws(() => evaluateFraud(missing), /paymentsLastMinute is required/);
    assert.throws(() => evaluateFraud(baseInput({ paymentsLastMinute: null })), /paymentsLastMinute is required/);
    assert.equal(evaluateFraud(baseInput({ paymentsLastMinute: 0 })).allowed, true);
});

test("paymentsLastMinute must be a non-negative safe integer", () => {
    for (const paymentsLastMinute of [-1, 1.5, "6", NaN, Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(
            () => evaluateFraud(baseInput({ paymentsLastMinute })),
            /paymentsLastMinute must be a non-negative safe integer/
        );
    }
});

test("invalid verification levels and policies are rejected by the domain unchanged", () => {
    assert.throws(
        () => evaluateFraud(baseInput({ account: baseAccount({ verificationLevel: null }) })),
        /Invalid verification level/
    );
    assert.throws(
        () => evaluateFraud(baseInput({ account: baseAccount({ verificationLevel: "GOLD" }) })),
        /Invalid verification level/
    );
    assert.throws(() => evaluateFraud(baseInput({ billAmountEGP: "abc" })), /Invalid money amount/);
    assert.throws(
        () => evaluateFraud(baseInput({ billAmountEGP: "1.234" })),
        (error) => error instanceof RangeError && /at most 2 decimal places/.test(error.message)
    );
    assert.throws(() => evaluateFraud(baseInput({ limitPolicy: null })), /Limit policy is required/);
    assert.throws(
        () => evaluateFraud(baseInput({ now: "not-a-date" })),
        /Invalid current date/
    );
});

test("a snake_case limit policy is rejected: the camelCase DTO is the contract", () => {
    const snakeCasePolicy = {
        min_single_payment: "5.00",
        max_single_payment: "10000.00",
        basic_daily_limit: "5000.00",
        verified_daily_limit: "30000.00",
        max_payments_in_window: 5,
        velocity_window_seconds: 60,
        block_duration_minutes: 10
    };

    assert.throws(() => evaluateFraud(baseInput({ limitPolicy: snakeCasePolicy })), /Invalid money amount/);
});

test("a complete Fees DTO produces the correct domain policy", () => {
    // Custom DTO values (not the seeded defaults) must drive the decision:
    // money fields are mapped from their EGP-suffixed names, ints forwarded.
    const customPolicy = {
        ...LIMIT_POLICY,
        minSinglePaymentEGP: "10.00",
        blockDurationMinutes: 15
    };

    assert.equal(
        evaluateFraud(baseInput({ limitPolicy: customPolicy, billAmountEGP: "9.99" })).code,
        "BELOW_MINIMUM_SINGLE_PAYMENT"
    );

    const velocity = evaluateFraud(baseInput({ limitPolicy: customPolicy, paymentsLastMinute: 6 }));
    assert.equal(velocity.code, "VELOCITY_LIMIT_EXCEEDED");
    assert.equal(velocity.blockedUntil.toISOString(), "2026-12-10T12:15:00.000Z");
});

test("limitPolicyId and isActive do not affect the Fraud decision", () => {
    const baseResult = evaluateFraud(baseInput());
    const alteredMeta = evaluateFraud(
        baseInput({
            limitPolicy: {
                ...LIMIT_POLICY,
                limitPolicyId: "99999999-9999-4999-8999-999999999999",
                isActive: false
            },
            paymentsLastMinute: 6
        })
    );
    const baseVelocityResult = evaluateFraud(baseInput({ paymentsLastMinute: 6 }));

    assert.deepEqual(baseResult, evaluateFraud(baseInput()));
    assert.deepEqual(alteredMeta, baseVelocityResult);
});

test("missing required Fees DTO fields are rejected", () => {
    const moneyFields = [
        "minSinglePaymentEGP",
        "maxSinglePaymentEGP",
        "basicDailyLimitEGP",
        "verifiedDailyLimitEGP"
    ];
    const integerFields = ["maxPaymentsInWindow", "velocityWindowSeconds", "blockDurationMinutes"];

    for (const field of moneyFields) {
        const limitPolicy = { ...LIMIT_POLICY };
        delete limitPolicy[field];

        assert.throws(() => evaluateFraud(baseInput({ limitPolicy })), /Invalid money amount/);
    }

    for (const field of integerFields) {
        const limitPolicy = { ...LIMIT_POLICY };
        delete limitPolicy[field];

        assert.throws(
            () => evaluateFraud(baseInput({ limitPolicy })),
            new RegExp(`${field} must be a positive integer`)
        );
    }
});

test("the old domain-camelCase policy shape is not accepted through the Service", () => {
    const domainCamelCasePolicy = {
        minSinglePayment: "5.00",
        maxSinglePayment: "10000.00",
        basicDailyLimit: "5000.00",
        verifiedDailyLimit: "30000.00",
        maxPaymentsInWindow: 5,
        velocityWindowSeconds: 60,
        blockDurationMinutes: 10
    };

    assert.throws(
        () => evaluateFraud(baseInput({ limitPolicy: domainCamelCasePolicy })),
        /Invalid money amount/
    );
});

test("null or missing limit policy preserves the existing domain error", () => {
    const missing = baseInput();
    delete missing.limitPolicy;

    assert.throws(() => evaluateFraud(baseInput({ limitPolicy: null })), /Limit policy is required/);
    assert.throws(() => evaluateFraud(missing), /Limit policy is required/);
    assert.throws(() => evaluateFraud(baseInput({ limitPolicy: undefined })), /Limit policy is required/);
    assert.throws(() => evaluateFraud(baseInput({ limitPolicy: "policy" })), /Limit policy is required/);
});
