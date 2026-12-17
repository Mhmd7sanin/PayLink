const { createHash } = require("node:crypto");
const { parseEGP, formatEGP } = require("../../domain/money");

// Stable settlement submission identity (idempotency).
//
// An explicit submissionId from the producer/API caller always wins and is
// preserved verbatim across publisher retries, broker redelivery, and the
// worker -> service hop, so the same logical submission deduplicates to one
// batch/report (enforced by the one_batch_per_submission unique index).
//
// When none is supplied, the id is derived deterministically from the
// submission content (biller, date, normalized entries) — never randomly —
// so a retry of the identical submission derives the identical id and also
// deduplicates, while any content change yields a different id.

function normalizeAmount(value) {
    try {
        return formatEGP(parseEGP(value));
    } catch {
        return value === undefined ? null : String(value);
    }
}

function deriveSubmissionId({ billerId, settlementDate, entries }) {
    const canonical = {
        billerId: billerId ?? null,
        settlementDate: settlementDate ?? null,
        entries: Array.isArray(entries)
            ? entries.map((entry) => ({
                paymentReference: entry?.paymentReference ?? null,
                billerReference: entry?.billerReference ?? null,
                amountEGP: normalizeAmount(entry?.amountEGP),
                paymentResult: entry?.paymentResult ?? null
            }))
            : entries ?? null
    };
    const digest = createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
    return `sha256:${digest}`;
}

// Returns the explicit submissionId when present and non-blank, else the
// deterministic content-derived id. Never throws for malformed payloads
// (full validation happens in the service; this helper only stamps ids).
function resolveSubmissionId(input) {
    if (input && typeof input.submissionId === "string" && input.submissionId.trim() !== "") {
        return input.submissionId;
    }
    return deriveSubmissionId(input || {});
}

module.exports = { resolveSubmissionId, deriveSubmissionId };
