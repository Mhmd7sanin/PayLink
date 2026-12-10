const test = require("node:test");
const assert = require("node:assert/strict");

const { checkFraud, fraudChecks } = require("../../src/domain/fraud");

// Same values as the active payment_limit_policy seed row (brief section 2.6).
const LIMIT_POLICY = {
    minSinglePayment: "5.00",
    maxSinglePayment: "10000.00",
    basicDailyLimit: "5000.00",
    verifiedDailyLimit: "30000.00",
    maxPaymentsInWindow: 5,
    velocityWindowSeconds: 60,
    blockDurationMinutes: 10
};

const NOW = new Date("2026-12-10T12:00:00Z");

function baseContext(overrides = {}) {
    return {
        accountStatus: "ACTIVE",
        blockedUntil: null,
        verificationLevel: "BASIC",
        billAmountEGP: "350.00",
        dailyPaidAmountEGP: "0.00",
        paymentsLastMinute: 0,
        limitPolicy: LIMIT_POLICY,
        now: NOW,
        ...overrides
    };
}

test("a normal payment passes all fraud checks", () => {
    const result = checkFraud(baseContext());

    assert.equal(result.allowed, true);
    assert.equal(result.code, null);
    assert.equal(result.reason, null);
    assert.equal(result.blockedUntil, null);
});

test("the chain runs blocked -> single-payment limits -> daily limit -> velocity", () => {
    assert.deepEqual(
        fraudChecks.map((check) => check.name),
        ["blockedAccount", "singlePaymentLimits", "dailyLimit", "velocity"]
    );
});

test("blocked accounts are rejected", () => {
    const manualBlock = checkFraud(baseContext({ accountStatus: "BLOCKED" }));
    assert.equal(manualBlock.allowed, false);
    assert.equal(manualBlock.code, "ACCOUNT_BLOCKED");

    const temporaryBlock = checkFraud(
        baseContext({
            accountStatus: "BLOCKED",
            blockedUntil: new Date("2026-12-10T12:05:00Z")
        })
    );
    assert.equal(temporaryBlock.allowed, false);
    assert.equal(temporaryBlock.code, "ACCOUNT_BLOCKED");
});

test("an expired temporary block no longer blocks by itself", () => {
    const result = checkFraud(
        baseContext({
            accountStatus: "ACTIVE",
            blockedUntil: new Date("2026-12-10T11:50:00Z")
        })
    );

    assert.equal(result.allowed, true);
});

test("single-payment minimum and maximum are enforced, boundaries allowed", () => {
    assert.equal(checkFraud(baseContext({ billAmountEGP: "4.99" })).code, "BELOW_MINIMUM_SINGLE_PAYMENT");
    assert.equal(checkFraud(baseContext({ billAmountEGP: "5.00" })).allowed, true);
    // 10,000 EGP is the single-payment maximum; use a verified account so
    // the 30,000 EGP daily limit does not reject it first.
    assert.equal(
        checkFraud(baseContext({ billAmountEGP: "10000.00", verificationLevel: "VERIFIED" })).allowed,
        true
    );
    assert.equal(checkFraud(baseContext({ billAmountEGP: "10000.01" })).code, "ABOVE_MAXIMUM_SINGLE_PAYMENT");
});

test("daily limit uses the bill amount only, per verification level", () => {
    // Basic limit 5,000: 4,800 already paid + 200.00 = exactly 5,000 -> allowed.
    assert.equal(
        checkFraud(baseContext({ billAmountEGP: "200.00", dailyPaidAmountEGP: "4800.00" })).allowed,
        true
    );
    // One piastre over the daily limit -> rejected.
    assert.equal(
        checkFraud(baseContext({ billAmountEGP: "200.01", dailyPaidAmountEGP: "4800.00" })).code,
        "DAILY_LIMIT_EXCEEDED"
    );
    // Verified limit 30,000.
    assert.equal(
        checkFraud(
            baseContext({
                verificationLevel: "VERIFIED",
                billAmountEGP: "10000.00",
                dailyPaidAmountEGP: "20000.00"
            })
        ).allowed,
        true
    );
    assert.equal(
        checkFraud(
            baseContext({
                verificationLevel: "VERIFIED",
                billAmountEGP: "10000.00",
                dailyPaidAmountEGP: "20000.01"
            })
        ).code,
        "DAILY_LIMIT_EXCEEDED"
    );
});

test("more than 5 payments in 60 seconds blocks the account for 10 minutes", () => {
    assert.equal(checkFraud(baseContext({ paymentsLastMinute: 5 })).allowed, true);

    const blocked = checkFraud(baseContext({ paymentsLastMinute: 6 }));
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.code, "VELOCITY_LIMIT_EXCEEDED");
    assert.equal(blocked.blockedUntil.toISOString(), "2026-12-10T12:10:00.000Z");
});

test("the first failing check in the chain wins", () => {
    // Blocked beats every later problem.
    assert.equal(
        checkFraud(
            baseContext({
                accountStatus: "BLOCKED",
                billAmountEGP: "1.00",
                paymentsLastMinute: 99
            })
        ).code,
        "ACCOUNT_BLOCKED"
    );
    // Single-payment limit beats daily limit and velocity.
    assert.equal(
        checkFraud(
            baseContext({ billAmountEGP: "20000.00", dailyPaidAmountEGP: "4900.00", paymentsLastMinute: 99 })
        ).code,
        "ABOVE_MAXIMUM_SINGLE_PAYMENT"
    );
    // Daily limit beats velocity.
    assert.equal(
        checkFraud(baseContext({ billAmountEGP: "200.01", dailyPaidAmountEGP: "4800.00", paymentsLastMinute: 99 }))
            .code,
        "DAILY_LIMIT_EXCEEDED"
    );
});

test("invalid verification levels and policies are rejected clearly", () => {
    assert.throws(() => checkFraud(baseContext({ verificationLevel: "GOLD" })), /Invalid verification level/);
    assert.throws(() => checkFraud(baseContext({ limitPolicy: null })), /Limit policy is required/);
    assert.throws(
        () => checkFraud(baseContext({ paymentsLastMinute: -1 })),
        /paymentsLastMinute/
    );
});
