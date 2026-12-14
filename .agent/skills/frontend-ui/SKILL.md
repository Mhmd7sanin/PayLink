---
name: frontend-ui
description: Build or change PayLink frontend pages in public/ — multi-page vanilla JS site, role-based nav, light/dark themes, connected sections.
---

# Skill: Frontend UI

Read first: `.agent/03-frontend.md`, `docs/architecture/frontend.md`.

## Structure (do not collapse back into monoliths)

- One HTML page per job (`index/login/register/wallet/pay/history/admin`),
  one script per page under `assets/js/pages/`.
- Shared code only in `assets/js/{session,api,ui,header,theme}.js`;
  CSS only in `assets/css/{base,layout,components,pages}.css`.
- Header is rendered by `header.js` into `#siteHeader` — never duplicate
  header markup in pages. No global search box (team decision).

## Role rules (critical)

- Signed-out: brand + theme + Log in/Create account only. **No secondary nav.**
- Home/landing is **guests only** — signed-in visits to `/` redirect to
  wallet (customer/agent) or Admin Console (support/admin).
- Nav/page access from `PAGE_ROLES` in `header.js`; backend enforces for real.
- Agent: commission wallet + cash top-up + pay-on-behalf. Support/Admin:
  no wallet/pay pages. Customer: own wallet + own payments.

## Design rules

- Connected sections with hairline dividers — no floating panel/card blocks
  for display content. Dark shell header stays dark in both themes.
- Theme via `data-theme` + `paylink_theme` storage; keep the no-flash
  inline head script on every page. Respect `prefers-reduced-motion`.
- Plain product copy: concrete words/numbers, no hype or emoji.
- Frontend never computes fees/limits/balances; display backend values only,
  show backend error messages inline, disable buttons while pending.

## Verify

```powershell
npm run lint
node --test tests/integration/frontend.test.js
docker compose up --build -d app   # then check light + dark in browser
```
