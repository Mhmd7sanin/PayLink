# 03 — Frontend (public/)

Vanilla HTML/CSS/JS, no framework, no build step. Express serves `public/`
statically. The backend is authoritative — pages only collect input and
display API results (fees/limits/balances are never computed in the browser).

## Pages (one HTML file + one page script each)

| Page | Script | Job |
|---|---|---|
| `index.html` (Home) | `pages/home.js` | **Guests only** landing. Signed-in visitors are redirected to their role home (wallet / Admin Console) and never see it |
| `login.html` | `pages/login.js` | Split-screen sign-in (brand panel + form) |
| `register.html` | `pages/register.js` | Split-screen registration (all roles selectable for demos per Phase 1) |
| `wallet.html` | `pages/wallet.js` | Balances, ledger history, top-ups — shape depends on role (below) |
| `pay.html` | `pages/pay.js` | Biller chips, inquiry form, fee/total quote, pay with idempotency key, UNKNOWN polling |
| `history.html` | `pages/history.js` | Payment trace timeline; auto-loads `?reference=` from deep links |
| `admin.html` | `pages/admin.js` | Admin Console: system status, wallet lookup, payment investigation + audit, notifications w/ attempts, reconciliation, daily summary, settlement submit |
| `auth.html` | — | Legacy redirect to `login.html` only |

## Role-based navigation & page access (critical)

Enforced in `assets/js/header.js` (`PAGE_ROLES` guard + role-shaped nav)
**and** by backend route roles — UI hiding is never the boundary.

| Role | Wallet? | Nav after login | Page rules |
|---|---|---|---|
| Anonymous | — | *No secondary nav at all* (brand + Log in / Create account) | Home/Login/Register only; app pages redirect to login |
| CUSTOMER | Own wallet, card top-up | My Wallet · Pay a Bill · Payment History | BASIC→VERIFIED shown in wallet/home |
| AGENT | Commission wallet | Agent Wallet · Pay for Customer · Payment History | No self card top-up form; cash-credit form; pay-by-customer-ID panel |
| SUPPORT_EMPLOYEE | **None** | Payment Investigations · Admin Console | Wallet/Pay pages redirect to Admin Console |
| ADMIN | **None** | Admin Console | Wallet/Pay pages redirect to Admin Console |

## Shared shell (`assets/js/header.js`)

Single `<div id="siteHeader">` placeholder per page; header.js renders:
full-width dark panel (brand + wallet logo, theme toggle, activity/
settings shortcuts and avatar chip when signed in, Log in/Create
account when signed out) and — signed-in only — the secondary nav row.
**There is intentionally no search box** (removed by team decision);
payment tracing lives on the History page. Signed-out header padding
is balanced (`14px 20px`); with nav present, bottom padding collapses
(`.topbar:has(> .main-nav)`).

## Design system

Reference: Propel payment-details Dribbble (dark shell, lavender canvas,
violet primaries, timeline + details composition) — reimplemented
originally, connected sections instead of floating panels.

- CSS layers: `base.css` (tokens incl. `[data-theme="dark"]`, reset,
  motion) → `layout.css` (shell/nav/connected sections) →
  `components.css` (forms, buttons, chips, timeline, tables) →
  `pages.css` (landing/auth/admin specifics)
- **Themes:** light default; dark via header toggle, persisted in
  `localStorage["paylink_theme"]`, applied pre-paint by an inline
  head script on every page (no flash). Header stays near-black in both.
- **Motion:** section entrance stagger, button hovers, pulsing current
  timeline step; all off under `prefers-reduced-motion`.
- **Logo:** one wallet-with-bolt icon, no letter (`assets/img/logo.svg`,
  same mark as favicon). Wordmark “PayLink / BILL PAYMENTS” is HTML text.
- Content flows as connected sections with hairline dividers; boxed
  panels are only for actual form groupings. Copy is plain product
  language — concrete nouns/numbers, no hype adjectives.

## JS module map

`session.js` (token/account storage) · `api.js` (`apiRequest`, Bearer +
standard error shape) · `ui.js` (escape, chips, timeline renderer) ·
`theme.js` (toggle/persist) · `header.js` (shell + guards) ·
`pages/*.js` (one per page, wired in `initHeader(page)`).

## Frontend rules for agents

- Never compute money/fees/limits in the browser; always display backend values.
- Pay flow: fresh idempotency key per *attempt*; retries reuse it; poll
  while `UNKNOWN/INITIATED/FUNDS_HELD/SENT_TO_BILLER`.
- Agent pay: customer account ID required (panel shows only for AGENT);
  send `customerAccountId` on inquiry and `agentAccountId` on payment.
- Every async action shows loading + inline backend error text.
- Full rationale: `docs/architecture/frontend.md`.
