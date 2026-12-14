# Reconciliation module

**Responsibility:** accept a biller’s daily settlement batch, compare it with PayLink payments, and produce a report whose differences are flagged for support — never auto-rewriting payment states.

**Owns tables:** `settlement_batch`, `settlement_entry`, `reconciliation_report`, `reconciliation_discrepancy`.

**Public interface:** `submitSettlement(...)`, `getReport(reportId)`, `getDailySummary(date)` (contracts §2). The scheduled/nightly execution path lives in `services/reconciliation-worker/`; the API endpoint is the manual trigger used in tests/demos.

**Key rules:** match by `biller_reference` + amount; a settlement entry for a payment PayLink holds as `FAILED` (or any amount/status mismatch) becomes a discrepancy for support review; `Unknown` payments present in the settlement file resolve via the payments module’s `handleBillerResult`, not by editing rows here.

**API:** `/reconciliation/settlements`, `/reconciliation/reports/{reportId}`, `/admin/reports/daily-summary`, plus Admin Console `GET /admin/reconciliation/batches`.

**Tests:** integration comparison scenarios; hard case #7.
