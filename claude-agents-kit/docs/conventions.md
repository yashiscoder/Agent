# Workspace Conventions

Shared rules for branch names, commits, DB files, artifacts, masking and Teams messages. Agents must follow these exactly; humans reviewing their output should check them.

## 1. Branching

| Item | Convention | Example |
| --- | --- | --- |
| Base branch | Repo default (`develop` unless the repo says otherwise) | `git switch -c fix/KDB-1234-export-filter develop` |
| Bug branch | `fix/<TICKET>-<short-slug>` | `fix/KDB-1234-export-filter` |
| Enhancement branch | `feature/<TICKET>-<short-slug>` | `feature/KDB-1240-bulk-import` |
| Slug | lowercase, hyphens, ≤ 5 words, ASCII | — |

Never commit on `main`/`develop`. Never force-push. Push only when the user asks or when creating a PR.

## 2. Commit messages

```
<TICKET-ID>: <area>: <imperative summary>
```

- `<area>` ∈ `backend` (KDBE) · `frontend` (KDFE) · `mobile` (KDMobile) · `db` · `shared` (Frontier) · `test`
- Examples:
  - `KDB-1234: db: fix date filter in uspGetEmployeeDetails`
  - `KDB-1234: backend: pass IncludeInactive flag to repository`
  - `KDB-1234: frontend: add Include Inactive toggle to Employee list`

## 3. DB change files (MSSQL)

- Location: `DB/Changes/<TICKET-ID>/`
- File name: `<TICKET-ID>_<SP_Name>_<Initials>_<yyyymmddHHmm>.sql`
- Timestamp = file creation time, 24h, no separators; Initials = the developer's initials (agent uses `AI` unless the ticket states initials).
- Example: `KDB-1234_uspGetEmployeeDetails_AI_202611221530.sql`
- File content order:
  1. Header comment: ticket id, purpose, author, date, affected objects, new objects created and the originals they replace
  2. The `CREATE PROCEDURE` / `SELECT * INTO` copy / changes to the copies (KD.DbApply runs everything in one transaction with `XACT_ABORT ON`)
  3. The rollback is generated on apply (`<ID>_ROLLBACK_<time>.sql`)
- **Additive only: existing objects and data are never changed.** Every object the script creates is NEW and named `<name>_<yyyyMMddHHmm>_Grievance<ticket>` (system time; ticket id without `GRV-` and separators: `GRV-BTER-2026-0002` → `GrievanceBTER20260002`; `KD.DbApply name` prints it). A changed SP → `CREATE PROCEDURE dbo.<SP>_<ts>_Grievance<ticket>` (the old SP stays). A changed table → `SELECT * INTO dbo.<Table>_<ts>_Grievance<ticket> FROM dbo.<Table>` (copy **with data**), then alter/write only the copy. The new SP writes only to copies, `#temp` or `@table`; KDBE's fix branch calls the new SP.
- Check with `dotnet run --project DB/KD.DbTools/KD.DbApply -- check <file> --ticket <ID>` (runs in a transaction that is always rolled back), apply with `… apply <file> --ticket <ID>` (approved database only, all or nothing). Apply writes `<ID>_ROLLBACK_<time>.sql` (drops the new objects) and `applied.md` next to the script. Never against `192.168.10.23`.

## 4. Ticket folders and artifacts

```
tickets/<TICKET-ID>/
├── ticket.md               # intake + status frontmatter (source of truth)
├── triage-report.md        # agent 2
├── investigation-report.md # agent 3
├── impact-analysis.md      # agent 4 — pages & functions where SP/endpoint is used + user test checklist
├── fix-notes.md            # agent 4
├── test-report.md          # agent 5
└── pr-link.md              # agent 6

artifacts/<TICKET-ID>/
├── investigation/          # sanitized request/response captures, logs
├── before/                 # masked screenshots, base branch run
├── after/                  # masked screenshots, fix branch run
└── logs/
```

## 5. Screenshot masking policy

- Every screenshot produced by the testing agent is masked per `config/masking-rules.json`: Playwright `mask` locators + regex redaction (`addInitScript`) for dynamic values.
- Default redaction tokens: `[NAME]`, `[EMAIL]`, `[PHONE]`, `[ID]`, `[ACCOUNT]`, `[DATE]` (dates only when the date itself is sensitive data, not when it's part of the bug).
- Auth headers, cookies and tokens are stripped from all saved logs/HARs.
- A screenshot showing real PII is a defect: re-capture before the report can be marked done.

## 6. Teams messages

Format (sent by pr-teams-notify via webhook, or prefilled via chat deep-link URL):

```
[TICKET-1234] PR ready for review — “Export excludes inactive employees”

• Status: Test-Pass (Playwright before/after evidence attached)
• Root cause: uspGetEmployeeDetails filtered on IsActive=1, UI sends no flag
• PR: <link>
• DB script: DB/Changes/KDB-1234/KDB-1234_uspGetEmployeeDetails_AI_202611221530.sql
• Pages & functions to test: tickets/KDB-1234/impact-analysis.md
• Ask: please review the PR and test the pages listed in impact-analysis.md
```

Rules: recipient must exist in `config/teams-notify.json` (or be given by the user); webhook URLs come from environment variables only; never echo secret values in chat or logs.

## 7. Security

- Real connection strings, keys, webhook URLs and tokens never appear in: committed files, reports, PR bodies, Teams messages, or agent chat output.
- `config/teams-notify.json` and `config/masking-rules.json` (real ones) belong in `.gitignore`.
- Mask user-identifying data in every artifact, including curl captures from investigation.
