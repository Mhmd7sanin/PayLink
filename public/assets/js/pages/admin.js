import {
    $,
    escapeHtml,
    setError,
    statusChip,
    formatDateTime,
    formatRelative,
    groupByDay,
    loadPaymentTrace
} from "../ui.js";
import { apiRequest } from "../api.js";
import { initHeader } from "../header.js";
import { getAccount } from "../session.js";

// ---------------------------------------------------------------------------
// Console state and hash routing
//
// One small store drives every panel: state -> render functions, and the
// URL hash (#customers, #customers/<accountId>, #notifications, ...) is the
// single source of navigation. Sidebar links, the console rail and browser
// back/forward all work through the same route.
// ---------------------------------------------------------------------------

const ACCOUNT_SECTIONS = {
    customers: { role: "CUSTOMER", title: "Customers", subtitle: "All customer accounts, newest first." },
    agents: { role: "AGENT", title: "Agents", subtitle: "Agent accounts that pay bills for customers and earn commission." },
    support: { role: "SUPPORT_EMPLOYEE", title: "Support", subtitle: "Support employees who investigate payments." },
    admins: { role: "ADMIN", title: "Admins", subtitle: "Administrator accounts that manage billers, fees and limits." }
};
const OPERATION_SECTIONS = ["investigation", "notifications", "reconciliation", "system"];

const state = {
    section: "customers",
    accountId: null,
    accountsByRole: new Map(), // role -> [{ account fields, walletId }]
    loadingRoles: new Map(), // role -> Promise (dedupes concurrent loads)
    detail: null, // { accountId, account, transactions, payments } while open
    openedOperations: new Set()
};

function parseHash() {
    const raw = decodeURIComponent((location.hash || "").replace(/^#/, ""));
    const [sectionPart, ...rest] = raw.split("/");
    const section = ACCOUNT_SECTIONS[sectionPart] || OPERATION_SECTIONS.includes(sectionPart)
        ? sectionPart
        : "customers";
    return { section, accountId: rest.join("/") || null };
}

function initialsOf(fullName) {
    return String(fullName || "?")
        .split(/\s+/)
        .slice(0, 2)
        .map((part) => part.charAt(0).toUpperCase())
        .join("") || "?";
}

// ---------------------------------------------------------------------------
// Accounts: list per role -> table -> full account panel
// ---------------------------------------------------------------------------

async function loadRole(role, { force = false } = {}) {
    if (!force && state.accountsByRole.has(role)) {
        return state.accountsByRole.get(role);
    }
    if (!force && state.loadingRoles.has(role)) {
        return state.loadingRoles.get(role);
    }

    const promise = apiRequest(`/admin/customers?role=${encodeURIComponent(role)}`)
        .then((accounts) => {
            state.accountsByRole.set(role, accounts);
            renderCounts();
            return accounts;
        })
        .finally(() => state.loadingRoles.delete(role));

    state.loadingRoles.set(role, promise);
    return promise;
}

// Fills the rail counters from whatever role lists are already cached.
function renderCounts() {
    document.querySelectorAll("[data-count-for]").forEach((element) => {
        const cached = state.accountsByRole.get(element.dataset.countFor);
        element.textContent = cached ? String(cached.length) : "…";
    });
}

// One row per account; the whole row opens the account, the link is the
// keyboard-accessible equivalent.
function renderAccountTable(role) {
    const wrap = $("accountsTableWrap");
    const search = $("accountSearch").value.trim().toLowerCase();
    const all = state.accountsByRole.get(role) || [];
    const accounts = search
        ? all.filter((account) =>
              [account.fullName, account.phone, account.accountId, account.walletId]
                  .filter(Boolean)
                  .some((value) => String(value).toLowerCase().includes(search))
          )
        : all;

    if (!accounts.length) {
        wrap.innerHTML = `<div class="empty-state">
            <strong>${all.length ? "No accounts match your search." : "No accounts of this type yet."}</strong>
            <span class="muted">${all.length ? "Clear the search to see all " + all.length + " accounts." : "Accounts appear here as soon as they register."}</span>
        </div>`;
        return;
    }

    wrap.innerHTML = `
        <table class="data-table">
          <thead>
            <tr>
              <th scope="col">Account</th>
              <th scope="col">Role</th>
              <th scope="col">Status</th>
              <th scope="col">Level</th>
              <th scope="col">Wallet</th>
              <th scope="col">Joined</th>
              <th scope="col"><span class="visually-hidden">Open</span></th>
            </tr>
          </thead>
          <tbody>
            ${accounts
                .map(
                    (account) => `
              <tr class="row-link" data-account-id="${escapeHtml(account.accountId)}">
                <td>
                  <span class="person">
                    <span class="avatar avatar-sm" aria-hidden="true">${escapeHtml(initialsOf(account.fullName))}</span>
                    <span><strong>${escapeHtml(account.fullName)}</strong><small>${escapeHtml(account.phone)}</small></span>
                  </span>
                </td>
                <td>${statusChip(account.role)}</td>
                <td>${statusChip(account.accountStatus)}</td>
                <td>${escapeHtml(account.verificationLevel || "—")}</td>
                <td class="cell-mono">${account.walletId ? escapeHtml(shortId(account.walletId)) : "—"}</td>
                <td class="cell-date" title="${escapeHtml(formatDateTime(account.createdAt))}">
                  <span>${escapeHtml(formatDateTime(account.createdAt))}</span>
                  <small class="muted">${escapeHtml(formatRelative(account.createdAt))}</small>
                </td>
                <td class="cell-action"><a class="row-open" href="#${currentSectionKey()}/${escapeHtml(account.accountId)}" aria-label="Open ${escapeHtml(account.fullName)}">Open →</a></td>
              </tr>`
                )
                .join("")}
          </tbody>
        </table>
        <p class="table-note muted">${accounts.length} of ${all.length} account${all.length === 1 ? "" : "s"} shown · click a row to open the full panel</p>`;

    // Row click is a mouse convenience; the Open link is the keyboard path.
    wrap.querySelectorAll("tr[data-account-id]").forEach((row) => {
        row.addEventListener("click", (event) => {
            if (event.target.closest("a")) return; // the link handles itself
            location.hash = `${currentSectionKey()}/${row.dataset.accountId}`;
        });
    });
}

function shortId(id) {
    const value = String(id || "");
    return value.length > 13 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;
}

function currentSectionKey() {
    return state.section;
}

// Loads one account's whole panel: profile, wallet ledger and payments.
async function openAccount(accountId) {
    $("accountsListView").hidden = true;
    $("accountDetail").hidden = false;
    const body = $("accountDetailBody");
    const dossier = $("paymentDossier");
    dossier.innerHTML = "";
    body.innerHTML = `<p class="muted">Loading account…</p>`;

    const encoded = encodeURIComponent(accountId);
    const [profile, transactions, payments] = await Promise.all([
        apiRequest(`/admin/customers/${encoded}/profile`).catch((error) => ({ error })),
        apiRequest(`/admin/wallets/${encoded}/transactions?limit=50`).catch(() => []),
        apiRequest(`/admin/customers/${encoded}/payments`).catch(() => [])
    ]);

    if (profile?.error) {
        body.innerHTML = `<p class="form-error">${escapeHtml(profile.error.message)}</p>`;
        return;
    }

    state.detail = { accountId, account: profile, transactions, payments };
    const account = profile;
    const sectionKey = Object.keys(ACCOUNT_SECTIONS).find((key) => ACCOUNT_SECTIONS[key].role === account.role) || "customers";
    $("accountBack").setAttribute("href", `#${sectionKey}`);

    body.innerHTML = `
        <header class="detail-head">
          <span class="avatar avatar-lg" aria-hidden="true">${escapeHtml(initialsOf(account.fullName))}</span>
          <div class="detail-identity">
            <h3>${escapeHtml(account.fullName)}</h3>
            <p class="detail-chips">${statusChip(account.role)} ${statusChip(account.accountStatus)} ${account.verificationLevel ? `<span class="status-chip">${escapeHtml(account.verificationLevel)}</span>` : ""}</p>
          </div>
        </header>

        <dl class="detail-facts">
          <div><dt>Phone</dt><dd>${escapeHtml(account.phone)}</dd></div>
          <div><dt>Account ID</dt><dd class="cell-mono">${escapeHtml(account.accountId)}</dd></div>
          <div><dt>Wallet ID</dt><dd class="cell-mono">${account.walletId ? escapeHtml(account.walletId) : "No wallet for this role"}</dd></div>
          <div><dt>Verification</dt><dd>${escapeHtml(account.verificationLevel || "Not applicable")}</dd></div>
          <div><dt>Joined</dt><dd>${escapeHtml(formatDateTime(account.createdAt))} <span class="muted">· ${escapeHtml(formatRelative(account.createdAt))}</span></dd></div>
          <div><dt>Temporarily blocked until</dt><dd>${account.blockedUntil ? escapeHtml(formatDateTime(account.blockedUntil)) : "Not blocked"}</dd></div>
        </dl>

        <div class="detail-grid">
          <section class="detail-section" aria-labelledby="paymentsHeading">
            <div class="panel-head">
              <h4 id="paymentsHeading">Payments</h4>
              <span class="status-chip">${payments.length}</span>
            </div>
            ${renderPaymentsTable(payments)}
          </section>

          <section class="detail-section" aria-labelledby="ledgerHeading">
            <div class="panel-head">
              <h4 id="ledgerHeading">Wallet ledger</h4>
              <span class="status-chip">${transactions.length}</span>
            </div>
            ${renderLedgerTable(transactions)}
          </section>
        </div>`;

    body.querySelectorAll("[data-payment-ref]").forEach((button) => {
        button.addEventListener("click", () => showPaymentDossier(button.dataset.paymentRef, body));
    });
}

// Payments newest first, grouped by day so long histories stay readable.
function renderPaymentsTable(payments) {
    if (!payments.length) {
        return `<div class="empty-state"><strong>No payments yet.</strong><span class="muted">Payments made by this account appear here.</span></div>`;
    }
    const rows = groupByDay(payments, (payment) => payment.createdAt)
        .map(
            (group) => `
            <tr class="day-row"><th colspan="5" scope="colgroup">${escapeHtml(group.label)}</th></tr>
            ${group.items
                .map(
                    (payment) => `
                <tr>
                  <td>
                    <button type="button" class="link-button" data-payment-ref="${escapeHtml(payment.paymentReference)}">${escapeHtml(payment.paymentReference)}</button>
                    <small class="cell-sub">${escapeHtml(formatRelative(payment.createdAt))}</small>
                  </td>
                  <td>${statusChip(payment.status)}</td>
                  <td class="cell-num">${escapeHtml(payment.billAmountEGP)}</td>
                  <td class="cell-num">${escapeHtml(payment.serviceFeeEGP)}</td>
                  <td class="cell-num"><strong>${escapeHtml(payment.totalAmountEGP)}</strong></td>
                </tr>`
                )
                .join("")}`
        )
        .join("");

    return `
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th scope="col">Reference</th><th scope="col">Status</th><th scope="col" class="cell-num">Bill</th><th scope="col" class="cell-num">Fee</th><th scope="col" class="cell-num">Total</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>`;
}

// Ledger entries grouped by day; money keeps its sign and colour.
function renderLedgerTable(transactions) {
    if (!transactions.length) {
        return `<div class="empty-state"><strong>No ledger entries.</strong><span class="muted">Agents show their commission wallet; support and admin accounts have no wallet.</span></div>`;
    }
    const rows = groupByDay(transactions, (entry) => entry.createdAt)
        .map(
            (group) => `
            <tr class="day-row"><th colspan="3" scope="colgroup">${escapeHtml(group.label)}</th></tr>
            ${group.items
                .map((entry) => {
                    const amount = Number(entry.amountEGP);
                    return `
                <tr>
                  <td><strong>${escapeHtml(entry.entryType)}</strong><small class="cell-sub">${escapeHtml(entry.description || "")}</small></td>
                  <td class="cell-num ${amount < 0 ? "amount-neg" : "amount-pos"}">${escapeHtml(entry.amountEGP)} EGP</td>
                  <td class="cell-date" title="${escapeHtml(formatDateTime(entry.createdAt))}"><span>${escapeHtml(formatDateTime(entry.createdAt))}</span></td>
                </tr>`;
                })
                .join("")}`
        )
        .join("");

    return `
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th scope="col">Entry</th><th scope="col" class="cell-num">Amount</th><th scope="col">Date</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>`;
}

// ---------------------------------------------------------------------------
// One payment dossier: timeline + audit + notifications, inline in the panel
// ---------------------------------------------------------------------------

async function showPaymentDossier(reference, scrollHost) {
    const box = $("paymentDossier");
    box.innerHTML = `<div class="dossier"><div class="panel-head"><h4>Payment ${escapeHtml(reference)}</h4><button type="button" class="secondary" id="closeDossier">Close</button></div><div id="dossierTrace" class="dossier-body"><p class="muted">Loading payment…</p></div></div>`;
    $("closeDossier").addEventListener("click", () => { box.innerHTML = ""; });
    if (scrollHost) box.scrollIntoView({ behavior: "smooth", block: "start" });

    const trace = $("dossierTrace");
    try {
        const { payment } = await loadPaymentTrace(apiRequest, reference, trace);

        const auditHost = document.createElement("div");
        trace.appendChild(auditHost);
        const audit = await apiRequest(`/admin/payments/${encodeURIComponent(payment.paymentReference)}/audit`).catch((error) => ({ error }));
        auditHost.innerHTML = `<h5>Audit trail</h5>` + (Array.isArray(audit)
            ? audit.length
                ? audit.map((a) => `<div class="list-row"><span><strong>${escapeHtml(a.action)}</strong><small>${escapeHtml(formatDateTime(a.occurredAt))}${a.reason ? ` · ${escapeHtml(a.reason)}` : ""}${a.actorAccountId ? ` · actor ${escapeHtml(shortId(a.actorAccountId))}` : ""}</small></span>${statusChip(a.action)}</div>`).join("")
                : `<p class="muted">No audit rows.</p>`
            : `<p class="muted">Audit trail unavailable: ${escapeHtml(audit.error.message)}</p>`);

        const notifHost = document.createElement("div");
        trace.appendChild(notifHost);
        const notifications = await apiRequest(`/admin/notifications?paymentReference=${encodeURIComponent(payment.paymentReference)}`).catch((error) => ({ error }));
        notifHost.innerHTML = `<h5>Notifications</h5>` + (Array.isArray(notifications)
            ? notifications.length
                ? notifications.map((n) => `
                    <div class="list-row">
                      <div><strong>${escapeHtml(n.channel)} · ${escapeHtml(n.eventType)}</strong>
                      <small>${escapeHtml(n.message)} · ${escapeHtml(formatDateTime(n.createdAt))}</small>
                      <div class="attempts">${(n.attempts || []).map((a) => `#${escapeHtml(a.attemptNumber)} ${escapeHtml(a.result)} at ${escapeHtml(formatDateTime(a.attemptedAt))}${a.failureReason ? ` — ${escapeHtml(a.failureReason)}` : ""}`).join("<br>") || "No attempts yet"}</div></div>
                      ${statusChip(n.status)}
                    </div>`).join("")
                : `<p class="muted">No notifications for this payment yet.</p>`
            : `<p class="muted">Notifications unavailable: ${escapeHtml(notifications.error.message)}</p>`);
    } catch (error) {
        trace.innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
    }
}

// Investigation section: the same dossier, in the operations view.
async function traceFromInvestigation() {
    const reference = $("adminPaymentRef").value.trim();
    if (!reference) return;
    const box = $("adminPaymentResult");
    box.innerHTML = `<p class="muted">Loading ${escapeHtml(reference)}…</p>`;
    try {
        await loadPaymentTrace(apiRequest, reference, box);
    } catch (error) {
        box.innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
    }
}

// ---------------------------------------------------------------------------
// Operations views
// ---------------------------------------------------------------------------

async function loadSystemStatus() {
    const box = $("systemStatus");
    box.innerHTML = `<p class="muted">Checking dependencies…</p>`;
    try {
        const status = await apiRequest("/admin/system/status");
        box.innerHTML = `
            <div class="detail-facts">
              <div><dt>Overall</dt><dd>${statusChip(status.status)}</dd></div>
              <div><dt>Checked</dt><dd>${escapeHtml(formatDateTime(status.checkedAt))} <span class="muted">· ${escapeHtml(formatRelative(status.checkedAt))}</span></dd></div>
              <div><dt>Database</dt><dd>${statusChip(status.database.status)} ${status.database.latencyMs != null ? `<span class="muted">· ${escapeHtml(status.database.latencyMs)} ms</span>` : ""}</dd></div>
              <div><dt>RabbitMQ</dt><dd>${statusChip(status.rabbitmq.status)}</dd></div>
            </div>
            ${status.rabbitmq.queues.map((q) => `<div class="list-row"><span><strong>Queue ${escapeHtml(q.name)}</strong><small>${escapeHtml(q.consumers)} consumer${q.consumers === 1 ? "" : "s"}</small></span><span>${escapeHtml(q.messagesReady)} ready</span></div>`).join("")}`;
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
    $("notificationsList").innerHTML = `<p class="muted">Loading notifications…</p>`;
    try {
        const query = new URLSearchParams();
        if (paymentReference) query.set("paymentReference", paymentReference);
        if ($("notificationStatusFilter").value) query.set("status", $("notificationStatusFilter").value);
        const suffix = query.toString() ? `?${query}` : "";
        renderNotifications(await apiRequest(`/admin/notifications${suffix}`));
    } catch (error) {
        $("notificationsList").innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
    }
}

async function loadReport(reportId) {
    const box = $("reconReport");
    box.innerHTML = `<p class="muted">Loading report…</p>`;
    try {
        const report = await apiRequest(`/reconciliation/reports/${encodeURIComponent(reportId)}`);
        box.innerHTML = `<h4>Report ${escapeHtml(report.reportId)} · ${escapeHtml(report.reportDate)} ${statusChip(report.status)}</h4>` +
            (report.discrepancies.length
                ? `<div class="table-wrap"><table class="data-table"><thead><tr><th scope="col">Type</th><th scope="col">Expected</th><th scope="col">Actual</th><th scope="col">Reason</th><th scope="col">Payment</th></tr></thead><tbody>${report.discrepancies.map((d) => `<tr><td>${escapeHtml(d.discrepancyType)}</td><td class="cell-num">${escapeHtml(d.expectedAmountEGP ?? "—")}</td><td class="cell-num">${escapeHtml(d.actualAmountEGP ?? "—")}</td><td>${escapeHtml(d.reason || "—")}</td><td class="cell-mono">${escapeHtml(d.paymentId ? shortId(d.paymentId) : "—")}</td></tr>`).join("")}</tbody></table></div>`
                : `<p class="muted">No discrepancies — settlement matches PayLink records.</p>`);
    } catch (error) {
        box.innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
    }
}

async function loadBatches() {
    const box = $("batchesList");
    box.innerHTML = `<p class="muted">Loading batches…</p>`;
    try {
        const batches = await apiRequest("/admin/reconciliation/batches");
        box.innerHTML = batches.length
            ? batches.map((b) => `<div class="list-row"><span><strong>${escapeHtml(b.settlementDate)}</strong><small>batch ${escapeHtml(shortId(b.batchId))}${b.reportId ? ` · report ${escapeHtml(shortId(b.reportId))}` : ""}${b.discrepancyCount != null ? ` · ${escapeHtml(b.discrepancyCount)} discrepancies` : ""}</small></span>
                ${b.reportId ? `<button type="button" class="secondary" data-report="${escapeHtml(b.reportId)}">Open report</button>` : statusChip(b.status)}</div>`).join("")
            : `<p class="muted">No settlement batches yet.</p>`;
        box.querySelectorAll("[data-report]").forEach((btn) => btn.addEventListener("click", () => loadReport(btn.dataset.report)));
    } catch (error) {
        box.innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
    }
}

// Signed money cell: net fee income can be negative on a heavy-commission day.
function moneyCell(value) {
    const amount = Number(value);
    const cls = amount < 0 ? "amount-neg" : "amount-pos";
    return `<td class="cell-num ${cls}">${escapeHtml(value)} EGP</td>`;
}

// Totals come from the API; a server without them (older build) gets them
// summed here in exact hundredths instead of crashing the panel.
function deriveTotals(billers) {
    const sum = (pick) => billers.reduce((total, biller) => total + Math.round(Number(pick(biller)) * 100), 0);
    const egp = (hundredths) => (hundredths / 100).toFixed(2);
    const fees = sum((b) => b.totalFeesEGP);
    const commissions = sum((b) => b.totalCommissionsEGP);
    return {
        paymentCount: billers.reduce((total, biller) => total + biller.paymentCount, 0),
        totalFeesEGP: egp(fees),
        totalCommissionsEGP: egp(commissions),
        netFeeIncomeEGP: egp(fees - commissions),
        failureCount: billers.reduce((total, biller) => total + biller.failureCount, 0)
    };
}

async function loadDailySummary() {
    try {
        const date = $("summaryDate").value;
        const summary = await apiRequest(`/admin/reports/daily-summary${date ? `?date=${encodeURIComponent(date)}` : ""}`);
        const totals = summary.totals || deriveTotals(summary.billers || []);
        $("reconReport").innerHTML = `<h4>Daily summary · ${escapeHtml(summary.reportDate)}</h4>` +
            (summary.billers.length
                ? `<div class="table-wrap"><table class="data-table">
                     <thead><tr><th scope="col">Biller</th><th scope="col" class="cell-num">Payments</th><th scope="col" class="cell-num">Fees</th><th scope="col" class="cell-num">Commissions</th><th scope="col" class="cell-num">Net fee income</th><th scope="col" class="cell-num">Failures</th></tr></thead>
                     <tbody>
                       ${summary.billers.map((b) => `<tr><td>${escapeHtml(b.billerCode)}</td><td class="cell-num">${escapeHtml(b.paymentCount)}</td><td class="cell-num">${escapeHtml(b.totalFeesEGP)} EGP</td><td class="cell-num">${escapeHtml(b.totalCommissionsEGP)} EGP</td>${moneyCell(b.netFeeIncomeEGP)}<td class="cell-num">${escapeHtml(b.failureCount)}</td></tr>`).join("")}
                       <tr class="totals-row"><td><strong>All billers</strong></td><td class="cell-num"><strong>${escapeHtml(totals.paymentCount)}</strong></td><td class="cell-num"><strong>${escapeHtml(totals.totalFeesEGP)} EGP</strong></td><td class="cell-num"><strong>${escapeHtml(totals.totalCommissionsEGP)} EGP</strong></td><td class="cell-num ${Number(totals.netFeeIncomeEGP) < 0 ? "amount-neg" : "amount-pos"}"><strong>${escapeHtml(totals.netFeeIncomeEGP)} EGP</strong></td><td class="cell-num"><strong>${escapeHtml(totals.failureCount)}</strong></td></tr>
                     </tbody>
                   </table></div>`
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
        if (report.reportId) await loadReport(report.reportId);
        await loadBatches();
    } catch (error) {
        setError($("settlementError"), error.message);
    }
}

// ---------------------------------------------------------------------------
// Router: hash -> rail state + view + data
// ---------------------------------------------------------------------------

async function renderRoute() {
    const { section, accountId } = parseHash();
    state.section = section;
    state.accountId = accountId;

    document.querySelectorAll(".rail-item").forEach((item) => {
        const active = item.dataset.section === section;
        item.classList.toggle("active", active);
        if (active) item.setAttribute("aria-current", "page");
        else item.removeAttribute("aria-current");
    });

    const isAccounts = Boolean(ACCOUNT_SECTIONS[section]);
    document.querySelectorAll(".console-view").forEach((view) => {
        view.hidden = view.dataset.view !== (isAccounts ? "accounts" : section);
    });

    if (isAccounts) {
        const { role, title, subtitle } = ACCOUNT_SECTIONS[section];
        $("accountsTitle").textContent = title;
        $("accountsSubtitle").textContent = subtitle;
        $("accountSearch").value = "";

        if (accountId) {
            await openAccount(accountId);
        } else {
            $("accountsListView").hidden = false;
            $("accountDetail").hidden = true;
            $("paymentDossier").innerHTML = "";
            state.detail = null;
            $("accountsTableWrap").innerHTML = `<p class="muted">Loading accounts…</p>`;
            try {
                await loadRole(role);
                renderAccountTable(role);
            } catch (error) {
                $("accountsTableWrap").innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
            }
        }
        return;
    }

    // Operations: load once per visit unless the section has its own controls.
    if (section === "system") await loadSystemStatus();
    if (section === "notifications" && !state.openedOperations.has("notifications")) {
        state.openedOperations.add("notifications");
        await loadNotifications();
    }
    if (section === "reconciliation" && !state.openedOperations.has("reconciliation")) {
        state.openedOperations.add("reconciliation");
        await loadBatches();
    }
}

// Refresh button: reloads whatever the current route shows.
async function refreshCurrent() {
    const { section, accountId } = parseHash();
    if (ACCOUNT_SECTIONS[section]) {
        const { role } = ACCOUNT_SECTIONS[section];
        state.accountsByRole.delete(role);
        if (accountId) await openAccount(accountId);
        else {
            await loadRole(role, { force: true });
            renderAccountTable(role);
        }
        return;
    }
    if (section === "system") return loadSystemStatus();
    if (section === "notifications") return loadNotifications();
    if (section === "reconciliation") return loadBatches();
    return undefined;
}

// Wires the Admin Console (support/admin only).
function initAdmin() {
    const account = getAccount();
    if (!["ADMIN", "SUPPORT_EMPLOYEE"].includes(account?.role || "")) {
        $("adminError").textContent = "Admin Console requires a SUPPORT_EMPLOYEE or ADMIN account.";
        $("adminContent").hidden = true;
        return;
    }

    $("refreshAdmin").addEventListener("click", refreshCurrent);
    $("loadCustomers").addEventListener("click", refreshCurrent);
    $("accountSearch").addEventListener("input", () => {
        const { section } = parseHash();
        if (ACCOUNT_SECTIONS[section]) renderAccountTable(ACCOUNT_SECTIONS[section].role);
    });
    $("adminPaymentButton").addEventListener("click", traceFromInvestigation);
    $("adminPaymentRef").addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
            event.preventDefault();
            traceFromInvestigation();
        }
    });
    $("loadNotifications").addEventListener("click", () => loadNotifications());
    $("notificationStatusFilter").addEventListener("change", () => loadNotifications());
    $("loadBatches").addEventListener("click", loadBatches);
    // The summary is for a PayLink business day (Africa/Cairo): default to
    // today there, never a future day - en-CA formats as YYYY-MM-DD.
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
    $("summaryDate").value = today;
    $("summaryDate").max = today;
    $("loadDailySummary").addEventListener("click", loadDailySummary);
    $("settlementForm").addEventListener("submit", handleSettlement);

    window.addEventListener("hashchange", () => {
        renderRoute().catch((error) => setError($("adminError"), error.message));
    });

    // Warm the role counters in the background, then render the route.
    Promise.allSettled(Object.values(ACCOUNT_SECTIONS).map(({ role }) => loadRole(role)));
    renderRoute().catch((error) => setError($("adminError"), error.message));
}

if (initHeader("admin")) {
    initAdmin();
}
