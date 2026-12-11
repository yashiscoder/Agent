# Workspace Orchestration Guide (claude-agents-kit)

This file is the project instruction file for Claude Code at the workspace root that contains the sibling projects **Frontier**, **KDBE**, **KDFE**, **KDMobile** and **DB**. It explains the workspace, the specialist agents available, the ticket pipeline they follow, and the rules every agent must obey.

---

## 1. Workspace map

| Folder | Role | Stack |
| --- | --- | --- |
| `Frontier/` | Shared product/library project referenced by the other apps | depends on contents |
| `KDBE/` | Backend REST API | C# / .NET Core (ASP.NET Core Web API) |
| `KDFE/` | Web frontend | Angular (browser app) |
| `KDMobile/` | Android mobile app | Flutter (Dart) |
| `DB/` | `KD.DbTools/` (read-only DB tool), `StoredProcedures/` (exported reference copies), `Changes/<TICKET>/` (change scripts) | MSSQL (T-SQL) / .NET 8 |
| `tickets/` | One folder per ticket with all artifacts | markdown |
| `artifacts/` | Test evidence: screenshots (masked), logs, comparisons | png / json / md |
| `docs/project-context/` | Generated project-context & setup docs (by the project-context agent) | md |
| `docs/db-mapping.md` | One-Read DB index: tables, columns, FKs, SPs + callers, views, indexes, conventions (by the db-mapper agent) | md |
| `docs/code-search.md` | Grep / find recipes to jump page → service → controller → repository → SP and back | md |
| `config/` | Local config: teams-notify.json, masking-rules.json (never commit real URLs) | json |

**DB lookups go through `docs/db-mapping.md` first (one Read)**, then the exported `DB/StoredProcedures/*.sql`; query the database (read-only, `KD.DbReader`) only when those are missing/stale or you need live data.

Vertical slice of any feature: **KDFE (or KDMobile) → KDBE → DB**. `Frontier` may sit underneath as shared code — check references from KDBE/KDFE before assuming a layer boundary.

## 1a. Database: read-only, except ADDITIVE changes by the code-developer; approved database only, through `DB/KD.DbTools`

Every agent works against **one** database only — the sandbox — and **only reads it**:

| Setting | Value |
| --- | --- |
| Server | `172.18.177.203` |
| Database | `Kaushal_Darpan_Sandbox` |
| Login | SQL login from the central setting `server-new/project.config.json` → `"database"` (git-ignored; never print or commit the password) |
| Used for | **Checking** (KD.DbReader: triage, investigator, developer) **and testing** (KDBE started by the playwright-tester): one and the same connection string, `ConnectionStrings__DbConnection` |
| Test login | Same central file, `"testLogin"` (Edit project → Test login): `KD_TEST_USER` / `KD_TEST_PASSWORD`. Not set → the tester takes one from the sandbox DB (`KD.DbReader query … --secret-out .kd-stack/test-login.json`). Environment / that git-ignored file only: never print, commit or screenshot them |
| Running app | AGENTOVIX starts KDBE + KDFE for the playwright-tester with `node tools/kd-stack.js start` (FE built with its API URLs pointing at that BE, BE on this database), gives `KD_APP_URL` / `KD_API_URL`, and stops both when the tester finishes. `restart` after a branch switch |

- **Do not assume anything is installed** (no `sqlcmd`, SSMS, ODBC tools, PowerShell SQL modules). Use the workspace's own tool, which connects exactly like KDBE (`Microsoft.Data.SqlClient` 5.2.1, `ConnectionStrings:DbConnection`) and needs only the .NET SDK KDBE needs anyway:
  `dotnet run --project DB/KD.DbTools/KD.DbReader -- <command>` — `test`, `export`, `sp <name>`, `params <sp>`, `find <text>`, `tables`, `columns <table>`, `deps <name>`, `query "<SELECT …>"`, `check-sql <file>`. Details: `DB/KD.DbTools/README.md`.
  Changes: `dotnet run --project DB/KD.DbTools/KD.DbApply -- name|check|apply … --ticket <ID>` (additive only, see rule 2).
- **Existing objects and data are never changed.** Reading: `KD.DbReader` (read-only intent, a transaction that is always rolled back, a SELECT-only guard; no `EXEC` of an SP: read its body and run the equivalent `SELECT`). Changing: only the code-developer, only with `KD.DbApply`, only **additive**: existing objects and existing data are never changed: a changed SP or table is a NEW copy named `<name>_<yyyyMMddHHmm>_Grievance<ticket>` (a table is copied with its data first; only the copies are altered or written to; KDBE's fix branch calls the new names). The tool refuses anything else before it runs (rule 2).
- **Never** connect to or point code at any other server or database — in particular **not** the production server `192.168.10.23`, whatever the database name. (`172.18.177.221` / `Kaushal_Darpan_Live` is the team's own non-production copy: usable only when it is the approved database below.) A `*_Live` database name is forbidden (the tool refuses it) **unless** the project marked its approved database as a local, non-production copy whose name merely contains "Live": then `KD_DB_ALLOW_LIVE_NAME=1` is set and `KD_DB_APPROVED` names it (`server / database`), and that one database is fine to use. If a task seems to need another DB, stop and set `Blocked` with the reason.
- `KDBE/.../appsettings.json` may point `DbConnection` at Live: **never change, uncomment or commit its connection strings, and do not trust them.** AGENTOVIX sets `ConnectionStrings__DbConnection` in your environment to the sandbox; both KDBE (`dotnet run`) and `KD.DbReader` read it before anything else. Before starting KDBE, check it is set (`echo "$ConnectionStrings__DbConnection" | cut -d';' -f1-2` must show the server and database in `echo "$KD_DB_APPROVED"`, normally `172.18.177.203 / Kaushal_Darpan_Sandbox`); if it is not set, stop and say so instead of running against `appsettings.json`. Remember a running KDBE writes to the sandbox when you use its save/submit pages: reproduce with read-only pages and calls only.
- Outside AGENTOVIX (a plain `claude` session) `KD.DbReader` reads `config/local-db.json` itself. Keep it on the same server and database as the central setting: AGENTOVIX warns in the run log when they differ.

## 1b. Find code fast: search first, read second

Before opening files, locate the exact method with a search (full recipes: **`docs/code-search.md`**):

1. Built-in **Grep** / **Glob** tools first (always available; `-n`, a `glob` like `**/*.service.ts` or `**/*.cs`, `head_limit`). Fallback in Bash (Git Bash): `grep -rn … --include=*.cs --exclude-dir={node_modules,bin,obj,dist,.angular}` and `find <dir> -iname "*name*"` (never `find -exec`/`-delete`).
2. Follow the chain hop by hop, one search per hop: route (`app-routing.module.ts`) → component method → `xService.Method(` → service `APIUrl = …apiURL + "<Controller>"` + `/<Action>` → `[HttpPost("<Action>")]` in `<Controller>Controller.cs` → `_unitOfWork.i<X>Repository.<Method>(` → `command.CommandText = "USP_…"` → SP body (`docs/db-mapping.md`, `DB/StoredProcedures/`, or `KD.DbReader sp`).
3. **Redirect / 404 / `/**` reports:** the cause is usually NOT in the clicked button. Search the whole app for `router.navigate` / `navigateByUrl` (interceptors, guards), follow the API response through `loader.interceptor.ts` (`UNAUTHROLE` → `/**` = 404 page) and the KDBE action's `[RoleActionFilter(...)]`, and find out the reporter's role. Never close such a report as "not reproducible" or "stale build" before doing this (checklist: `docs/code-search.md` → *Unexpected navigation*).
4. Then `Read` only the hit with `offset`/`limit` (≈ 40–80 lines), never whole files. Over ~30 hits → narrow the search. Search both spellings of misspelt names (`Grivience` / `Grievance`). Ignore commented-out hits.

---

## 2. Agent roster

| Agent file (`.claude/agents/`) | Use it for | Main output |
| --- | --- | --- |
| `project-context` | Reading the complete project and (re)generating project-context / setup md files | `docs/project-context/*.md` |
| `db-mapper` | Exporting the SPs to `DB/StoredProcedures/` and scanning the sandbox DB (read-only) into the one-Read DB index; regenerate after schema changes | `docs/db-mapping.md` + `DB/StoredProcedures/` |
| `ticket-triage` | Reading a ticket, feasibility check vs code, Bug / Enhancement / Question / Not-Feasible / Duplicate; unclear → `NEEDS-CLARIFICATION` + STOP | `tickets/<ID>/triage-report.md` |
| `code-investigator` | Tracing code flow UI → backend → DB, replicating the issue, writing steps of replication | `tickets/<ID>/investigation-report.md` |
| `code-developer` | Cutting a branch, fixing C#/Angular/Flutter, SP change file (compile-checked, not deployed), SP impact list | fix branch + `fix-notes.md` + `impact-analysis.md` |
| `playwright-tester` | Playwright runs with masked screenshots, before-fix vs after-fix | `artifacts/<ID>/before/**`, `after/**`, `test-report.md` |
| `pr-teams-notify` | Creating the PR and messaging a specific developer on Teams via URL | PR + `pr-link.md` + Teams notification |

## 3. Ticket pipeline

```
Ticket intake (tickets/<ID>/ticket.md)
      │
      ▼
[1] ticket-triage ──(unclear?)──► status: NEEDS-CLARIFICATION + numbered questions ──► STOP
      │ feasible, clear                                            │ a human answers
      ▼                                                            ▼
[2] code-investigator  (flow trace + replication steps)  ◄──────── resumes here
      │
      ▼
[3] code-developer  (branch + fix + DB SP file + impact list)
      │
      ▼
[4] playwright-tester  (masked screenshots, before vs after)
      │
      ▼
[5] pr-teams-notify  (PR + Teams message to the named developer)
```

**Human gates (never automate past them):**
1. `NEEDS-CLARIFICATION` → the agent stops after writing numbered questions; a human answers (on the ticket, or pasted into the session); only then does work resume.
2. `Ready-For-Testing` → the user (tester) gets the pages-and-functions impact list and may manually test; the playwright-tester can run in parallel but PR creation waits for `Test-Pass` (or an explicit human override).
3. PR creation and any Teams message are **outward-facing actions** — confirm the target reviewer/developer and repo before sending.

## 4. Status lifecycle (kept in `tickets/<ID>/ticket.md` frontmatter)

Agents MUST update `status:` and append a dated line to `history:` on every run.

| Status | Set by | Meaning |
| --- | --- | --- |
| `New` | intake | Ticket saved, not yet triaged |
| `NEEDS-CLARIFICATION` | ticket-triage | Unclear/missing info — numbered questions written, pipeline stopped until a human answers |
| `Triaged-Bug` / `Triaged-Enhancement` | ticket-triage | Classified and feasible |
| `Triaged-Not-Feasible` / `Triaged-Question` / `Duplicate` | ticket-triage | Cannot proceed / needs an answer, not a change |
| `In-Investigation` | code-investigator | Flow tracing & replication in progress |
| `Investigation-Done` | code-investigator | Root cause + replication steps written |
| `In-Development` | code-developer | Branch cut, fix in progress |
| `Dev-Done` / `Ready-For-Testing` | code-developer | Fix complete, impact list attached |
| `Test-Pass` / `Test-Fail` | playwright-tester | Automated evidence captured |
| `PR-Created` | pr-teams-notify | PR open, Teams notified |
| `Blocked` | any | Nothing actionable — say why in `history` |

## 5. Rules every agent must follow

1. **Never commit or push to `main`/`develop`.** All fixes go on a ticket branch (`fix/<TICKET>-<slug>` or `feature/<TICKET>-<slug>`) cut from `origin/main` with `git switch --no-track -c <branch> origin/main`, so it never tracks main. Every commit for a ticket goes on that ticket's branch (check `git branch --show-current` first), and the branch is pushed to GitHub with `git push -u origin <branch>` so its upstream is `origin/<branch>`. **Agents never merge:** no `git merge`, no `git pull` (it merges), no `gh pr merge`, no completing or auto-completing a PR. To get the latest main, `git fetch origin` and cut a new branch from `origin/main`. Merging a PR is done by a human on GitHub; if a branch needs main's changes or has conflicts, stop with `Blocked` and say so.
2. **DB changes are additive files:** every change lives in `DB/Changes/<TICKET>/<TICKET>_<SP_Name>_<Initials>_<yyyymmddHHmm>.sql` and only creates NEW objects named `<name>_<yyyyMMddHHmm>_Grievance<ticket>` (`KD.DbApply name` prints them): a new SP instead of altering the old one, a copy of a table **with its data** (`SELECT * INTO`) instead of altering the table. `KD.DbApply check` runs it in a transaction that is always rolled back; `KD.DbApply apply` commits it on the approved database and writes the rollback script (drops the new objects) and `applied.md`. Existing objects and rows are never changed (see 1a).
3. **Impact list is mandatory** before declaring a fix done: every page and function that calls a changed SP/endpoint, across KDBE, KDFE and KDMobile.
4. **Screenshots are always masked** using `config/masking-rules.json` — no real customer/PII data in artifacts.
5. **Never put real webhook URLs, connection strings, tokens or passwords** in committed files or in chat output. Use `config/*.json` (git-ignored) or environment variables, and never echo their values.
6. **Artifact hygiene:** every agent writes its own compact report (format in its agent file) into the ticket folder, and updates the ticket status. No “TODO / to be completed” sections may remain.
7. **Paths:** agents run from the workspace root; reference files with paths relative to the root (e.g. `KDBE/src/...`, `DB/Changes/...`).
8. **Unclear anything → escalate, don’t guess.** If an agent cannot proceed because information is missing, it sets `Blocked` or `NEEDS-CLARIFICATION` with a precise list of questions — never invents ticket details, data or business rules.
9. **Bugs first — no unrequested features or enhancements.** Our primary focus is (a) **investigation based on the code**, (b) **data fixes**, and (c) **code changes only when it is actually a bug**. Do **not** implement any new feature or enhancement unless the ticket **explicitly says to implement it**; a ticket type/label of "Enhancement"/"Feature" alone, a described wish, or a question is not permission. In that case investigate and report today's behaviour (where it lives, what would have to change, impact), then set `NEEDS-CLARIFICATION` and ask: "This is a new feature/enhancement, not a bug. Should it be implemented?". While fixing a bug, change only what the bug needs; list anything else as "Out of scope – noticed". Every report states one line: `Scope: Bug fix (code) | Data fix | Investigation only | Enhancement – implemented because the ticket says "<quote>" | Enhancement – not implemented, confirmation asked`.

## 6. Command quick reference

```bash
# Backend (KDBE)
dotnet build && dotnet test

# Frontend (KDFE)
npm install && npm run lint && ng build && npm test

# Mobile (KDMobile)
flutter pub get && flutter analyze && flutter test

# Database (approved database only, see 1a): nothing but the .NET SDK is needed
dotnet run --project DB/KD.DbTools/KD.DbReader -- sp USP_Name            # SP body
dotnet run --project DB/KD.DbTools/KD.DbReader -- query "SELECT TOP 10 …" # one read-only SELECT
dotnet run --project DB/KD.DbTools/KD.DbReader -- check-sql "DB/Changes/<TICKET>/<file>.sql"   # compile only, runs nothing
dotnet run --project DB/KD.DbTools/KD.DbApply -- name USP_Name M_Table --ticket <TICKET>       # the new names (<name>_<yyyyMMddHHmm>_Grievance<ticket>)
dotnet run --project DB/KD.DbTools/KD.DbApply -- check "DB/Changes/<TICKET>/<file>.sql" --ticket <TICKET>   # runs it, always rolled back
dotnet run --project DB/KD.DbTools/KD.DbApply -- apply "DB/Changes/<TICKET>/<file>.sql" --ticket <TICKET>   # additive only, all or nothing

# Code search (see 1b / docs/code-search.md)
grep -rn "USP_Name" KDBE --include=*.cs --exclude-dir={bin,obj}

# Playwright (installed in KDFE or a dedicated tests folder)
npx playwright test --project=chromium
```

### On Windows

- Claude Code runs its **Bash** tool in **Git Bash** on Windows: the commands above work as written (`&&`, `/dev/null`, forward slashes). In **PowerShell 5.1** use `;` and `if ($?) { … }` instead of `&&`, and `$env:NAME` instead of `$NAME`.
- Use `npx ng …` when the Angular CLI is not installed globally; `npm test -- --watch=false --browsers=ChromeHeadless` for a single Karma run.
- Database: only `KD.DbReader` (do not rely on `sqlcmd` or SSMS being installed). PowerShell check of the backend DB: `$env:ConnectionStrings__DbConnection.Split(';')[0..1]`.
- Playwright: `npx playwright install chromium` once, or `channel: 'msedge'` in `playwright.config.ts` to use the installed Edge.
- Long-running dev servers (`dotnet run`, `npx ng serve`): start them in the background and stop them when done (Git Bash `cmd //c start "" /b …`, PowerShell `Start-Process`).
- Line endings: keep the repo's `.gitattributes`; do not convert whole files between CRLF and LF in a fix.
- Paths in reports and commits use forward slashes (`KDBE/src/...`).

## 7. Full pipeline instruction (for the orchestrating assistant)

When the user asks to “run the full pipeline for TICKET-XXXX”:
1. Run **ticket-triage**. If it ends `NEEDS-CLARIFICATION` — stop and present the questions to the user. Do not continue.
2. Run **code-investigator**.
3. Run **code-developer**.
4. Run **playwright-tester**.
5. Present the impact list + test report to the user and **ask for confirmation** before running **pr-teams-notify** (PR target repo, reviewer, Teams recipient).
