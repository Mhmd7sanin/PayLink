import { apiRequest } from "../api.js";
import { $, escapeHtml, setError, statusChip, formatDateTime, loadPaymentTrace } from "../ui.js";
import { initHeader } from "../header.js";
import { getAccount } from "../session.js";

async function loadSystemStatus() {
    const box = $("systemStatus");
    try {
        const status = await apiRequest("/admin/system/status");
        box.innerHTML = `
            <p>Overall ${statusChip(status.status)} <small class="muted">checked ${escapeHtml(formatDateTime(status.checkedAt))}</small></p>
            <table class="kv-table"><tbody>
            <tr><th>Database</th><td>${statusChip(status.database.status)} ${status.database.latencyMs != null ? `· ${escapeHtml(status.database.latencyMs)} ms` : ""}</td></tr>
            <tr><th>RabbitMQ</th><td>${statusChip(status.rabbitmq.status)}</td></tr>
            ${status.rabbitmq.queues.map((q) => `<tr><th>Queue ${escapeHtml(q.name)}</th><td>${escapeHtml(q.messagesReady)} ready · ${escapeHtml(q.consumers)} consumers</td></tr>`).join("")}
            </tbody></table>`;
    } catch (error) {
        box.innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p><p class="muted">The system-status service may not be implemented yet, or your role cannot view it.</p>`;
    }
}

async function handleAdminWallet(event) {
    event.preventDefault();
    const box = $("adminWalletResult");
    try {
        const entries = await apiRequest(`/admin/wallets/${encodeURIComponent($("adminAccountId").value.trim())}/transactions?limit=50`);
        box.innerHTML = entries.length
            ? entries.map((e) => `<div class="list-row"><span>${escapeHtml(e.entryType)}<small>${escapeHtml(formatDateTime(e.createdAt))}</small></span><b>${escapeHtml(e.amountEGP)} EGP</b></div>`).join("")
            : `<p class="muted">No ledger entries for this account.</p>`;
    } catch (error) {
        box.innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
    }
}

function renderNotifications(notifications) {
    const box = $("notificationsList");
    if (!notifications || notifications.length === 0) {
        box.innerHTML = `<p class="muted">No notifications match.</p>`;
        return;
    }
    box.innerHTML = notifications
        .map((n) => `
            <div class="list-row">
              <div><strong>${escapeHtml(n.channel)} · ${escapeHtml(n.eventType)}</strong>
              <small>${escapeHtml(n.message)} · ${escapeHtml(formatDateTime(n.createdAt))}</small>
              <div class="attempts">${(n.attempts || []).map((a) => `#${escapeHtml(a.attemptNumber)} ${escapeHtml(a.result)} at ${escapeHtml(formatDateTime(a.attemptedAt))}${a.failureReason ? ` — ${escapeHtml(a.failureReason)}` : ""}`).join("<br>") || "No attempts yet"}</div></div>
              ${statusChip(n.status)}
            </div>`)
        .join("");
}

async function loadNotifications(paymentReference = "") {
    try {
        const query = new URLSearchParams();
        if (paymentReference) query.set("paymentReference", paymentReference);
        if ($("notificationStatusFilter").value) query.set("status", $("notificationStatusFilter").value);
        const suffix = query.toString() ? `?${query}` : "";
        renderNotifications(await apiRequest(`/admin/notifications${suffix}`));
    } catch (error) {
        $("notificationsList").innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p><p class="muted">Notification history may not be implemented yet.</p>`;
    }
}

async function handleAdminPayment(event) {
    event.preventDefault();
    const box = $("adminPaymentResult");
    const reference = $("adminPaymentRef").value.trim();
    try {
        const { payment } = await loadPaymentTrace(apiRequest, reference, box);
        const auditHost = document.createElement("div");
        box.appendChild(auditHost);
        try {
            const audit = await apiRequest(`/admin/payments/${encodeURIComponent(payment.paymentReference)}/audit`);
            auditHost.innerHTML = `<h4>Audit trail</h4>` + (audit.length
                ? audit.map((a) => `<div class="list-row"><span><strong>${escapeHtml(a.action)}</strong><small>${escapeHtml(formatDateTime(a.occurredAt))}${a.reason ? ` · ${escapeHtml(a.reason)}` : ""}</small></span>${statusChip(a.action)}</div>`).join("")
                : `<p class="muted">No audit rows.</p>`);
        } catch (auditError) {
            auditHost.innerHTML = `<p class="muted">Audit trail unavailable: ${escapeHtml(auditError.message)}</p>`;
        }
        await loadNotifications(reference);
    } catch (error) {
        box.innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
    }
}

async function loadReport(reportId) {
    const box = $("reconReport");
    try {
        const report = await apiRequest(`/reconciliation/reports/${encodeURIComponent(reportId)}`);
        box.innerHTML = `<h4>Report ${escapeHtml(report.reportId)} · ${escapeHtml(report.reportDate)} ${statusChip(report.status)}</h4>` +
            (report.discrepancies.length
                ? `<table class="kv-table"><thead><tr><th>Type</th><th>Expected</th><th>Actual</th><th>Reason</th><th>Payment</th></tr></thead><tbody>${report.discrepancies.map((d) => `<tr><td>${escapeHtml(d.discrepancyType)}</td><td>${escapeHtml(d.expectedAmountEGP ?? "—")}</td><td>${escapeHtml(d.actualAmountEGP ?? "—")}</td><td>${escapeHtml(d.reason || "—")}</td><td>${escapeHtml(d.paymentId || "—")}</td></tr>`).join("")}</tbody></table>`
                : `<p class="muted">No discrepancies — settlement matches PayLink records.</p>`);
    } catch (error) {
        box.innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
    }
}

async function loadBatches() {
    const box = $("batchesList");
    try {
        const batches = await apiRequest("/admin/reconciliation/batches");
        box.innerHTML = batches.length
            ? batches.map((b) => `<div class="list-row"><span><strong>${escapeHtml(b.settlementDate)}</strong><small>batch ${escapeHtml(b.batchId)}${b.reportId ? ` · report ${escapeHtml(b.reportId)}` : ""}${b.discrepancyCount != null ? ` · ${escapeHtml(b.discrepancyCount)} discrepancies` : ""}</small></span>
                ${b.reportId ? `<button type="button" class="secondary" data-report="${escapeHtml(b.reportId)}">Open report</button>` : statusChip(b.status)}</div>`).join("")
            : `<p class="muted">No settlement batches yet.</p>`;
        box.querySelectorAll("[data-report]").forEach((btn) => btn.addEventListener("click", () => loadReport(btn.dataset.report)));
    } catch (error) {
        box.innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
    }
}

async function loadDailySummary() {
    try {
        const summary = await apiRequest("/admin/reports/daily-summary");
        $("reconReport").innerHTML = `<h4>Daily summary · ${escapeHtml(summary.reportDate)}</h4>` +
            (summary.billers.length
                ? `<table class="kv-table"><thead><tr><th>Biller</th><th>Payments</th><th>Fees</th><th>Commissions</th><th>Failures</th></tr></thead><tbody>${summary.billers.map((b) => `<tr><td>${escapeHtml(b.billerCode)}</td><td>${escapeHtml(b.paymentCount)}</td><td>${escapeHtml(b.totalFeesEGP)} EGP</td><td>${escapeHtml(b.totalCommissionsEGP)} EGP</td><td>${escapeHtml(b.failureCount)}</td></tr>`).join("")}</tbody></table>`
                : `<p class="muted">No payments recorded for this date yet.</p>`);
    } catch (error) {
        $("reconReport").innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
    }
}

async function handleSettlement(event) {
    event.preventDefault();
    setError($("settlementError"), "");
    try {
        const entries = JSON.parse($("settlementEntries").value);
        const report = await apiRequest("/reconciliation/settlements", {
            method: "POST",
            body: {
                billerId: $("settlementBillerId").value.trim(),
                settlementDate: $("settlementDate").value || new Date().toISOString().slice(0, 10),
                entries
            }
        });
        $("reconReport").innerHTML = `<p class="form-success">Settlement processed.</p>`;
        if (report.reportId) await loadReport(report.reportId);
        await loadBatches();
    } catch (error) {
        setError($("settlementError"), error.message);
    }
}

function initAdmin() {
    const account = getAccount();
    if (!["ADMIN", "SUPPORT_EMPLOYEE"].includes(account?.role || "")) {
        $("adminError").textContent = "Admin Console requires a SUPPORT_EMPLOYEE or ADMIN account.";
        document.querySelectorAll("#adminContent > *").forEach((el) => { el.hidden = true; });
        return;
    }

    $("refreshAdmin").addEventListener("click", loadSystemStatus);
    $("adminWalletForm").addEventListener("submit", handleAdminWallet);
    $("adminPaymentForm").addEventListener("submit", handleAdminPayment);
    $("loadNotifications").addEventListener("click", () => loadNotifications());
    $("notificationStatusFilter").addEventListener("change", () => loadNotifications());
    $("loadBatches").addEventListener("click", loadBatches);
    $("loadDailySummary").addEventListener("click", loadDailySummary);
    $("settlementForm").addEventListener("submit", handleSettlement);
    loadSystemStatus();
}

if (initHeader("admin")) {
    initAdmin();
}
