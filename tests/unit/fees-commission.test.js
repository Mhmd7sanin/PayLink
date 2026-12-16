const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const Decimal = require("decimal.js");

const { formatEGP } = require("../../src/domain/money");
const { calculateCommission } = require("../../src/modules/fees/commissions/commissions.service");

const AGENT_ACCOUNT_ID = "agent-account-1";

// Loads src/config.js in a fresh process with the given env overrides
// (config is a load-time singleton, so in-process re-require cannot
// re-test env parsing). Overrides with value `undefined` remove the var.
function runConfigInSubprocess(overrides = {}) {
    const env = { ...process.env };
    for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) {
            delete env[key];
        } else {
            env[key] = value;
        }
    }
    const configPath = path.join(__dirname, "..", "..", "src", "config.js");
    const script = `process.stdout.write(String(require(${JSON.stringify(configPath)}).agentCommissionRate))`;
    return spawnSync(process.execPath, ["-e", script], { env, encoding: "utf8" });
}

test("default commission rate is 40 percent (percentage points)", () => {
    const result = calculateCommission({ serviceFeeEGP: "2.50", agentAccountId: AGENT_ACCOUNT_ID });

    assert.equal(Decimal.isDecimal(result.commissionRatePercent), true);
    // Serializes to NUMERIC(9,4) as 40.0000, not 0.4000.
    assert.equal(result.commissionRatePercent.toFixed(4), "40.0000");
    assert.equal(result.isEligible, true);
    assert.equal(formatEGP(result.commissionAmountEGP), "1.00");
});

test("config defaults AGENT_COMMISSION_RATE to the string \"40\"", () => {
    const run = runConfigInSubprocess({ AGENT_COMMISSION_RATE: undefined });

    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "40");
});

test("2.50 EGP fee at 40% yields 1.00 EGP commission", () => {
    const result = calculateCommission({ serviceFeeEGP: "2.50", agentAccountId: AGENT_ACCOUNT_ID });
    assert.equal(formatEGP(result.commissionAmountEGP), "1.00");
});

test("1.50 EGP fee at 40% yields 0.60 EGP commission", () => {
    const result = calculateCommission({ serviceFeeEGP: "1.50", agentAccountId: AGENT_ACCOUNT_ID });
    assert.equal(formatEGP(result.commissionAmountEGP), "0.60");
});

test("3.00 EGP fee at 40% yields 1.20 EGP commission", () => {
    const result = calculateCommission({ serviceFeeEGP: "3.00", agentAccountId: AGENT_ACCOUNT_ID });
    assert.equal(formatEGP(result.commissionAmountEGP), "1.20");
});

test("commission rounds half-up exactly once: 1.13 EGP fee yields 0.45 EGP", () => {
    // 1.13 * 40 / 100 = 0.452 -> 0.45
    const result = calculateCommission({ serviceFeeEGP: "1.13", agentAccountId: AGENT_ACCOUNT_ID });
    assert.equal(Decimal.isDecimal(result.commissionAmountEGP), true);
    assert.equal(formatEGP(result.commissionAmountEGP), "0.45");
});

test("tiny fee rounds to zero commission: 0.01 EGP fee yields 0.00 EGP", () => {
    // 0.01 * 40 / 100 = 0.004 -> 0.00
    const result = calculateCommission({ serviceFeeEGP: "0.01", agentAccountId: AGENT_ACCOUNT_ID });
    assert.equal(formatEGP(result.commissionAmountEGP), "0.00");
    assert.equal(result.isEligible, true);
});

test("zero service fee yields zero commission and stays eligible with an agent", () => {
    const result = calculateCommission({ serviceFeeEGP: "0.00", agentAccountId: AGENT_ACCOUNT_ID });

    assert.equal(formatEGP(result.commissionAmountEGP), "0.00");
    assert.equal(result.isEligible, true);
});

test("missing agentAccountId is ineligible with zero commission but keeps the rate", () => {
    for (const agentAccountId of [undefined, null, "", "   ", "\t\n "]) {
        const result = calculateCommission({ serviceFeeEGP: "2.50", agentAccountId });

        assert.equal(result.isEligible, false);
        assert.equal(formatEGP(result.commissionAmountEGP), "0.00");
        assert.equal(result.commissionRatePercent.toFixed(4), "40.0000");
    }

    const omitted = calculateCommission({ serviceFeeEGP: "2.50" });
    assert.equal(omitted.isEligible, false);
    assert.equal(formatEGP(omitted.commissionAmountEGP), "0.00");
});

test("non-string, non-null agentAccountId values throw TypeError", () => {
    for (const agentAccountId of [42, 0, true, false, {}, [], new Decimal(7)]) {
        assert.throws(
            () => calculateCommission({ serviceFeeEGP: "2.50", agentAccountId }),
            (error) => error instanceof TypeError && /Invalid agentAccountId/.test(error.message),
            `agentAccountId ${String(agentAccountId)} should throw TypeError`
        );
    }
});

test("exact ROUND_HALF_UP boundary: 1.15 EGP at 10% yields 0.12 EGP", () => {
    // 1.15 * 10 / 100 = 0.115 exactly -> half-up to 0.12 (floats would give 0.11).
    const result = calculateCommission({
        serviceFeeEGP: "1.15",
        agentAccountId: AGENT_ACCOUNT_ID,
        commissionRatePercent: "10"
    });

    assert.equal(result.commissionRatePercent.toFixed(4), "10.0000");
    assert.equal(result.isEligible, true);
    assert.equal(formatEGP(result.commissionAmountEGP), "0.12");
});

test("negative service fee is rejected", () => {
    assert.throws(
        () => calculateCommission({ serviceFeeEGP: "-1.00", agentAccountId: AGENT_ACCOUNT_ID }),
        /Service fee cannot be negative/
    );
});

test("service fee with more than 2 decimal places is rejected", () => {
    assert.throws(
        () => calculateCommission({ serviceFeeEGP: "1.234", agentAccountId: AGENT_ACCOUNT_ID }),
        /at most 2 decimal places/
    );
});

test("invalid commission rates are rejected", () => {
    const invalidRates = [
        ["-1", /cannot be negative/],
        ["101", /must not exceed 100/],
        ["100.01", /must not exceed 100/],
        ["40.00001", /at most 4 decimal places/],
        ["abc", /Invalid commission rate/]
    ];

    for (const [commissionRatePercent, pattern] of invalidRates) {
        assert.throws(
            () => calculateCommission({
                serviceFeeEGP: "10.00",
                agentAccountId: AGENT_ACCOUNT_ID,
                commissionRatePercent
            }),
            pattern,
            `rate ${commissionRatePercent} should be rejected`
        );
    }
});

test("invalid AGENT_COMMISSION_RATE env values fail fast at config load", () => {
    for (const bad of ["-1", "101", "40.00001", "abc", ""]) {
        const run = runConfigInSubprocess({ AGENT_COMMISSION_RATE: bad });

        assert.notEqual(run.status, 0, `rate "${bad}" should fail config load`);
        assert.match(run.stderr, /AGENT_COMMISSION_RATE/);
    }
});

test("a configurable rate of 25% calculates commission in percentage points", () => {
    const result = calculateCommission({
        serviceFeeEGP: "10.00",
        agentAccountId: AGENT_ACCOUNT_ID,
        commissionRatePercent: "25"
    });

    assert.equal(result.commissionRatePercent.toFixed(4), "25.0000");
    assert.equal(result.isEligible, true);
    assert.equal(formatEGP(result.commissionAmountEGP), "2.50");
});

test("boundary rates 0% and 100% are accepted", () => {
    const zero = calculateCommission({
        serviceFeeEGP: "10.00",
        agentAccountId: AGENT_ACCOUNT_ID,
        commissionRatePercent: "0"
    });
    assert.equal(formatEGP(zero.commissionAmountEGP), "0.00");

    const full = calculateCommission({
        serviceFeeEGP: "10.00",
        agentAccountId: AGENT_ACCOUNT_ID,
        commissionRatePercent: "100"
    });
    assert.equal(formatEGP(full.commissionAmountEGP), "10.00");
});
