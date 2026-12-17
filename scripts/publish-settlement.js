// Manual asynchronous settlement producer (the in-repository producer for
// the reconciliation worker path; see ADR-003):
//
//   node scripts/publish-settlement.js <settlement.json> [--submission-id <id>]
//
// Reads a SettlementSubmitRequest JSON document
// ({ billerId, settlementDate, fileName?, submissionId?, entries[] }),
// validates it, stamps a stable submissionId (explicit --submission-id or
// payload value wins, otherwise a deterministic content hash), and publishes
// the existing SettlementSubmitted contract via publishSettlementSubmitted().
// The reconciliation worker consumes it and persists batch + report.
//
// A real scheduler (cron/nightly job/biller gateway) can invoke this exact
// command; no scheduler is implemented here. The synchronous API
// (POST /reconciliation/settlements) does NOT use this script and does not
// publish — the two paths are mutually exclusive per submission (the shared
// submissionId deduplicates any accidental overlap).
const fs = require("node:fs");

try {
    if (fs.existsSync(".env")) {
        process.loadEnvFile(".env");
    }
} catch {
    // Env vars may be injected directly (Docker/CI); .env is optional.
}

const { publishSettlementSubmitted, closePublisher } = require("../src/modules/reconciliation/publisher");
const { resolveSubmissionId } = require("../src/modules/reconciliation/submission-id");
const { parseEGP } = require("../src/domain/money");

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function fail(message) {
    console.error(`publish-settlement: ${message}`);
    process.exitCode = 1;
}

// Validates the required SettlementSubmitRequest fields (full business
// validation still happens in the reconciliation service on consume).
function validatePayload(payload) {
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
        return "settlement JSON must be an object";
    }
    if (typeof payload.billerId !== "string" || !UUID_PATTERN.test(payload.billerId)) {
        return "billerId must be a UUID";
    }
    if (typeof payload.settlementDate !== "string" || !DATE_PATTERN.test(payload.settlementDate)) {
        return "settlementDate must be a date (YYYY-MM-DD)";
    }
    if (!Array.isArray(payload.entries)) {
        return "entries must be an array";
    }
    for (let i = 0; i < payload.entries.length; i += 1) {
        const entry = payload.entries[i];
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
            return `entries[${i}] must be an object`;
        }
        if (typeof entry.billerReference !== "string" || entry.billerReference.trim() === "") {
            return `entries[${i}].billerReference must be a non-empty string`;
        }
        if (entry.paymentReference !== undefined && entry.paymentReference !== null &&
            (typeof entry.paymentReference !== "string" || entry.paymentReference.trim() === "")) {
            return `entries[${i}].paymentReference must be a non-empty string`;
        }
        try {
            const amount = parseEGP(entry.amountEGP);
            if (amount.isNegative()) {
                return `entries[${i}].amountEGP must not be negative`;
            }
        } catch {
            return `entries[${i}].amountEGP is invalid: ${String(entry.amountEGP)}`;
        }
        if (entry.paymentResult !== undefined && entry.paymentResult !== null &&
            typeof entry.paymentResult !== "string") {
            return `entries[${i}].paymentResult must be a string`;
        }
    }
    if (payload.submissionId !== undefined && payload.submissionId !== null &&
        (typeof payload.submissionId !== "string" || payload.submissionId.trim() === "")) {
        return "submissionId must be a non-empty string";
    }
    return null;
}

async function main() {
    const args = process.argv.slice(2);
    let filePath = null;
    let submissionIdOverride = null;
    for (let i = 0; i < args.length; i += 1) {
        if (args[i] === "--submission-id") {
            submissionIdOverride = args[i + 1] || null;
            i += 1;
        } else if (!filePath) {
            filePath = args[i];
        } else {
            fail(`unexpected argument: ${args[i]}`);
            return;
        }
    }

    if (!filePath) {
        fail("usage: node scripts/publish-settlement.js <settlement.json> [--submission-id <id>]");
        return;
    }

    let payload;
    try {
        payload = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (error) {
        fail(`cannot read/parse ${filePath}: ${error.message}`);
        return;
    }

    const validationError = validatePayload(payload);
    if (validationError) {
        fail(validationError);
        return;
    }

    if (submissionIdOverride !== null &&
        (typeof submissionIdOverride !== "string" || submissionIdOverride.trim() === "")) {
        fail("--submission-id must be a non-empty string");
        return;
    }

    const stamped = {
        ...payload,
        submissionId: submissionIdOverride ?? resolveSubmissionId(payload)
    };

    const published = await publishSettlementSubmitted(stamped);
    if (!published) {
        fail("failed to publish SettlementSubmitted (is RabbitMQ reachable?)");
        return;
    }
    console.log(
        `Published SettlementSubmitted for biller ${stamped.billerId} on ${stamped.settlementDate} ` +
        `(submissionId: ${stamped.submissionId})`
    );
}

(async () => {
    try {
        await main();
    } catch (error) {
        fail(error?.message ?? String(error));
    } finally {
        await closePublisher().catch(() => {});
    }
})();
