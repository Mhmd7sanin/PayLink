// Who may do what in Reconciliation - one source of truth for the routes,
// the docs and the UI. Viewing is open to agents (they see the settlement
// status of the payments they made); changing anything is support/admin
// work; the fee/commission daily summary stays ADMIN-only (it is financial
// configuration data, not payment investigation).
const RECONCILIATION_ACCESS = Object.freeze({
    VIEW: Object.freeze(["AGENT", "SUPPORT_EMPLOYEE", "ADMIN"]),
    SUBMIT: Object.freeze(["SUPPORT_EMPLOYEE", "ADMIN"]),
    RESOLVE: Object.freeze(["SUPPORT_EMPLOYEE", "ADMIN"]),
    DAILY_SUMMARY: Object.freeze(["ADMIN"])
});

// A discrepancy is OPEN until someone closes it: RESOLVED (a real problem was
// fixed or explained) or IGNORED (known, no action needed). OPEN reopens it.
const DISCREPANCY_STATUSES = Object.freeze(["OPEN", "RESOLVED", "IGNORED"]);

module.exports = { RECONCILIATION_ACCESS, DISCREPANCY_STATUSES };
