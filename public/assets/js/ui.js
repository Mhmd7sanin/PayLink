export const $ = (id) => document.getElementById(id);

export function escapeHtml(value) {
    return String(value ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;");
}

export function formatDateTime(value) {
    return value ? new Date(value).toLocaleString() : "—";
}

export function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "";
    if (ms < 1000) return `${ms} ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`;
    return `${(ms / 60000).toFixed(1)} min`;
}

export function statusChip(status) {
    const normalized = String(status || "").toUpperCase();
    let cls = "";
    if (["COMPLETED", "SENT", "ACTIVE", "SUCCESS", "UP", "MATCHED", "OK"].includes(normalized)) cls = "ok";
    if (["FAILED", "REJECTED", "REFUNDED", "DOWN", "UNDELIVERED"].includes(normalized)) cls = "bad";
    if (["UNKNOWN", "PENDING", "FUNDS_HELD", "SENT_TO_BILLER", "INITIATED", "DEGRADED"].includes(normalized)) cls = "warn";
    return `<span class="status-chip ${cls}">${escapeHtml(status)}</span>`;
}

export function setError(element, message) {
    if (element) element.textContent = message || "";
}

/**
 * Renders a GitHub-Actions-style vertical timeline from payment_event rows.
 * Durations are computed here from timestamps — the backend stays the
 * source of truth for statuses/times; the UI only presents them.
 */
export function renderTimeline(container, payment, events) {
    if (!events || events.length === 0) {
        container.innerHTML = `<p class="muted">No status events recorded yet for ${escapeHtml(payment.paymentReference)}.</p>`;
        return;
    }

    const sorted = [...events].sort((a, b) => new Date(a.occurredAt) - new Date(b.occurredAt));
    const finalStatus = String(payment.status || "").toUpperCase();
    const failedFinal = ["FAILED", "REFUNDED", "REJECTED"].includes(finalStatus);

    container.innerHTML = `<div class="timeline">${sorted
        .map((event, index) => {
            const isLast = index === sorted.length - 1;
            const cls = isLast && failedFinal ? "failed" : isLast && finalStatus !== "COMPLETED" ? "current" : "done";
            const duration =
                index > 0 ? formatDuration(new Date(event.occurredAt) - new Date(sorted[index - 1].occurredAt)) : "";
            return `<div class="timeline-step ${cls}">
                <div class="timeline-dot">${cls === "done" ? "✓" : cls === "failed" ? "!" : index + 1}</div>
                <div class="timeline-body">
                    <strong>${escapeHtml(event.newStatus)} ${statusChip(event.newStatus)}</strong>
                    <small>${escapeHtml(formatDateTime(event.occurredAt))}${event.previousStatus ? ` · from ${escapeHtml(event.previousStatus)}` : ""}${event.details ? ` · ${escapeHtml(event.details)}` : ""}</small>
                </div>
                <div class="timeline-duration">${duration ? `+${duration}` : ""}</div>
            </div>`;
        })
        .join("")}</div>`;
}

/** Fetches payment + history and renders the summary and timeline. */
export async function loadPaymentTrace(apiRequest, reference, container) {
    const history = await apiRequest(`/payments/${encodeURIComponent(reference)}/history`);
    const payment = history.payment || history;
    const events = history.events || [];

    container.innerHTML = `
        <p><strong>${escapeHtml(payment.paymentReference)}</strong> ${statusChip(payment.status)}
        · Bill ${escapeHtml(payment.billAmountEGP)} EGP · Fee ${escapeHtml(payment.serviceFeeEGP)} EGP · Total ${escapeHtml(payment.totalAmountEGP)} EGP
        ${payment.failureReason ? `<br><span class="form-error">${escapeHtml(payment.failureReason)}</span>` : ""}</p>
        <div class="timeline-host"></div>`;

    renderTimeline(container.querySelector(".timeline-host"), payment, events);
    return { payment, events };
}
