import { getAccount, isSignedIn, isSupportOrAdmin, clearSession } from "./session.js";
import { escapeHtml } from "./ui.js";
import { initThemeToggle } from "./theme.js";

const PUBLIC_PAGES = ["home", "login", "register"];

// Page access by role — the single place that decides who sees what.
// Customers/Agents own wallets; Support/Admin do not (Phase 1 model:
// only Customer and Agent have a wallet; Support uses investigations,
// Admin uses configuration/reporting).
const PAGE_ROLES = {
    wallet: ["CUSTOMER", "AGENT"],
    pay: ["CUSTOMER", "AGENT"],
    history: ["CUSTOMER", "AGENT", "SUPPORT_EMPLOYEE", "ADMIN"],
    admin: ["SUPPORT_EMPLOYEE", "ADMIN"]
};

function homeForRole(role) {
    return role === "SUPPORT_EMPLOYEE" || role === "ADMIN" ? "/admin.html" : "/wallet.html";
}

const MOON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
const SUN =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
const BELL =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 8a6 6 0 1 0-12 0c0 7-3 8-3 8h18s-3-1-3-8"/><path d="M13.7 20a2 2 0 0 1-3.4 0"/></svg>';
const GEAR =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h.01a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55h.01a1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.01a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1z"/></svg>';

function initialsOf(fullName) {
    return String(fullName || "P")
        .split(/\s+/)
        .slice(0, 2)
        .map((part) => part.charAt(0).toUpperCase())
        .join("") || "P";
}

function navItemsForRole(role) {
    const item = (page, href, label, children) => ({ page, href, label, children });

    // The Admin Console expands into one shortcut per account type; the
    // console itself routes on these hashes.
    const consoleSections = [
        { href: "/admin.html#customers", label: "Customers" },
        { href: "/admin.html#agents", label: "Agents" },
        { href: "/admin.html#support", label: "Support" },
        { href: "/admin.html#admins", label: "Admins" }
    ];

    switch (role) {
        // Registered users never see the guest landing page (see pages/home.js),
        // so their nav starts at their working pages — no Home link.
        case "CUSTOMER":
            return [
                item("wallet", "/wallet.html", "My Wallet"),
                item("pay", "/pay.html", "Pay a Bill"),
                item("history", "/history.html", "Payment History")
            ];
        case "AGENT":
            return [
                item("wallet", "/wallet.html", "Agent Wallet"),
                item("pay", "/pay.html", "Pay for Customer"),
                item("history", "/history.html", "Payment History")
            ];
        case "SUPPORT_EMPLOYEE":
            return [
                item("history", "/history.html", "Payment Investigations"),
                item("admin", "/admin.html", "Admin Console", consoleSections)
            ];
        case "ADMIN":
            return [item("admin", "/admin.html", "Admin Console", consoleSections)];
        default:
            return [];
    }
}

/**
 * Single source of truth for the full-width dark app shell.
 * Signed-out visitors get brand + theme + auth actions only —
 * no secondary nav. Signed-in navigation is role-specific.
 */
export function renderHeader(activePage) {
    const host = document.getElementById("siteHeader");
    if (!host) return;

    const signedIn = isSignedIn();
    const account = getAccount();
    const showAdmin = signedIn && isSupportOrAdmin();
    const navItems = signedIn && account ? navItemsForRole(account.role) : [];

    const signedOutActions = `
          <div class="nav-auth">
            <a class="nav-link" href="/login.html">Log in</a>
            <a class="button-link primary-link" href="/register.html">Create account <span class="btn-arrow" aria-hidden="true">→</span></a>
          </div>`;

    const appShell = signedIn && account;
    const brandMark = `
        <a class="brand" href="/index.html">
          <img src="/assets/img/logo.svg" alt="PayLink logo">
          <span>PayLink<small>Bill Payments</small></span>
        </a>`;
    const themeButton = `
          <button type="button" class="icon-button" id="themeToggle" aria-label="Toggle dark mode" title="Toggle theme">
            <span class="theme-icon-moon">${MOON}</span>
            <span class="theme-icon-sun">${SUN}</span>
          </button>`;
    const navHtml = signedIn && navItems.length
        ? `<nav class="main-nav" aria-label="Main">${navItems
              .map(
                  (item) => `
            <a class="nav-link ${item.page === activePage ? "active" : ""}"${item.page === activePage ? ' aria-current="page"' : ""} data-page="${item.page}" href="${item.href}">${item.label}</a>
            ${item.children?.length
                ? `<div class="nav-sub" aria-label="${escapeHtml(item.label)} sections">${item.children
                      .map((child) => `<a class="nav-sub-link" href="${child.href}">${escapeHtml(child.label)}</a>`)
                      .join("")}</div>`
                : ""}`
              )
              .join("")}</nav>`
        : "";

    host.innerHTML = appShell ? `
    <header class="topbar topbar--app">
      <a class="skip-link" href="#top">Skip to content</a>
      <div class="sidebar-brand">
        ${brandMark}
        ${themeButton}
      </div>
      ${navHtml}
      <div class="sidebar-foot">
        <div class="sidebar-tools">
          <a class="icon-button" href="${showAdmin ? "/admin.html" : "/history.html"}" aria-label="Activity and notifications" title="Activity">
            ${BELL}<span class="notification-dot" aria-hidden="true"></span>
          </a>
          ${showAdmin ? `<a class="icon-button" href="/admin.html" aria-label="System settings" title="System">${GEAR}</a>` : ""}
        </div>
        <div class="account-chip sidebar-account">
          <span class="avatar" aria-hidden="true">${escapeHtml(initialsOf(account.fullName))}</span>
          <span class="account-meta">
            <strong>${escapeHtml(account.fullName)}</strong>
            <small>${escapeHtml(account.role)}</small>
          </span>
        </div>
        <button type="button" id="logoutButton" class="chip-button sidebar-logout">Log out</button>
      </div>
    </header>` : `
    <header class="topbar">
      <a class="skip-link" href="#top">Skip to content</a>
      <div class="header-row">
        ${brandMark}

        <div class="header-actions">
          ${themeButton}
          ${signedOutActions}
        </div>
      </div>

      ${navHtml}
    </header>`;

    initThemeToggle(host.querySelector("#themeToggle"));

    const logoutButton = host.querySelector("#logoutButton");
    if (logoutButton) {
        logoutButton.addEventListener("click", () => {
            clearSession();
            window.location.replace("/login.html");
        });
    }
}

/**
 * Shared page bootstrap: private pages redirect signed-out users to
 * login; role-restricted pages redirect users to their role's home
 * (wallet for customers/agents, admin console for support/admin).
 */
export function initHeader(activePage) {
    const account = getAccount();

    if (!isSignedIn() && !PUBLIC_PAGES.includes(activePage)) {
        window.location.replace("/login.html");
        return false;
    }

    const allowedRoles = PAGE_ROLES[activePage];
    if (allowedRoles && account && !allowedRoles.includes(account.role)) {
        window.location.replace(homeForRole(account.role));
        return false;
    }

    renderHeader(activePage);
    return true;
}
