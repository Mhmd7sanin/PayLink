# 08 — Runbook (Docker, .env, inspection, troubleshooting)

## First-time setup (every teammate, own machine)

You install **only Docker Desktop** (Linux containers mode) + Node 22 for
laptop-mode tests. PostgreSQL/RabbitMQ are **not** installed manually and
need **no accounts anywhere** — Docker pulls official images and creates
the local `paylink` DB/broker users from your `.env` on first start.

```powershell
git clone <repo-url>; cd PayLink
Copy-Item .env.example .env
notepad .env    # set YOUR OWN DB_PASSWORD, RABBITMQ_PASSWORD, AUTH_SECRET
docker compose up --build       # first time: pulls images, builds app
```

`.env` contents (names exact, values yours — never shared/committed):
`PORT`, `DB_NAME/DB_USER/DB_PASSWORD`, `RABBITMQ_USER/RABBITMQ_PASSWORD`,
`AUTH_SECRET`. Compose reads them for db/rabbitmq/app; `src/config.js`
defaults host to `localhost` on the laptop and Compose overrides to
`db`/`rabbitmq` inside Docker. **Passwords only apply when a data volume
is first created** — changing them later requires `docker compose down -v`
(wipes local DB/broker data).

## Daily commands

| Need | Command |
|---|---|
| Start stack (code unchanged) | `docker compose up -d` |
| Start after code changes / first time | `docker compose up --build` |
| See what's running | `docker compose ps` |
| App logs | `docker compose logs -f app` |
| Stop (data kept) | `docker compose down` |
| Reset data | `docker compose down -v` ⚠️ deletes DB + broker data |
| Laptop-mode app (DB/broker in Docker) | `docker compose up -d db rabbitmq` then `npm start` |
| Manual migration check | `npm run db:migrate` |

Images/volumes persist across reboots; containers don’t auto-start
(no restart policy), so one `up -d` per session after Docker Desktop runs.

## Seeing the truth (three surfaces)

| Surface | How | Shows |
|---|---|---|
| Browser | `localhost:3000` home/login/wallet/pay/history/admin; `/api-docs` Swagger | User-visible behaviour + admin timelines |
| PostgreSQL | `docker compose exec db psql -U paylink -d paylink` then SQL below; or DBeaver/ADS at `localhost:5432` | Ledger, payments, events, audit, notifications, reconciliation |
| RabbitMQ | `http://localhost:15672` login (your `.env` RabbitMQ user) | Queues, consumers, message counts (currently none custom — workers pending) |

Useful SQL: `\dt` · `SELECT * FROM ledger_entry ORDER BY created_at DESC;` ·
`SELECT * FROM payment_event WHERE payment_id='…';` ·
`SELECT * FROM audit_log ORDER BY occurred_at DESC;` ·
`SELECT * FROM notification_attempt;` · `SELECT * FROM schema_migrations;`

## Troubleshooting

| Symptom | Fix |
|---|---|
| `failed to connect to docker API … dockerDesktopLinuxEngine` | Docker Desktop not running — launch it, wait for “Engine running”, retry. If WSL/virtualization errors appear, follow Docker Desktop’s prompts (admin PowerShell `wsl --install`, reboot) |
| `DB_PASSWORD is required` | `.env` missing/misnamed variable — compare with `.env.example` |
| `port is already allocated` (3000/5432/5672) | Stop the other process/container (`docker compose down` in the other project) |
| Login to RabbitMQ UI fails after password change | Password baked into existing volume — `docker compose down -v` then up (local data loss) |
| App starts but DB migrations fail | Check `docker compose logs app` + `docker compose ps` (db must be healthy first — compose enforces this) |
| `npm test` DB tests fail with SCRAM/password error | Run via `npm test` (harness loads `.env`); ensure Docker DB is up and `.env` matches the volume’s original password |
| Browser shows old UI after edits | Rebuild: `docker compose up --build -d app`, then hard-refresh (Ctrl+Shift+R) |

## Demo script (once Payments lands)

Register customer → top up → pay electricity bill via mock → watch status
timeline reach Completed → wallet shows CAPTURE (+ agent commission) →
repeat with mock delay mode → `UNKNOWN` polling → repeat with refusal →
hold released. Support view: trace same references + notification attempts.
