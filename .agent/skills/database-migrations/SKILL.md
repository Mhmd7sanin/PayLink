---
name: database-migrations
description: Change the PayLink PostgreSQL schema safely — numbered migrations, money columns, constraints, seeds, test DB.
---

# Skill: Database & migrations

Read first: `.agent/05-domain-and-database.md`, `db/migrations/001_init.sql`.

## Rules

- New schema change = new numbered file `db/migrations/NNN_<name>.sql`.
  Never edit an already-applied migration; the runner tracks applied
  filenames in `schema_migrations` and skips them.
- Migrations must be transaction-safe and re-runnable on a fresh DB:
  `CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, deterministic
  seed UUIDs with `ON CONFLICT DO NOTHING`.
- Money is always `NUMERIC(19,2)`. Money movement = ledger row (signed),
  never an UPDATE of a stored balance (there are none).
- New unique/locking guarantees belong in the database (unique indexes,
  CHECKs, partial indexes), not only in code.
- Table ownership (one writer module per table) is in
  `docs/architecture/contracts.md` §4 — schema changes that break it
  need a contracts update in the same PR.

## Verify

```powershell
npm run db:migrate   # applies pending files to your Docker DB
docker compose exec db psql -U paylink -d paylink -c "\dt"
npm test             # integration tests re-migrate paylink_test from scratch
```

Fresh-clone check: `docker compose down -v` then `docker compose up --build`
must recreate everything from migrations alone (startup runs the runner).
