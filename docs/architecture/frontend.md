# PayLink Frontend Architecture & UX Plan

## Information architecture (why each page exists)

| Page | User job | Data source | Why separate |
|---|---|---|---|
| `index.html` (Home) | Guests only: understand the product and enter the app | static content (biller names) | Public landing page for signed-out visitors only. Signed-in users hitting `/` are redirected to their role home (wallet or Admin Console) and never see the landing page |
| `login.html` | Return securely | `POST /auth/login` | Focused task, no distractions; deep-linkable from header search guard |
| `register.html` | Create account (customer/agent/support/admin for demos) | `POST /auth/register` | Role choice and password rules get their own uncluttered flow |
| `wallet.html` | Know and add money | `/wallets/me/balance`, `/wallets/me/transactions`, top-up endpoints | Money home: available vs held is the first thing a wallet user checks; ledger history builds trust |
| `pay.html` | Pay a bill confidently | `/billers`, `/inquiries`, `/payments` (+ polling) | Inquiry→quote→confirm is a 3-step commitment; isolating it makes fee/total review unmissable and idempotency handling explicit |
| `history.html` | Trace one payment | `/payments/{ref}/history` | Timeline answers “where is my payment?” — the exact support question; entry by pasting/selecting the payment reference |
| `admin.html` | Support/admin investigation & control | `/admin/*` read endpoints, fee/limit/biller admin, reconciliation | Privileged surface must be role-gated and visually distinct; customers never see it in nav |

`auth.html` is a legacy redirect to `login.html` only (old links/bookmarks).

## Role-based navigation & page access (every account type)

| Role | Has wallet? | Nav (signed in) | Pages allowed | Wallet/pay behaviour |
|---|---|---|---|---|
| Anonymous | — | none (brand + Log in / Create account only) | Home, Login, Register | Redirected to login from app pages |
| `CUSTOMER` | Yes — own wallet | My Wallet · Pay a Bill · Payment History | wallet, pay, history | Card top-up; pays own bills; BASIC→VERIFIED upgrade on wallet page |
| `AGENT` | Yes — commission wallet | Agent Wallet · Pay for Customer · Payment History | wallet, pay, history | No self card top-up; cash-credits customers; pays **on behalf** (customer account required); commission lands in agent wallet |
| `SUPPORT_EMPLOYEE` | **No wallet** | Payment Investigations · Admin Console | history, admin | No wallet/pay pages (guard redirects to Admin Console); traces payments, blocks/unblocks, views reports |
| `ADMIN` | **No wallet** | Admin Console | history, admin | No wallet/pay pages; configures billers/fees/limits/promotions and reads all reports |

Enforcement is three-deep: `PAGE_ROLES` guard in `header.js` (UI),
role-specific nav/forms (UX), and role checks in backend routes
(e.g. wallet balance/transactions = `CUSTOMER`/`AGENT` only) —
the UI hiding is never the security boundary. BASIC vs VERIFIED
changes backend limits only, not navigation.

## Shared shell (one place to change)

`assets/js/header.js` renders the full-width dark enterprise shell
(edge-to-edge black panel; inner content constrained to 1120px)
from a single
`<div id="siteHeader">` placeholder per page: brand (wallet logo),
theme toggle, account chip / Log in + Create account, and — only
when signed in — the secondary nav. Signed-out visitors see no
secondary nav at all (brand + auth actions only); app navigation —
My Wallet · Pay a Bill · Payment History · Admin Console
(support/admin roles only) — appears after login, and the guest
landing page itself redirects signed-in users to their role home.
There is intentionally no global search box in the shell; payment
tracing lives on the History page. Page scripts never duplicate
header markup.

Content flows as **connected sections** separated by hairlines on
one continuous canvas — main sections are not floating cards/panels.
Panels are reserved for actual form groupings only where a boundary
aids scanning; display content uses dividers, columns and lists.

## Design system

Inspired by the Propel payment-details reference (dark shell over a
lavender canvas, violet primary actions, timeline + details
composition), reimplemented originally for PayLink as connected
sections rather than floating cards:

- **Tokens:** `assets/css/base.css` — `--violet #5847B8`, `--violet-deep #3517AF`,
  `--ink #101527`, card/border/header tokens per theme.
- **Layers:** `base` (tokens/reset/motion) → `layout` (shell, nav, cards)
  → `components` (forms, buttons, chips, timeline, tables) → `pages`
  (landing/auth/admin specifics). One responsibility per file.
- **Type:** system sans stack, tight headings, small semibold labels.
- **Motion:** section entrance stagger, button lift, pulsing current
  timeline step; all disabled under `prefers-reduced-motion`.
- **Iconography:** one wallet-with-bolt logo mark (`assets/img/logo.svg`);
  status conveyed by chips + timeline dots, not emoji.

## Themes (light/dark)

- `data-theme` on `<html>`; an inline no-flash script in every
  `<head>` applies the stored choice before paint.
- Toggle in the header persists to `localStorage["paylink_theme"]`.
- The dark app shell (header) stays dark in both themes — as in the
  reference — while page canvas/cards/inputs switch token sets.
- Colors transition (0.25s) so switching feels continuous, not flashy.

## Accessibility & UX rules

- Semantic landmarks (`header/nav/main`), labelled inputs, visible
  focus outlines, sufficient contrast in both themes.
- Every async action shows loading (`disabled`), inline errors with
  the backend’s reason, and success states; `UNKNOWN` payments poll
  and explain “money stays held”.
- The frontend never computes fees, limits or balances — it presents
  backend answers only. That separation is the security model.

## Testing

- `tests/integration/frontend.test.js`: every page/asset served,
  header component contains nav/auth links, logo SVG valid.
- Browser smoke (light + dark): home hero/preview, split-screen
  login/register, wallet balances after login, admin gating.
- Backend behaviour remains proven by API/integration tests — the
  UI is a presentation layer over those contracts.
