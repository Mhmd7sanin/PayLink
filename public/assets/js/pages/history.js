import { apiRequest } from "../api.js";
import { $, escapeHtml, setError, statusChip, formatDateTime, loadPaymentTrace } from "../ui.js";
import { initHeader } from "../header.js";

// Shows the step-by-step timeline for one payment reference.
async function showTrace(reference) {
    $("paymentReferenceInput").value = reference;
    try {
        await loadPaymentTrace(apiRequest, reference, $("paymentTimeline"));
    } catch (error) {
        setError($("historyError"), error.message);
        $("paymentTimeline").innerHTML = "";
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

if (initHeader("history")) {
    $("paymentSearchForm").addEventListener("submit", handleSearch);
    loadMyPayments();

    // Arriving from the global header search: ?reference=PAY-...
    const reference = new URLSearchParams(window.location.search).get("reference");
    if (reference) showTrace(reference);
}
