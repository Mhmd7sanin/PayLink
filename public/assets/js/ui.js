export const $ = (id) => document.getElementById(id);

export function escapeHtml(value) {
    return String(value ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;");
}

// Dates across the app: a stable readable stamp ("Dec 17, 2026 · 9:24 PM"),
// a day label for grouped tables ("Today · Dec 17"), and a short relative
// age for recent activity. Raw values never leak into the UI.
const DATE_TIME = new Intl.DateTimeFormat(undefined, {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"
});
const TIME_ONLY = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const DAY_ONLY = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" });
const MONTH_DAY = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

function toDate(value) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
}

export function formatDateTime(value) {
    const date = toDate(value);
    return date ? DATE_TIME.format(date) : "—";
}

// One day label for a grouped list: Today / Yesterday, else the full date.
export function formatDayLabel(value, now = new Date()) {
    const date = toDate(value);
    if (!date) return "Unknown date";
    const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    if (sameDay(date, now)) return `Today · ${MONTH_DAY.format(date)}`;
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (sameDay(date, yesterday)) return `Yesterday · ${MONTH_DAY.format(date)}`;
    return DAY_ONLY.format(date);
}

// Short age for recent items ("2 min ago"), the time of day for yesterday,
// and the plain date beyond that.
export function formatRelative(value, now = new Date()) {
    const date = toDate(value);
    if (!date) return "—";
    const diffMs = now.getTime() - date.getTime();
    if (diffMs < 0) return formatDateTime(date);
    const minutes = Math.floor(diffMs / 60000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return `${minutes} min ago`;
    const label = formatDayLabel(date, now);
    if (label.startsWith("Today")) return `${Math.floor(minutes / 60)} h ago`;
    if (label.startsWith("Yesterday")) return `yesterday · ${TIME_ONLY.format(date)}`;
    return DAY_ONLY.format(date);
}

// Groups newest-first rows into day buckets for tables:
// [{ dayKey, label, items }] preserving the incoming order inside a day.
export function groupByDay(items, getDate, now = new Date()) {
    const groups = new Map();
    for (const item of items || []) {
        const date = toDate(getDate(item));
        const key = date ? `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}` : "unknown";
        if (!groups.has(key)) {
            groups.set(key, { dayKey: key, label: date ? formatDayLabel(date, now) : "Unknown date", items: [] });
        }
        groups.get(key).items.push(item);
    }
    return [...groups.values()];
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

// Native <dialog> helpers: modal where supported, the open attribute as
// the plain fallback.
export function openDialog(dialog) {
    if (!dialog) return;
    if (typeof dialog.showModal === "function") {
        if (!dialog.open) dialog.showModal();
    } else {
        dialog.setAttribute("open", "");
    }
}

export function closeDialog(dialog) {
    if (!dialog) return;
    if (typeof dialog.close === "function") {
        dialog.close();
    } else {
        dialog.removeAttribute("open");
    }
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
                    <strong>${escapeHtml(event.newStatus)} ${statusChip(event.newStatus)}${cls === "current" ? ' <span class="status-chip warn">In progress</span>' : ""}</strong>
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
