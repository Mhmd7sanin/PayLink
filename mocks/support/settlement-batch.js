// Settlement-file simulator for the biller mocks (hard case #7 flow): after
// every N successful payments, the mock "sends its settlement file" by
// publishing the real SettlementSubmitted event - the same contract
// scripts/publish-settlement.js and the reconciliation worker use - built
// from the payments the mock actually recorded. That lets reconciliation be
// tested end to end without hand-written JSON.
//
// Configured by environment in Compose:
//   SETTLEMENT_BILLER_ID   catalog UUID of this biller; unset = disabled
//   SETTLEMENT_EVERY_N     one file per N successful payments (default 3, 0 = off)
//   SETTLEMENT_MODE        clean | mixed (mixed adds one bad entry every
//                          second file, so there is always something to solve)
//   SETTLEMENT_DELAY_MS    wait before publishing so PayLink commits (default 2000)
// Tests inject the options instead (fake publish + immediate schedule).

const CAIRO_DATE = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Cairo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
});

const SETTLEMENT_MODES = ["clean", "mixed"];

function createSettlementBatches({
    billerCode = "MOCK",
    billerId = null,
    everyN = 3,
    mode = "clean",
    delayMs = 2000,
    publish = null,
    now = () => new Date(),
    schedule = (fn, ms) => {
        const timer = setTimeout(fn, ms);
        timer.unref?.();
    }
} = {}) {
    if (!Number.isInteger(everyN) || everyN < 0) {
        throw new TypeError("everyN must be a non-negative integer");
    }
    if (!SETTLEMENT_MODES.includes(mode)) {
        throw new TypeError(`Unsupported settlement mode: ${mode} (supported: ${SETTLEMENT_MODES.join(", ")})`);
    }

    const pending = []; // entries recorded since the last file
    let fileSequence = 0;
    let sentFiles = 0;

    const enabled = () => Boolean(billerId) && everyN > 0 && typeof publish === "function";

    // Records one settled payment; every Nth one publishes a file with all
    // the entries recorded since the previous file. Returns the payload when
    // a file was triggered, else null. Never throws into the payment path.
    function recordPayment({ paymentReference, billerReference = null, amountEGP, result = "PAID" } = {}) {
        if (!enabled() || result !== "PAID") return null;
        if (!paymentReference || amountEGP === undefined || amountEGP === null) return null;

        pending.push({
            paymentReference,
            billerReference,
            amountEGP: String(amountEGP),
            paymentResult: "PAID"
        });
        if (pending.length < everyN) return null;

        const entries = pending.splice(0, pending.length);
        fileSequence += 1;
        const date = CAIRO_DATE.format(now());
        const payload = {
            billerId,
            settlementDate: date,
            fileName: `${String(billerCode).toLowerCase()}-settlement-${date}-${fileSequence}.json`,
            entries
        };

        if (mode === "mixed" && fileSequence % 2 === 0) {
            // One entry that cannot match: a discrepancy always exists.
            payload.entries = [
                ...entries,
                {
                    paymentReference: `PAY-MOCK-UNKNOWN-${fileSequence}`,
                    billerReference: "MOCK-UNKNOWN",
                    amountEGP: "10.00",
                    paymentResult: "PAID"
                }
            ];
        }

        schedule(() => {
            Promise.resolve()
                .then(() => publish(payload))
                .then((ok) => {
                    if (ok !== false) sentFiles += 1;
                })
                .catch((error) => {
                    console.error(`Settlement publish failed for ${billerCode}:`, error.message);
                });
        }, delayMs);

        return payload;
    }

    return { recordPayment, enabled, stats: () => ({ sentFiles, pending: pending.length }) };
}

// Reads the Compose environment. The real publisher is required only when
// the feature is on, so tests and plain local runs never touch RabbitMQ.
function settlementOptionsFromEnv(env = process.env) {
    const billerId = env.SETTLEMENT_BILLER_ID || null;
    const options = {
        billerId,
        everyN: env.SETTLEMENT_EVERY_N === undefined ? 3 : Number(env.SETTLEMENT_EVERY_N),
        mode: env.SETTLEMENT_MODE || "clean",
        delayMs: env.SETTLEMENT_DELAY_MS === undefined ? 2000 : Number(env.SETTLEMENT_DELAY_MS)
    };

    if (billerId) {
        const { publishSettlementSubmitted } = require("../../src/modules/reconciliation/publisher");
        options.publish = publishSettlementSubmitted;
    }
    return options;
}

module.exports = { createSettlementBatches, settlementOptionsFromEnv, SETTLEMENT_MODES };
