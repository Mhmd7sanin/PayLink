# PayLink

PayLink is a bill-payment and digital-wallet backend for an Advanced Software Engineering year-work project. Customers pay utility bills (electricity, water, mobile top-up) from a wallet, through a web page or an agent, and the system talks to mock billers (ElectroCo, AquaCo, TopUpNet) while recording every money movement in a ledger and an audit log.

## Status

- **Phase 1 delivered** and tagged as `phase-1`: requirements, design diagrams, Docker/CI skeleton, prompt log.
- **Phase 2 in progress:** the full working system (wallet, payments, fees, fraud checks, biller integrations, notifications, reconciliation), tests, design patterns, architecture evolution, and the ElectroCo API v2 change request.

Phase 2 stack decision (2026-12-10): keep Node.js, move from Microsoft SQL Server to PostgreSQL (plain SQL migrations, `pg` driver), use Express with plain JavaScript, and evolve notifications through RabbitMQ. The website stays simple HTML/CSS/JavaScript served by the backend; React is intentionally not used for this phase.

## Run locally (current pushed skeleton)

```powershell
copy .env.example .env
# edit .env and set a strong MSSQL_SA_PASSWORD

docker compose up --build
```

Then open `http://localhost:3000/health`. Stop with `docker compose down` (add `-v` only to reset the database volume).

Local checks without Docker:

```powershell
npm ci
npm run lint
npm test
npm start
```

## Project Structure

```text
PayLink/
├── .github/
│   └── workflows/
│       └── ci.yml
├── docs/
│   ├── design/                 # Mermaid source diagrams (use case, domain, sequences, state, ERD)
│   ├── requirments/            # Phase 1 requirements pack (kept as delivered)
│   └── prompt-log.md
├── src/
│   └── server.js
├── tests/
│   └── server.test.js
├── .dockerignore
├── .env.example
├── .gitignore
├── Dockerfile
├── compose.yaml
├── eslint.config.cjs
├── package.json
└── package-lock.json
```

## Technologies (Phase 1 skeleton)

- Node.js
- Microsoft SQL Server (Phase 1 `compose.yaml`; PostgreSQL migration is part of local Phase 2 work)
- Docker / Docker Compose
- GitHub Actions
