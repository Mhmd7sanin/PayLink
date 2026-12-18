import { apiRequest } from "../api.js";
import { $, escapeHtml, setError, statusChip, formatDateTime, loadPaymentTrace, openDialog, closeDialog } from "../ui.js";
import { initHeader } from "../header.js";
import { getAccount } from "../session.js";
import { renderBatches, renderReconciliationReport } from "../reconciliation-view.js";

// Opens one payment's step-by-step timeline in a dialog (it replaces the
// page for a moment, keeps the list behind it, and closes with Esc, the
// Close button or a click on the backdrop).
async function showTrace(reference) {
    $("paymentReferenceInput").value = reference;
    setError($("historyError"), "");
    const dialog = $("paymentDialog");
    const body = $("paymentTimeline");
    body.innerHTML = `<p class="muted">Loading ${escapeHtml(reference)}…</p>`;
    openDialog(dialog);

    try {
        await loadPaymentTrace(apiRequest, reference, body);
    } catch (error) {
        setError($("historyError"), error.message);
        body.innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
    }
}

// Loads the signed-in account's payments; each row traces its timeline.
async function loadMyPayments() {
    const box = $("myPaymentsList");
    try {
        const payments = await apiRequest("/payments");
        box.innerHTML = payments.length
            ? payments.map((p) => `
                <div class="list-row">
                  <div><strong>${escapeHtml(p.paymentReference)}</strong> ${statusChip(p.status)}
                  <small>${escapeHtml(p.billAmountEGP)} EGP + ${escapeHtml(p.serviceFeeEGP)} fee = ${escapeHtml(p.totalAmountEGP)} EGP · ${escapeHtml(formatDateTime(p.createdAt))}</small></div>
                  <button type="button" class="secondary" data-ref="${escapeHtml(p.paymentReference)}">View timeline</button>
                </div>`).join("")
            : `<p class="muted">No payments yet — pay your first bill from the Pay a Bill page.</p>`;
        box.querySelectorAll("[data-ref]").forEach((btn) => {
            btn.addEventListener("click", () => showTrace(btn.dataset.ref));
        });
    } catch (error) {
        box.innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
    }
}

async function handleSearch(event) {
    event.preventDefault();
    setError($("historyError"), "");
    const reference = $("paymentReferenceInput").value.trim();
    if (reference) await showTrace(reference);
}

// Read-only settlement view (agent): the same reports support works on,
// without the close/reopen controls.
async function loadSettlementBatches() {
    const box = $("settlementBatches");
    box.innerHTML = `<p class="muted">Loading settlement batches…</p>`;
    try {
        renderBatches(box, await apiRequest("/admin/reconciliation/batches"), {
            onOpen: async (reportId) => {
                const host = $("settlementReport");
                host.innerHTML = `<p class="muted">Loading report…</p>`;
                try {
                    renderReconciliationReport(host, await apiRequest(`/reconciliation/reports/${encodeURIComponent(reportId)}`));
                    host.scrollIntoView({ behavior: "smooth", block: "start" });
                } catch (error) {
                    host.innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
                }
            }
        });
    } catch (error) {
        box.innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
    }
}

if (initHeader("history")) {
    $("paymentSearchForm").addEventListener("submit", handleSearch);
    $("closePaymentDialog").addEventListener("click", () => closeDialog($("paymentDialog")));
    $("paymentDialog").addEventListener("click", (event) => {
        // Clicks on the backdrop land on the dialog element itself.
        if (event.target === event.currentTarget) closeDialog(event.currentTarget);
    });
    loadMyPayments();

    // Agents can follow settlement checks; support/admin have the console.
    if (getAccount()?.role === "AGENT") {
        $("settlementPanel").hidden = false;
        $("loadSettlementBatches").addEventListener("click", loadSettlementBatches);
    }

    // Arriving from the global header search: ?reference=PAY-...
    const reference = new URLSearchParams(window.location.search).get("reference");
    if (reference) showTrace(reference);
}
