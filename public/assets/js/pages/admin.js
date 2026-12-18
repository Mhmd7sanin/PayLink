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
import { renderReconciliationReport, renderBatches } from "../reconciliation-view.js";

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
const OPERATION_SECTIONS = ["reconciliation", "system", "config", "billers", "services"];

const state = {
    section: "customers",
    accountId: null,
    accountsByRole: new Map(), // role -> [{ account fields, walletId }]
    loadingRoles: new Map(), // role -> Promise (dedupes concurrent loads)
    detail: null, // { accountId, account, transactions, payments } while open
    openedOperations: new Set(),
    activeReportId: null, // the report open in the reconciliation workspace
    billerOptionsLoaded: false,
    serviceOptionsLoaded: false,
    serviceLabels: new Map(), // serviceId -> "Biller · Service" for readable tables
    serviceMeta: new Map(), // serviceId -> { label, billerId, category }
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

// Long IDs are meant to be pasted somewhere else (a settlement file, the
// agent's pay page): one click copies them and says so.
function copyButton(value, what) {
    return `<button type="button" class="copy-btn" data-copy="${escapeHtml(value)}" aria-label="Copy ${escapeHtml(what)}">copy</button>`;
}

function wireCopyButtons(host) {
    host.querySelectorAll("[data-copy]").forEach((button) => {
        button.addEventListener("click", async () => {
            try {
                await navigator.clipboard.writeText(button.dataset.copy);
                button.textContent = "copied";
                setTimeout(() => { button.textContent = "copy"; }, 1500);
            } catch {
                button.textContent = "select it manually";
            }
        });
    });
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
    // Only what this account can own is fetched: payments exist for
    // customers, a ledger for roles with a wallet (customer, agent). A
    // support/admin account is just its profile and actions.
    const profile = await apiRequest(`/admin/customers/${encoded}/profile`).catch((error) => ({ error }));

    if (profile?.error) {
        body.innerHTML = `<p class="form-error">${escapeHtml(profile.error.message)}</p>`;
        return;
    }

    const hasPayments = profile.role === "CUSTOMER";
    const hasLedger = profile.role === "AGENT"; // customers see their wallet page; staff have none
    const [transactions, payments] = await Promise.all([
        hasLedger ? apiRequest(`/admin/wallets/${encoded}/transactions?limit=50`).catch(() => []) : [],
        hasPayments ? apiRequest(`/admin/customers/${encoded}/payments`).catch(() => []) : []
    ]);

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
          <div><dt>Account ID</dt><dd class="cell-mono">${escapeHtml(account.accountId)} ${copyButton(account.accountId, "account ID")}</dd></div>
          <div><dt>Wallet ID</dt><dd class="cell-mono">${account.walletId ? `${escapeHtml(account.walletId)} ${copyButton(account.walletId, "wallet ID")}` : "No wallet for this role"}</dd></div>
          <div><dt>Verification</dt><dd>${escapeHtml(account.verificationLevel || "Not applicable")}</dd></div>
          <div><dt>Joined</dt><dd>${escapeHtml(formatDateTime(account.createdAt))} <span class="muted">· ${escapeHtml(formatRelative(account.createdAt))}</span></dd></div>
          <div><dt>Temporarily blocked until</dt><dd>${account.blockedUntil ? escapeHtml(formatDateTime(account.blockedUntil)) : "Not blocked"}</dd></div>
        </dl>

        ${renderAccountActions(account)}

        ${hasPayments || hasLedger
            ? `<div class="detail-grid">
                 ${hasPayments
                     ? `<section class="detail-section" aria-labelledby="paymentsHeading">
                          <div class="panel-head"><h4 id="paymentsHeading">Payments</h4><span class="status-chip">${payments.length}</span></div>
                          ${renderPaymentsTable(payments)}
                        </section>`
                     : ""}
                 ${hasLedger
                     ? `<section class="detail-section" aria-labelledby="ledgerHeading">
                          <div class="panel-head"><h4 id="ledgerHeading">Wallet ledger</h4><span class="status-chip">${transactions.length}</span></div>
                          ${renderLedgerTable(transactions)}
                        </section>`
                     : ""}
               </div>`
            : ""}`;

    body.querySelectorAll("[data-payment-ref]").forEach((button) => {
        button.addEventListener("click", () => showPaymentDossier(button.dataset.paymentRef, body));
    });
    wireCopyButtons(body);

    const blockButton = $("toggleAccountBlock");
    if (blockButton) {
        blockButton.addEventListener("click", () => toggleAccountBlock(account));
    }
    const levelButton = $("saveVerificationLevel");
    if (levelButton) {
        levelButton.addEventListener("click", () => saveVerificationLevel(account));
    }
}

// Who may change whose status: support/admin handle customer and agent
// accounts; a support employee's own account can only be (de)activated by
// an admin; admin accounts are never changed from the console.
function canActOnAccount(account) {
    if (["CUSTOMER", "AGENT"].includes(account.role)) {
        return ["SUPPORT_EMPLOYEE", "ADMIN"].includes(getAccount()?.role);
    }
    if (account.role === "SUPPORT_EMPLOYEE") {
        return getAccount()?.role === "ADMIN";
    }
    return false;
}

// The one action section of the account panel, in the account's own words.
function renderAccountActions(account) {
    if (!canActOnAccount(account)) {
        return "";
    }
    const blocked = account.accountStatus === "BLOCKED";
    const isSupport = account.role === "SUPPORT_EMPLOYEE";
    const label = isSupport
        ? blocked ? "Activate support account" : "Deactivate support account"
        : blocked ? "Unblock account" : "Block account";

    // Customers can be switched between the two verification levels here.
    const levelControl = account.role === "CUSTOMER"
        ? `<div class="level-control">
             <label>Verification level
               <select id="accountVerificationLevel">
                 <option value="BASIC" ${account.verificationLevel === "BASIC" ? "selected" : ""}>BASIC (5,000 EGP/day)</option>
                 <option value="VERIFIED" ${account.verificationLevel === "VERIFIED" ? "selected" : ""}>VERIFIED (30,000 EGP/day)</option>
               </select>
             </label>
             <button type="button" id="saveVerificationLevel" class="secondary">Save level</button>
             <p class="form-error" id="accountLevelError" role="alert"></p>
           </div>`
        : "";

    return `
        <section class="detail-section account-actions" aria-labelledby="accountActionsHeading">
          <h4 id="accountActionsHeading">Account actions</h4>
          <p class="muted">${blocked
              ? "This account is blocked: it cannot log in or pay until it is unblocked."
              : isSupport
                  ? "Deactivating blocks this support account from logging in; the action is audited."
                  : "Blocking stops this account from logging in or paying; the action is audited."}</p>
          <label>Reason (kept in the audit log)
            <input id="accountActionReason" placeholder="${isSupport ? "e.g. Left the team" : "e.g. Fraud review"}">
          </label>
          <div class="row-actions">
            <button type="button" id="toggleAccountBlock" class="${blocked ? "primary" : "secondary"}">${label}</button>
          </div>
          ${levelControl}
          <p class="form-error" id="accountActionError" role="alert"></p>
          <p class="form-success" id="accountActionSuccess" role="status"></p>
        </section>`;
}

// Switches a customer between BASIC and VERIFIED (support/admin), then
// reloads the panel and the cached list row.
async function saveVerificationLevel(account) {
    const level = $("accountVerificationLevel").value;
    setError($("accountLevelError"), "");
    const button = $("saveVerificationLevel");
    button.disabled = true;
    try {
        await apiRequest(`/admin/customers/${encodeURIComponent(account.accountId)}/verification-level`, {
            method: "POST",
            body: { level }
        });
        state.accountsByRole.delete(account.role);
        await openAccount(account.accountId);
    } catch (error) {
        setError($("accountLevelError"), error.message);
        button.disabled = false;
    }
}

// Blocks or unblocks the account, then reloads the panel and the list.
async function toggleAccountBlock(account) {
    const blocked = account.accountStatus === "BLOCKED";
    const reason = $("accountActionReason").value.trim();
    const button = $("toggleAccountBlock");
    setError($("accountActionError"), "");
    $("accountActionSuccess").textContent = "";
    button.disabled = true;

    try {
        await apiRequest(`/accounts/${encodeURIComponent(account.accountId)}/${blocked ? "unblock" : "block"}`, {
            method: "POST",
            body: reason ? { reason } : {}
        });
        // The list row carries the old status: drop the cache and re-open.
        state.accountsByRole.delete(account.role);
        await openAccount(account.accountId);
        $("accountActionSuccess").textContent = blocked
            ? "Account unblocked — it can log in and pay again."
            : "Account blocked.";
    } catch (error) {
        setError($("accountActionError"), error.message);
        button.disabled = false;
    }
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
        return `<div class="empty-state"><strong>No ledger entries.</strong><span class="muted">This wallet has not moved money yet.</span></div>`;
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

async function loadReport(reportId) {
    const box = $("reconReport");
    state.activeReportId = reportId;
    box.innerHTML = `<p class="muted">Loading report…</p>`;
    try {
        const report = await apiRequest(`/reconciliation/reports/${encodeURIComponent(reportId)}`);
        renderReconciliationReport(box, report, { canResolve: true, onResolve: resolveDiscrepancy });
        box.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (error) {
        box.innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
    }
}

// Closes/reopens one discrepancy, then reloads the whole report so the
// counts, the card and the audit trail stay in sync.
async function resolveDiscrepancy(discrepancyId, { resolution, note }) {
    await apiRequest(`/reconciliation/discrepancies/${encodeURIComponent(discrepancyId)}`, {
        method: "PATCH",
        body: { resolution, note }
    });
    await loadReport(state.activeReportId);
}

async function loadBatches() {
    const box = $("batchesList");
    box.innerHTML = `<p class="muted">Loading batches…</p>`;
    try {
        renderBatches(box, await apiRequest("/admin/reconciliation/batches"), { onOpen: loadReport });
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

// ---------------------------------------------------------------------------
// Router: hash -> rail state + view + data
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Staff onboarding: create customer / agent (support) or support (admin)
// ---------------------------------------------------------------------------

// What the signed-in staff member may create - the same split the API enforces.
function creatableRoles(role) {
    if (role === "ADMIN") return ["CUSTOMER", "AGENT", "SUPPORT_EMPLOYEE"];
    if (role === "SUPPORT_EMPLOYEE") return ["CUSTOMER", "AGENT"];
    return [];
}

function syncCreateAccountForm() {
    const role = $("newAccountRole").value;
    $("newAccountLevelLabel").hidden = role !== "CUSTOMER";
    $("createAccountHint").textContent =
        role === "CUSTOMER" ? "Onboard a customer (wallet + verification level)." :
        role === "AGENT" ? "Onboard an agent (wallet; earns commission)." :
        "Onboard a support employee (no wallet).";
}

// The role is the section the form was opened from (Customers panel ->
// CUSTOMER): shown, never chosen, so nobody creates the wrong type. Staff
// who may not create that role lose the button entirely.
function syncCreateAccountForSection(section) {
    const roleSelect = $("newAccountRole");
    if (!roleSelect) return;
    const role = ACCOUNT_SECTIONS[section].role;
    roleSelect.value = role;
    roleSelect.disabled = true;
    $("toggleCreateAccount").hidden = !creatableRoles(getAccount()?.role).includes(role);
    $("createAccountForm").hidden = true;
    syncCreateAccountForm();
}

async function createAccount(event) {
    event.preventDefault();
    setError($("newAccountError"), "");
    $("newAccountSuccess").textContent = "";
    const role = $("newAccountRole").value;

    try {
        const account = await apiRequest("/admin/accounts", {
            method: "POST",
            body: {
                fullName: $("newAccountName").value.trim(),
                phone: $("newAccountPhone").value.trim(),
                password: $("newAccountPassword").value,
                role,
                ...(role === "CUSTOMER" ? { verificationLevel: $("newAccountLevel").value } : {})
            }
        });

        state.accountsByRole.delete(role);
        $("createAccountForm").reset();
        $("newAccountRole").value = role;
        syncCreateAccountForm();
        $("newAccountSuccess").textContent = `Created ${account.fullName} (${account.role}).`;
        // Show the new account in its list right away (a hash change
        // re-renders by itself; the same section is refreshed here).
        const section = Object.keys(ACCOUNT_SECTIONS).find((key) => ACCOUNT_SECTIONS[key].role === role);
        if (section && location.hash !== `#${section}`) {
            location.hash = section;
        } else if (section) {
            await loadRole(role, { force: true });
            renderAccountTable(role);
        }
    } catch (error) {
        setError($("newAccountError"), error.message);
    }
}

// ---------------------------------------------------------------------------
// Configuration: fee rules (ADMIN only)
// ---------------------------------------------------------------------------

// The biller dropdown that feeds the catalog view.
async function loadBillerOptions() {
    if (state.billerOptionsLoaded) return;
    try {
        const billers = await apiRequest("/billers");
        const options = billers
            .map((b) => `<option value="${escapeHtml(b.billerId)}">${escapeHtml(b.name)} (${escapeHtml(b.billerCode)})</option>`)
            .join("");
        for (const id of ["catalogBillerId"]) {
            const select = $(id);
            if (select) select.innerHTML = `<option value="">Choose biller…</option>${options}`;
        }
        state.billerOptionsLoaded = true;
    } catch {
        // Keep the loading option; the section's own error line reports it.
    }
}

// Every service (all billers) as labels and metadata for the tables and
// forms. No dropdown: the row you click decides the service.
async function loadServiceOptions() {
    if (state.serviceOptionsLoaded) return;
    try {
        const billers = await apiRequest("/billers");
        const groups = await Promise.all(
            billers.map(async (biller) => {
                const services = await apiRequest(`/billers/${encodeURIComponent(biller.billerId)}/services`).catch(() => []);
                return services.map((service) => ({ biller, service }));
            })
        );
        const entries = groups.flat();
        state.serviceLabels = new Map(entries.map(({ biller, service }) => [service.serviceId, `${biller.name} · ${service.name}`]));
        state.serviceMeta = new Map(
            entries.map(({ biller, service }) => [
                service.serviceId,
                { label: `${biller.name} · ${service.name}`, billerId: biller.billerId, category: service.category }
            ])
        );
        state.serviceOptionsLoaded = true;
    } catch (error) {
        setError($("feeRuleCreateError"), error.message);
    }
}

async function loadFeeRules() {
    const box = $("feeRulesList");
    box.innerHTML = `<p class="muted">Loading fee rules…</p>`;
    try {
        const rules = await apiRequest("/admin/fee-rules");
        const ruledServiceIds = new Set(rules.map((r) => r.serviceId));
        const servicesWithoutRule = [...state.serviceMeta.entries()].filter(([serviceId]) => !ruledServiceIds.has(serviceId));
        if (!rules.length && !servicesWithoutRule.length) {
            box.innerHTML = `<div class="empty-state"><strong>No services yet.</strong><span class="muted">Add a biller and a service first.</span></div>`;
            return;
        }
        box.innerHTML = `
            <div class="table-wrap"><table class="data-table">
              <thead><tr><th scope="col">Service</th><th scope="col">Type</th><th scope="col" class="cell-num">Fixed</th><th scope="col" class="cell-num">%</th><th scope="col" class="cell-num">Min fee</th><th scope="col">Active</th><th scope="col"><span class="visually-hidden">Edit</span></th></tr></thead>
              <tbody>${rules.map((r) => `
                <tr>
                  <td>
                    <span>${escapeHtml(state.serviceLabels.get(r.serviceId) || "Unknown service")}</span>
                    <small class="cell-sub cell-mono" title="${escapeHtml(r.serviceId)}">${escapeHtml(shortId(r.serviceId))}</small>
                  </td>
                  <td>${escapeHtml(r.calculationType)}</td>
                  <td class="cell-num">${escapeHtml(r.fixedAmountEGP ?? "—")}</td>
                  <td class="cell-num">${escapeHtml(r.percentage ?? "—")}</td>
                  <td class="cell-num">${escapeHtml(r.minimumFeeEGP ?? "—")}</td>
                  <td>${statusChip(r.isActive ? "ACTIVE" : "INACTIVE")}</td>
                  <td class="cell-action"><button type="button" class="link-button" data-edit-rule="${escapeHtml(r.ruleId)}">Edit</button></td>
                </tr>`).join("")}
                ${servicesWithoutRule.map(([serviceId, meta]) => `
                <tr class="row-missing">
                  <td>
                    <span>${escapeHtml(meta.label)}</span>
                    <small class="cell-sub cell-mono" title="${escapeHtml(serviceId)}">${escapeHtml(shortId(serviceId))}</small>
                  </td>
                  <td colspan="5"><span class="status-chip warn">No fee rule</span> <span class="muted">Customers cannot pay this service yet.</span></td>
                  <td class="cell-action"><button type="button" class="link-button" data-add-rule="${escapeHtml(serviceId)}">Add fee</button></td>
                </tr>`).join("")}</tbody>
            </table></div>`;

        const byId = new Map(rules.map((rule) => [rule.ruleId, rule]));
        box.querySelectorAll("[data-edit-rule]").forEach((button) => {
            const rule = byId.get(button.dataset.editRule);
            button.addEventListener("click", () => openFeeRuleEditor({ mode: "edit", serviceId: rule.serviceId, rule }));
        });
        box.querySelectorAll("[data-add-rule]").forEach((button) => {
            button.addEventListener("click", () => openFeeRuleEditor({ mode: "create", serviceId: button.dataset.addRule }));
        });
    } catch (error) {
        box.innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
    }
}

// The fee editor for both actions: the clicked row decides the service and
// the type (fixed for electricity/water, percentage for mobile). The type is
// shown read-only; only the amount (and a minimum for percentages) is edited.
function openFeeRuleEditor({ mode, serviceId, rule = null }) {
    const meta = state.serviceMeta.get(serviceId);
    const fixedOnly = ["ELECTRICITY", "WATER"].includes(meta?.category);
    const calculationType = rule
        ? (fixedOnly ? "FIXED" : rule.calculationType)
        : (meta?.category === "MOBILE_TOP_UP" ? "PERCENTAGE" : "FIXED");

    const form = $("feeRuleForm");
    form.hidden = false;
    form.dataset.mode = mode;
    form.dataset.serviceId = serviceId;
    form.dataset.ruleId = rule?.ruleId || "";
    form.dataset.calculationType = calculationType;

    $("feeRuleFormTitle").textContent = mode === "edit" ? "Edit fee" : "Add fee";
    $("feeRuleServiceName").textContent = meta?.label || serviceId;
    $("feeRuleTypeLabel").textContent = calculationType === "FIXED" ? "Fixed amount" : "Percentage";
    $("feeRuleFixedAmount").value = rule?.fixedAmountEGP ?? "";
    $("feeRulePercentageValue").value = rule?.percentage ?? "";
    $("feeRuleMinimumFee").value = rule?.minimumFeeEGP ?? "";
    $("feeRuleSubmit").textContent = mode === "edit" ? "Save fee" : "Create fee rule";
    setError($("feeRuleCreateError"), "");
    $("feeRuleCreateSuccess").textContent = "";
    syncFeeRuleEditor();
    form.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

// Only the fields of the read-only type are offered: a fixed service never
// shows a percentage input, a percentage service never shows a fixed amount.
function syncFeeRuleEditor() {
    const isPercentage = $("feeRuleForm").dataset.calculationType === "PERCENTAGE";
    $("feeRuleFixedLabel").hidden = isPercentage;
    $("feeRulePercentageLabel").hidden = !isPercentage;
    $("feeRuleMinimumLabel").hidden = !isPercentage;
}

async function submitFeeRule(event) {
    event.preventDefault();
    const form = $("feeRuleForm");
    const mode = form.dataset.mode;
    const type = form.dataset.calculationType;
    const fixed = $("feeRuleFixedAmount").value.trim();
    const percentage = $("feeRulePercentageValue").value.trim();
    const minimum = $("feeRuleMinimumFee").value.trim();

    setError($("feeRuleCreateError"), "");
    $("feeRuleCreateSuccess").textContent = "";
    if (type === "FIXED" && !fixed) {
        setError($("feeRuleCreateError"), "Enter the fixed amount (EGP).");
        return;
    }
    if (type === "PERCENTAGE" && !percentage) {
        setError($("feeRuleCreateError"), "Enter the percentage.");
        return;
    }

    const body = type === "FIXED"
        ? { fixedAmountEGP: fixed }
        : { percentage, ...(minimum ? { minimumFeeEGP: minimum } : {}) };

    try {
        if (mode === "edit") {
            await apiRequest(`/admin/fee-rules/${encodeURIComponent(form.dataset.ruleId)}`, { method: "PATCH", body });
        } else {
            await apiRequest("/admin/fee-rules", { method: "POST", body: { serviceId: form.dataset.serviceId, calculationType: type, ...body } });
        }
        $("feeRuleCreateSuccess").textContent = mode === "edit" ? "Fee saved." : "Fee rule created.";
        await loadFeeRules();
    } catch (error) {
        setError($("feeRuleCreateError"), error.message);
    }
}

// ---------------------------------------------------------------------------
// Catalog: billers -> services -> add / edit one service (ADMIN only)
// ---------------------------------------------------------------------------

// Every biller with its status; disabling is the one write here (never a
// delete), and a disabled biller's services leave the pay page.
async function loadBillersTable() {
    const box = $("billersTable");
    box.innerHTML = `<p class="muted">Loading billers…</p>`;
    try {
        const billers = await apiRequest("/billers");
        box.innerHTML = billers.length
            ? `<div class="table-wrap"><table class="data-table">
                 <thead><tr><th scope="col">Biller</th><th scope="col">Code</th><th scope="col">Status</th><th scope="col">Created</th><th scope="col"><span class="visually-hidden">Actions</span></th></tr></thead>
                 <tbody>${billers.map((b) => `
                   <tr>
                     <td><strong>${escapeHtml(b.name)}</strong></td>
                     <td class="cell-mono">${escapeHtml(b.billerCode)}</td>
                     <td>${statusChip(b.status)}</td>
                     <td class="cell-date">${escapeHtml(formatDateTime(b.createdAt))}</td>
                     <td class="cell-action">${b.status === "ACTIVE"
                         ? `<button type="button" class="link-button" data-biller-status="DISABLED" data-biller-id="${escapeHtml(b.billerId)}">Disable</button>`
                         : `<button type="button" class="link-button" data-biller-status="ACTIVE" data-biller-id="${escapeHtml(b.billerId)}">Enable</button>`}</td>
                   </tr>`).join("")}</tbody>
               </table></div>`
            : `<div class="empty-state"><strong>No billers yet.</strong></div>`;
        box.querySelectorAll("[data-biller-status]").forEach((button) => {
            button.addEventListener("click", () => setBillerStatus(button.dataset.billerId, button.dataset.billerStatus));
        });
    } catch (error) {
        box.innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
    }
}

// Disables or re-enables one biller (status change only, audited
// server-side) and refreshes every view that depends on the list.
async function setBillerStatus(billerId, status) {
    try {
        await apiRequest(`/billers/${encodeURIComponent(billerId)}`, {
            method: "PATCH",
            body: { status }
        });
        state.billerOptionsLoaded = false;
        state.serviceOptionsLoaded = false;
        state.serviceLabels.clear();
        state.serviceMeta.clear();
        await loadBillersTable();
    } catch (error) {
        $("billersTable").insertAdjacentHTML("afterbegin", `<p class="form-error">${escapeHtml(error.message)}</p>`);
    }
}

async function loadCatalogServices() {
    const box = $("catalogServices");
    const billerId = $("catalogBillerId").value;
    if (!billerId) {
        box.innerHTML = `<p class="muted">Pick a biller first.</p>`;
        return;
    }
    box.innerHTML = `<p class="muted">Loading services…</p>`;
    try {
        const services = await apiRequest(`/billers/${encodeURIComponent(billerId)}/services`);
        if (!services.length) {
            box.innerHTML = `<div class="empty-state"><strong>No services yet.</strong><span class="muted">Add the first one below.</span></div>`;
            return;
        }
        box.innerHTML = `
            <div class="table-wrap"><table class="data-table">
              <thead><tr><th scope="col">Service</th><th scope="col">Category</th><th scope="col">Status</th><th scope="col" class="cell-num">Fields</th><th scope="col"><span class="visually-hidden">Edit</span></th></tr></thead>
              <tbody>${services.map((s) => `
                <tr>
                  <td><strong>${escapeHtml(s.name)}</strong><small class="cell-sub">${escapeHtml(s.description || "")}</small></td>
                  <td>${escapeHtml(s.category)}</td>
                  <td>${statusChip(s.status)}</td>
                  <td class="cell-num">${(s.inputFields || []).length}</td>
                  <td class="cell-action"><button type="button" class="link-button" data-edit-service="${escapeHtml(s.serviceId)}">Edit</button></td>
                </tr>`).join("")}</tbody>
            </table></div>`;
        box.querySelectorAll("[data-edit-service]").forEach((button) => {
            button.addEventListener("click", () => openServiceEdit(button.dataset.editService));
        });
    } catch (error) {
        box.innerHTML = `<p class="form-error">${escapeHtml(error.message)}</p>`;
    }
}

// The service's category decides the fee shape (brief section 2.6):
// electricity and water are fixed, mobile top-up is a percentage.
function syncServiceFeeFields() {
    const isMobile = $("serviceCategory").value === "MOBILE_TOP_UP";
    $("serviceFeeFixedLabel").hidden = isMobile;
    $("serviceFeePercentageLabel").hidden = !isMobile;
    $("serviceFeeMinimumLabel").hidden = !isMobile;
}

// Loads one service into the form (input fields are create-only in this API).
async function openServiceEdit(serviceId) {
    try {
        const service = await apiRequest(`/services/${encodeURIComponent(serviceId)}`);
        $("serviceId").value = service.serviceId;
        $("serviceName").value = service.name;
        $("serviceCategory").value = service.category;
        $("serviceDescription").value = service.description || "";
        $("serviceFeeBlock").hidden = true;
        $("serviceFeeHint").hidden = true;
        $("serviceFormTitle").textContent = `Edit ${service.name}`;
        setError($("serviceError"), "");
        $("serviceSuccess").textContent = "";
        $("serviceForm").scrollIntoView({ behavior: "smooth", block: "nearest" });
    } catch (error) {
        setError($("serviceError"), error.message);
    }
}

function resetServiceForm() {
    $("serviceId").value = "";
    $("serviceName").value = "";
    $("serviceDescription").value = "";
    $("serviceFeeBlock").hidden = false;
    $("serviceFeeHint").hidden = false;
    $("serviceFeeFixed").value = "";
    $("serviceFeePercentage").value = "";
    $("serviceFeeMinimum").value = "";
    syncServiceFeeFields();
    $("serviceFormTitle").textContent = "Add a service";
}

async function saveService(event) {
    event.preventDefault();
    setError($("serviceError"), "");
    $("serviceSuccess").textContent = "";
    const serviceId = $("serviceId").value;
    const body = {
        name: $("serviceName").value.trim(),
        category: $("serviceCategory").value,
        description: $("serviceDescription").value.trim()
    };

    try {
        if (serviceId) {
            await apiRequest(`/services/${encodeURIComponent(serviceId)}`, { method: "PATCH", body });
            $("serviceSuccess").textContent = "Service updated.";
        } else {
            const billerId = $("catalogBillerId").value;
            if (!billerId) throw new Error("Pick a biller first.");

            // The fee is checked before anything is written: no half-created
            // service that customers cannot pay.
            const isMobile = $("serviceCategory").value === "MOBILE_TOP_UP";
            const fixed = $("serviceFeeFixed").value.trim();
            const percentage = $("serviceFeePercentage").value.trim();
            const minimum = $("serviceFeeMinimum").value.trim();
            if (!isMobile && !fixed) throw new Error("Enter the fixed fee (EGP) for this service.");
            if (isMobile && !percentage) throw new Error("Enter the percentage fee for this service.");

            // One standard input field per category (what the biller needs):
            // a meter number for bills, a phone number for top-ups.
            const inputFields = [isMobile
                ? { fieldKey: "phone_number", fieldName: "Phone number", dataType: "TEXT", isRequired: true, displayOrder: 1 }
                : { fieldKey: "meter_number", fieldName: "Meter number", dataType: "TEXT", isRequired: true, displayOrder: 1 }];
            const service = await apiRequest("/services", { method: "POST", body: { billerId, ...body, inputFields } });

            // Fee rules are configuration: create the new service's rule here.
            try {
                await apiRequest("/admin/fee-rules", {
                    method: "POST",
                    body: isMobile
                        ? { serviceId: service.serviceId, calculationType: "PERCENTAGE", percentage, ...(minimum ? { minimumFeeEGP: minimum } : {}) }
                        : { serviceId: service.serviceId, calculationType: "FIXED", fixedAmountEGP: fixed }
                });
                $("serviceSuccess").textContent = "Service created with its fee rule.";
            } catch (feeError) {
                $("serviceSuccess").textContent = "Service created.";
                setError($("serviceError"), `Its fee rule failed: ${feeError.message} Add it in Fees.`);
            }
        }
        resetServiceForm();
        state.serviceOptionsLoaded = false;
        state.serviceLabels.clear();
        state.serviceMeta.clear();
        await loadCatalogServices();
    } catch (error) {
        setError($("serviceError"), error.message);
    }
}

// Adds a biller row (the adapter is the integrations layer's job).
async function createBiller(event) {
    event.preventDefault();
    setError($("billerError"), "");
    $("billerSuccess").textContent = "";
    try {
        const biller = await apiRequest("/billers", {
            method: "POST",
            body: { billerCode: $("billerCode").value.trim().toUpperCase(), name: $("billerName").value.trim() }
        });
        $("billerForm").reset();
        $("billerSuccess").textContent = `Created ${biller.name} (${biller.billerCode}).`;
        state.billerOptionsLoaded = false;
        state.serviceOptionsLoaded = false;
        state.serviceLabels.clear();
        state.serviceMeta.clear();
        await loadBillerOptions();
        if ($("billersTable")) await loadBillersTable();
        $("catalogBillerId").value = biller.billerId;
        await loadCatalogServices();
    } catch (error) {
        setError($("billerError"), error.message);
    }
}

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
        syncCreateAccountForSection(section);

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

    // Configuration and Catalog are ADMIN-only: a support user typing the
    // hash is sent back to the account browser instead of a 403 wall.
    if (["config", "billers", "services"].includes(section) && getAccount()?.role !== "ADMIN") {
        location.hash = "customers";
        return;
    }

    // Operations: load once per visit unless the section has its own controls.
    if (section === "system") await loadSystemStatus();
    if (section === "reconciliation") {
        await loadBillerOptions();
        if (!state.openedOperations.has("reconciliation")) {
            state.openedOperations.add("reconciliation");
            await loadBatches();
        }
    }
    if (section === "config") {
        await loadBillerOptions();
        // Services first: the fee-rule rows are labelled with their names.
        await loadServiceOptions();
        await loadFeeRules();
    }
    if (section === "billers") {
        await loadBillersTable();
    }
    if (section === "services") {
        await loadBillerOptions();
        await loadCatalogServices();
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
    if (section === "reconciliation") return loadBatches();
    if (section === "config") return loadFeeRules();
    if (section === "billers") return loadBillersTable();
    if (section === "services") return loadCatalogServices();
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
    $("tracePaymentButton").addEventListener("click", () => {
        const reference = $("paymentRefSearch").value.trim();
        if (reference) showPaymentDossier(reference, true);
    });
    $("paymentRefSearch").addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
            event.preventDefault();
            $("tracePaymentButton").click();
        }
    });
    $("accountSearch").addEventListener("input", () => {
        const { section } = parseHash();
        if (ACCOUNT_SECTIONS[section]) renderAccountTable(ACCOUNT_SECTIONS[section].role);
    });
    // ADMIN-only controls (daily summary, configuration, catalog) leave the
    // page entirely for support employees - not just hidden.
    if (account.role !== "ADMIN") {
        document.querySelectorAll("[data-admin-only]").forEach((element) => element.remove());
    }

    $("loadBatches").addEventListener("click", loadBatches);
    // The summary is for a PayLink business day (Africa/Cairo): default to
    // today there, never a future day - en-CA formats as YYYY-MM-DD.
    const summaryDate = $("summaryDate");
    if (summaryDate) {
        const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
        summaryDate.value = today;
        summaryDate.max = today;
        $("loadDailySummary").addEventListener("click", loadDailySummary);
    }

    // Staff onboarding: only the roles this viewer may actually create.
    const roleSelect = $("newAccountRole");
    roleSelect.innerHTML = creatableRoles(account.role)
        .map((role) => `<option value="${role}">${role === "SUPPORT_EMPLOYEE" ? "Support employee" : role.charAt(0) + role.slice(1).toLowerCase()}</option>`)
        .join("");
    $("toggleCreateAccount").addEventListener("click", () => {
        const form = $("createAccountForm");
        form.hidden = !form.hidden;
        if (!form.hidden) $("newAccountName").focus();
    });
    $("cancelCreateAccount").addEventListener("click", () => { $("createAccountForm").hidden = true; });
    $("createAccountForm").addEventListener("submit", createAccount);
    $("billerForm").addEventListener("submit", createBiller);

    $("loadFeeRules").addEventListener("click", loadFeeRules);
    $("feeRuleForm").addEventListener("submit", submitFeeRule);
    $("cancelFeeRuleForm").addEventListener("click", () => { $("feeRuleForm").hidden = true; });
    $("loadCatalog").addEventListener("click", loadCatalogServices);
    $("catalogBillerId").addEventListener("change", loadCatalogServices);
    $("serviceForm").addEventListener("submit", saveService);
    $("resetServiceForm").addEventListener("click", resetServiceForm);
    $("serviceCategory").addEventListener("change", syncServiceFeeFields);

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
