import { escapeHtml, statusChip, formatDateTime, formatRelative } from "./ui.js";

// Shared Reconciliation rendering for the admin console (support/admin,
// can resolve) and the agent history page (read-only). Pure presentation:
// data comes from the API, actions come back through the callbacks.

// One line that explains a discrepancy type in plain words.
const TYPE_HINTS = {
    AMOUNT_MISMATCH: "The settlement amount differs from the PayLink payment.",
    BILLER_REFERENCE_MISMATCH: "The settlement and PayLink use different biller references.",
    PAYMENT_NOT_FOUND: "The settlement lists a reference PayLink does not know.",
    MISSING_SETTLEMENT_ENTRY: "A PayLink payment is absent from the settlement file.",
    DUPLICATE_SETTLEMENT_ENTRY: "The same reference appears more than once in the file.",
    PAID_AT_BILLER_MARKED_FAILED: "The biller says paid, but PayLink has this payment FAILED."
};

function typeHint(type) {
    return TYPE_HINTS[type] || "The settlement file and PayLink disagree on this entry.";
}

function discrepancyStatusClass(status) {
    return status === "RESOLVED" ? "ok" : status === "IGNORED" ? "" : "warn";
}

// Renders one report with its discrepancies. canResolve shows the close /
// reopen controls; onResolve(id, { resolution, note }) is awaited.
export function renderReconciliationReport(container, report, { canResolve = false, onResolve = null } = {}) {
    const discrepancies = report.discrepancies || [];
    const open = discrepancies.filter((d) => d.status === "OPEN").length;

    container.innerHTML = `
        <div class="report-head">
          <div>
            <h4>Report <span class="cell-mono">${escapeHtml(shortId(report.reportId))}</span></h4>
            <p class="muted">Settlement date ${escapeHtml(report.reportDate)}${report.generatedAt ? ` · generated ${escapeHtml(formatDateTime(report.generatedAt))}` : ""} · submission <span class="cell-mono">${escapeHtml(shortId(report.submissionId || "—"))}</span></p>
          </div>
          <div class="report-counts">
            ${statusChip(report.status)}
            <span class="status-chip ${open ? "warn" : "ok"}">${open} open</span>
            <span class="status-chip">${discrepancies.length - open} closed</span>
          </div>
        </div>
        ${renderEntriesTable(report.entries || [])}
        ${discrepancies.length
            ? `<div class="discrepancy-list">${discrepancies.map((d) => renderDiscrepancy(d, canResolve)).join("")}</div>`
            : ""}`;

    if (canResolve && typeof onResolve === "function") {
        container.querySelectorAll("[data-resolve-id]").forEach((form) => {
            form.addEventListener("submit", async (event) => {
                event.preventDefault();
                const id = form.dataset.resolveId;
                const resolution = form.querySelector("[data-resolution]").value;
                const note = form.querySelector("[data-note]").value.trim();
                const errorBox = form.querySelector(".form-error");
                const button = form.querySelector("button[type=submit]");
                errorBox.textContent = "";
                button.disabled = true;
                try {
                    await onResolve(id, { resolution, note });
                } catch (error) {
                    errorBox.textContent = error.message;
                    button.disabled = false;
                }
            });
        });
    }
}

// The settlement file itself, entry by entry, with what PayLink knows about
// each referenced payment (who paid, which service, the amounts, the match).
function renderEntriesTable(entries) {
    if (!entries.length) {
        return "";
    }
    return `
        <div class="table-wrap entries-table">
          <table class="data-table">
            <thead><tr>
              <th scope="col">Payment</th><th scope="col">Customer</th><th scope="col">Biller · Service</th>
              <th scope="col" class="cell-num">Settlement</th><th scope="col" class="cell-num">PayLink</th>
              <th scope="col">Result</th><th scope="col">Match</th>
            </tr></thead>
            <tbody>${entries.map((e) => `
              <tr>
                <td>
                  <strong class="cell-mono">${escapeHtml(e.paymentReference)}</strong>
                  <small class="cell-sub">${escapeHtml(e.payment?.createdAt ? formatDateTime(e.payment.createdAt) : "Not in PayLink")}</small>
                </td>
                <td>${e.payment?.customerName
                    ? `<span>${escapeHtml(e.payment.customerName)}</span><small class="cell-sub">${escapeHtml(e.payment.customerPhone || "")}</small>`
                    : `<span class="muted">Unknown customer</span>`}</td>
                <td>${e.payment?.billerName
                    ? `<span>${escapeHtml(e.payment.billerName)}</span><small class="cell-sub">${escapeHtml(e.payment.serviceName || "")}</small>`
                    : `<span class="muted">Unknown biller</span>`}</td>
                <td class="cell-num">${escapeHtml(e.amountEGP)} EGP</td>
                <td class="cell-num">${e.payment
                    ? `${escapeHtml(e.payment.billAmountEGP)} + ${escapeHtml(e.payment.serviceFeeEGP)} = <strong>${escapeHtml(e.payment.totalAmountEGP)}</strong> EGP ${statusChip(e.payment.status)}`
                    : "—"}</td>
                <td>${escapeHtml(e.paymentResult || "—")}</td>
                <td><span class="status-chip ${e.matchStatus === "MATCHED" ? "ok" : e.matchStatus === "DIFFERENCE" ? "warn" : ""}">${escapeHtml(e.matchStatus)}</span></td>
              </tr>`).join("")}</tbody>
          </table>
        </div>
        <p class="muted entries-note">MATCHED compares the settlement amount with the PayLink <strong>bill</strong> amount; the service fee is charged on top (shown as bill + fee = total). A completed payment missing from the file is flagged MISSING_SETTLEMENT_ENTRY below.</p>`;
}

function renderDiscrepancy(d, canResolve) {
    const closed = d.status !== "OPEN";
    return `
        <article class="discrepancy ${closed ? "is-closed" : ""}">
          <header class="discrepancy-head">
            <strong>${escapeHtml(d.discrepancyType)}</strong>
            <span class="status-chip ${discrepancyStatusClass(d.status)}">${escapeHtml(d.status)}</span>
          </header>
          <p class="discrepancy-hint">${escapeHtml(typeHint(d.discrepancyType))}</p>
          <p class="discrepancy-reason">${escapeHtml(d.reason || "No reason recorded.")}</p>
          <dl class="discrepancy-facts">
            <div><dt>Payment</dt><dd class="cell-mono">${escapeHtml(d.paymentReference || shortId(d.paymentId) || "—")}</dd></div>
            <div><dt>Biller ref</dt><dd class="cell-mono">${escapeHtml(d.billerReference || "—")}</dd></div>
            <div><dt>Expected</dt><dd class="cell-num">${d.expectedAmountEGP != null ? `${escapeHtml(d.expectedAmountEGP)} EGP` : "—"}</dd></div>
            <div><dt>Actual</dt><dd class="cell-num">${d.actualAmountEGP != null ? `${escapeHtml(d.actualAmountEGP)} EGP` : "—"}</dd></div>
          </dl>
          ${closed
              ? `<p class="resolution-note">Closed as <strong>${escapeHtml(d.status)}</strong>${d.resolutionNote ? ` · ${escapeHtml(d.resolutionNote)}` : ""}${d.resolvedAt ? ` <span class="muted">· ${escapeHtml(formatRelative(d.resolvedAt))}</span>` : ""}</p>`
              : ""}
          ${canResolve
              ? `<form class="resolve-form" data-resolve-id="${escapeHtml(d.discrepancyId)}">
                   <select data-resolution aria-label="Resolution">
                     ${["RESOLVED", "IGNORED", "OPEN"].map((value) => `<option value="${value}" ${value === (closed ? "OPEN" : "RESOLVED") ? "selected" : ""}>${value === "OPEN" ? "Reopen" : value.charAt(0) + value.slice(1).toLowerCase()}</option>`).join("")}
                   </select>
                   <input data-note placeholder="Note kept in the audit log" aria-label="Resolution note">
                   <button type="submit" class="secondary">${closed ? "Reopen" : "Close"}</button>
                   <p class="form-error" role="alert"></p>
                 </form>`
              : ""}
        </article>`;
}

// Batches list: newest first, each row opens its report.
export function renderBatches(container, batches, { onOpen } = {}) {
    if (!batches.length) {
        container.innerHTML = `<div class="empty-state"><strong>No settlement batches yet.</strong><span class="muted">Submit a settlement below or wait for the biller file.</span></div>`;
        return;
    }
    container.innerHTML = `<div class="table-wrap"><table class="data-table">
        <thead><tr><th scope="col">Settlement date</th><th scope="col">Status</th><th scope="col" class="cell-num">Discrepancies</th><th scope="col">Received</th><th scope="col"><span class="visually-hidden">Open</span></th></tr></thead>
        <tbody>
          ${batches.map((b) => `
            <tr>
              <td><strong>${escapeHtml(b.settlementDate)}</strong><small class="cell-sub cell-mono">${escapeHtml(shortId(b.submissionId || b.batchId))}</small></td>
              <td>${statusChip(b.status)}</td>
              <td class="cell-num">${escapeHtml(b.discrepancyCount ?? "—")}</td>
              <td class="cell-date" title="${escapeHtml(formatDateTime(b.receivedAt))}"><span>${escapeHtml(formatDateTime(b.receivedAt))}</span><small class="muted">${escapeHtml(formatRelative(b.receivedAt))}</small></td>
              <td class="cell-action">${b.reportId ? `<button type="button" class="row-open link-button" data-report-id="${escapeHtml(b.reportId)}">Open report →</button>` : `<span class="muted">No report</span>`}</td>
            </tr>`).join("")}
        </tbody></table></div>`;

    if (typeof onOpen === "function") {
        container.querySelectorAll("[data-report-id]").forEach((button) => {
            button.addEventListener("click", () => onOpen(button.dataset.reportId));
        });
    }
}

function shortId(id) {
    const value = String(id || "");
    return value.length > 13 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;
}
