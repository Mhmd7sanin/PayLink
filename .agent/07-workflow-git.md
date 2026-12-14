# 07 — Git workflow (brief §5/§7 rules)

## Required by the brief

- One **private** GitHub repo; instructor + TAs added as collaborators.
- **`main` protected**: require PR before merging, require ≥1 teammate
  approval (never the author), require status checks (CI) to pass, block
  force-pushes/deletes. (Lead confirmed PR rules were being set up —
  verify in Settings → Branches before relying on them.)
- **Work through issues + PRs**: one issue per chunk (CRUD endpoint set,
  adapter, worker, hard case…), branch references it, PR closes it.
- Tags: `phase-1` ✅ exists · `final` at submission. TA grades tagged code.

## Daily flow

```text
git checkout main && git pull
git checkout -b feat/<module>-<short-name>     # e.g. feat/catalog-crud, feat/electroco-adapter
…implement with tests first…
git push -u origin feat/<module>-<short-name>
# Open PR → buddy reviews (see 09-work-division.md) → CI green → merge
# Merge WITHOUT squash for TDD features (preserve test→impl→refactor commits)
```

- Commit messages: conventional-ish (`feat(fees): …`, `test(domain): …`,
  `refactor(money): …`); name the AI tool when AI wrote >50% of a change.
- One PR = one reviewable chunk (a module slice, an adapter, a worker).
  Big-bang PRs are rejected in review.
- Never commit `.env` (git-ignored), passwords, or generated junk.
  Each developer uses **their own** `.env` passwords (see runbook).

## Prompt log (members write their own)

`docs/prompt-log.md` — table: Date | Author (real name) | Stage |
Tool/model | Prompt | Summary | Verdict+why. Phase 2 needs ≥5 **new**
entries with ≥5 rejected/fixed suggestions explained. Assistants helping
in this repo do **not** invent entries on anyone’s behalf.

## Repo hygiene still to add (recommended, not yet present)

- `.github/pull_request_template.md` (tests run? OpenAPI updated?
  prompt-log entry? AI named?) — add when the lead approves repo-setup work
- `.github/ISSUE_TEMPLATE/` feature/hard-case template (optional)
- `CODEOWNERS` per module folder (optional auto-review routing)
- Labels: `backend`, `frontend`, `tests`, `ci`, `docs`

## Lead’s local-first constraints (current stage)

Build & verify locally → commit only on the lead’s explicit say-so →
push only the approved slice. The Accounts backend + tests are currently
in that local stage (see `10-status-and-next.md`); frontend was pushed
separately (`274e29a`) with a frontend-only `src/app.js`.
