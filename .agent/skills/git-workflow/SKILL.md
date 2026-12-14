---
name: git-workflow
description: Follow PayLink git rules — branches, PRs, reviews, issues, commit style, prompt log, local-first constraints.
---

# Skill: Git workflow

Read first: `.agent/07-workflow-git.md`, `.agent/09-work-division.md`.

## Rules

- `main` is protected (once the lead enables it): no direct pushes,
  no force-pushes. Everything lands via PR with 1 teammate approval
  (never the author) + green CI.
- One issue per work chunk; branch `feat|fix|test|docs/<module>-<slug>`
  from updated `main`; PR references/closes the issue.
- Merge **without squash** for TDD features — test → implementation →
  refactor commits are grading evidence.
- Commit messages: conventional prefix + short imperative subject;
  name the AI tool in the body when AI wrote >50% of the change.
- Stage only the files for the current slice. Never commit `.env`,
  passwords, `node_modules`, or another person’s in-progress files.
- Prompt-log entries are written by the teammate who did the work,
  under their real name — never invented by an assistant.
- Local-first stage rule: until the lead says push, work stays
  uncommitted in the working tree for review. When in doubt, ask first.
