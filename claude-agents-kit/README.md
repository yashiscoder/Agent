# Lean Claude Agent Kit — Frontier / KDBE / KDFE / KDMobile / DB

Token-lean agent kit for the workspace containing `Frontier/`, `KDBE/` (.NET Core API), `KDFE/` (Angular), `KDMobile/` (Flutter Android), `DB/` (MSSQL). **Stack: DB = MSSQL · Frontend = Angular · Backend = .NET Core · Android = Flutter.**

Design: 7 compact agents, no template files — each agent writes a short report directly into the ticket folder. No human-routing: unclear tickets get status `NEEDS-CLARIFICATION` and the pipeline **stops** until a human answers (paste the answers to resume). Cheap by default: reports are compact, agents read only the layers they need, and **all DB lookups go through `docs/db-mapping.md`** (one Read — generated once by the `db-mapper` agent instead of re-scanning the DB on every task).

## Install

1. Copy everything in this folder to the workspace root that contains the 5 project folders.
2. Rename/copy `README.md` → `CLAUDE.md` there too if you want Claude to auto-load the pipeline rules on every session.
3. Copy `config/*.example.json` → real names in `config/` and adjust; keep them out of git. Webhook URLs go in **environment variables**, never in files.

## Agents (`.claude/agents/`)

| Agent | Job |
| --- | --- |
| `project-context` | Scan the whole workspace → `docs/project-context/*.md` (backend/frontend/mobile/database context, API inventory, setup guide with exact versions). One-time / when stale. |
| `db-mapper` | Export the SPs to `DB/StoredProcedures/` and scan the sandbox read-only (`DB/KD.DbTools`) → `docs/db-mapping.md`: tables/columns/FKs per domain, SPs (+ params, tables touched, backend callers), views, indexes, common conventions (soft-delete/audit/status columns), change log. **The one-Read DB index that saves tokens** — regenerate after schema changes. |
| `ticket-triage` | Feasibility vs real code, classify **Bug / Enhancement / Question / Not-Feasible / Duplicate**; unclear → `NEEDS-CLARIFICATION` + STOP. |
| `code-investigator` | Trace code flow **browser → Angular/Flutter → .NET Core → MSSQL SP**, replicate the issue, write steps of replication. |
| `code-developer` | Cut branch from base; fix C#/Angular/Flutter/DB; SP changes as `DB/Changes/<ID>/<ID>_<SP_Name>_<Initials>_<yyyymmddHHmm>.sql` (rollback section; compile-checked read-only, applied by a person); **impact list of all pages & functions** using changed SP/endpoint = the user's test checklist. |
| `playwright-tester` | Playwright runs with **masked screenshots**, before-fix vs after-fix, same spec both runs; mobile covered via `flutter test`. |
| `pr-teams-notify` | Create the PR (gh / az / manual URL fallback) + Teams message to the named developer (webhook env var, or chat deep-link fallback). |

## Pipeline & statuses

```
New → ticket-triage → (NEEDS-CLARIFICATION: STOP) → code-investigator → code-developer
    → playwright-tester (Test-Fail loops back to developer) → pr-teams-notify → PR-Created
```

Statuses live in the frontmatter of `tickets/<ID>/ticket.md`; every agent updates `status` and appends a dated `history` line. Full set: `New, NEEDS-CLARIFICATION, Triaged-Bug, Triaged-Enhancement, Triaged-Not-Feasible, Triaged-Question, In-Investigation, Investigation-Done, In-Development, Ready-For-Testing, Test-Pass, Test-Fail, PR-Created, Blocked`.

Run the whole thing: *"Run the full pipeline for TICKET-1234"* — agents run in order; the pipeline stops at `NEEDS-CLARIFICATION` and before the PR/Teams send (confirm repo + recipient). Ticket layout: `tickets/<ID>/` holds ticket.md + one report per stage; evidence/masked screenshots under `artifacts/<ID>/`.

Rules all agents share: never commit to `main`/`develop` · the database is **read-only** for agents (`DB/KD.DbTools`, sandbox only; nothing installed is assumed) and DB changes are files a person applies · search before reading (`docs/code-search.md`) · no secrets or real PII in code, reports or screenshots (masking config in `config/masking-rules.json`) · no claim without a file path you opened.
