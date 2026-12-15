# Reconciliation module

**Responsibility:** accept a biller’s daily settlement batch, compare it with PayLink payments, and produce a report whose differences are flagged for support — never auto-rewriting payment states.

**Owns tables:** `settlement_batch`, `settlement_entry`, `reconciliation_report`, `reconciliation_discrepancy`.

**Public interface:** `submitSettlement(...)`, `getReport(reportId)`, `getDailySummary(date)` (contracts §2). The scheduled/nightly execution path lives in `services/reconciliation-worker/`; the API endpoint is the manual trigger used in tests/demos.

**Key rules (Wave A comparator, `comparePayments`):** match by `paymentReference` only (primary key, exact string — no trimming, normalization, or fallback matching); validate the settlement amount against the payment bill amount (never the total, which includes the service fee) and, when the payment carries a `billerReference`, compare it exactly. Discrepancy codes: `MISSING_PAYMENT_REFERENCE` (entry without a reference; no fallback association), `DUPLICATE_SETTLEMENT_ENTRY` (every occurrence of a duplicated reference, none matched, no winner picked), `PAYMENT_NOT_FOUND`, `AMOUNT_MISMATCH`, `BILLER_REFERENCE_MISMATCH`, and reverse-pass `MISSING_SETTLEMENT_ENTRY` for `COMPLETED` payments absent from settlement (`FAILED`/`REJECTED`/`REFUNDED` absent are not discrepancies). Invalid batches (non-array inputs, malformed records/references, invalid or negative money, invalid statuses, duplicate payment references in the payments input) are rejected with typed errors before any comparison. Status-dependent settlement-result comparison (Hard Case #7) is deferred pending the approved canonical settlement-result contract; the comparator never rewrites payment states or moves money.

**API:** `/reconciliation/settlements`, `/reconciliation/reports/{reportId}`, `/admin/reports/daily-summary`, plus Admin Console `GET /admin/reconciliation/batches`.

**Tests:** integration comparison scenarios; hard case #7.
