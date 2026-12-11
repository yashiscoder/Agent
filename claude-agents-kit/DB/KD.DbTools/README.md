# KD.DbTools: read-only database access (KD.DbReader) and additive ticket changes (KD.DbApply)

`KD.DbReader` is a small .NET 8 console tool that reads the **sandbox** database for people and agents: it saves the stored procedures (and views / functions / triggers) as `.sql` files under `DB/`, shows definitions, parameters, columns and dependencies, searches SP code, runs single SELECT queries and compile-checks change scripts. **It never changes the database.**

## It connects the way KDBE does

| | KDBE (`Kaushal_Darpan.Infra/DBContext.cs`) | KD.DbReader |
| --- | --- | --- |
| Driver | `Microsoft.Data.SqlClient` 5.2.1 | the same package and version |
| Setting | `ConnectionStrings:DbConnection` | the same key: env var `ConnectionStrings__DbConnection` |
| Where from | `appsettings.json` (may point at **Live**) | **only** the sandbox: `ConnectionStrings__DbConnection` (AGENTOVIX sets it from `config/local-db.json`), else `config/local-db.json` itself. `appsettings.json` is never read. |

Nothing else has to be installed: no `sqlcmd`, SSMS, ODBC driver or PowerShell module. Only the .NET SDK that KDBE needs anyway (the tool targets .NET 8 and also runs on a newer runtime). The SqlClient package comes from NuGet the same way KDBE's does.

## Read-only, in three layers

1. **Connection:** `ApplicationIntent=ReadOnly`, application name `KD.DbReader (read-only)`. The production server `192.168.10.23` is always refused before connecting; a `*_Live` database name too, unless `KD_DB_ALLOW_LIVE_NAME=1` (AGENTOVIX, "Not production" ticked) or `"allowLiveName": true` in `config/local-db.json` marks it as a local, non-production copy (add more with `"denyServers": ["…"]` in `config/local-db.json`).
2. **Transaction:** every command runs inside one transaction that is **always rolled back**, whatever happens.
3. **SQL guard** for `query`: exactly one `SELECT` / `WITH … SELECT` statement; refused words include `INSERT UPDATE DELETE MERGE TRUNCATE DROP ALTER CREATE EXEC SELECT … INTO SET USE DECLARE BEGIN OPENROWSET OPENQUERY BULK WAITFOR` and every `sp_` / `xp_` procedure. `check-sql` runs with `SET NOEXEC ON` (SQL Server compiles, never executes) and refuses scripts that mention `NOEXEC`, `PARSEONLY`, `FMTONLY`, `USE` or other servers.

Stored procedures are **never executed** by this tool, not even read-only ones: an SP can write. To reproduce what an SP returns, read its body (`sp <name>`) and run the equivalent `SELECT` with `query`.

## Usage

From the workspace root (`dotnet run` builds it the first time):

```bash
R="dotnet run --project DB/KD.DbTools/KD.DbReader --"
$R test                                   # server, database, login, version, object counts
$R export                                 # every SP → DB/StoredProcedures/<schema>.<name>.sql
$R export --types sp,view,fn,trigger      # also DB/Views, DB/Functions, DB/Triggers
$R export --like "USP_Grivience%"         # only matching SPs
$R sp USP_Grivience_GetData               # print one definition (like sp_helptext)
$R params USP_Grivience_GetData           # its parameters
$R find "Tran_Grievance"                  # SPs / views / functions whose code contains the text, with line numbers
$R tables --like "%Griev%"                # tables with approximate row counts (metadata only)
$R columns dbo.Tran_Grievance             # columns: type, NULL, PK, FK, default
$R deps USP_Grivience_GetData             # what it uses / what uses it (database side)
$R query "SELECT TOP 20 StatusID, COUNT(*) n FROM dbo.Tran_Grievance GROUP BY StatusID" --max 20
$R check-sql "DB/Changes/KDB-1234/KDB-1234_USP_X_AI_202611301200.sql"   # compiles the change, runs nothing
```

- `query` prints tab-separated rows, 100 at most by default (`--max` up to 5000). Emails, mobile numbers and Aadhaar-like numbers are masked unless `--no-mask`. Never paste real personal data into tickets, reports or commits.
- `query "<SELECT …>" --secret-out .kd-stack/<name>.json` writes the rows (unmasked, 20 at most) to a JSON file that must be inside the git-ignored `.kd-stack/` folder, and prints only the column names and the row count. The playwright-tester uses it to take a test login from the database when none is set in AGENTOVIX; only its spec reads the file.
- `export` writes files in CRLF with a 3-line header; a re-export only rewrites files whose definition changed and lists files whose object no longer exists (it never deletes them). The exported files are a **reference copy** of the database; changes always go in `DB/Changes/<TICKET>/` (see `DB/README.md`).
- Exit codes: 0 ok · 1 nothing found · 2 refused / configuration · 3 SQL error · 4 `check-sql` found compile errors.

## Configuration

`config/local-db.json` at the workspace root (git-ignored; copy `config/local-db.example.json`):

```json
{ "server": "172.18.177.203", "database": "Kaushal_Darpan_Sandbox", "user": "<login>", "password": "<password>" }
```

or a `"connectionString"`. The password is never printed. Use `--workspace <dir>` when running from elsewhere.

## KD.DbApply: additive changes for a ticket

```bash
A="dotnet run --project DB/KD.DbTools/KD.DbApply --"
$A name USP_M_PostServiceType_Insert M_PostServiceType --ticket GRV-BTER-2026-0002
#   → USP_M_PostServiceType_Insert_202612051430_GrievanceBTER20260002, M_PostServiceType_202612051430_GrievanceBTER20260002
$A check DB/Changes/GRV-BTER-2026-0002/<file>.sql --ticket GRV-BTER-2026-0002   # guard + run, ALWAYS rolled back
$A apply DB/Changes/GRV-BTER-2026-0002/<file>.sql --ticket GRV-BTER-2026-0002   # guard + run, committed (all or nothing)
```

**Existing objects and data are never changed.** Before anything runs, the guard (`KD.DbApply/ChangeGuard.cs`) refuses a script unless:

- every object it creates, alters or drops is NEW and named `<name>_<yyyyMMddHHmm>_Grievance<ticket>` (ticket id without `GRV-` and separators);
- every write (INSERT / UPDATE / DELETE / MERGE / TRUNCATE / SELECT … INTO / OUTPUT … INTO), in the script and inside new SPs, targets such a
  table, a `#temp` table or a `@table` variable, and is written with the table's name (not an alias); writes into views are refused (checked
  against the database), so nothing can reach an original table through a view;
- `EXEC` calls only such new SPs; no triggers, dynamic SQL (`EXEC(…)`, `sp_executesql`), `USE`, permissions, other databases or servers.

Then `check` runs the whole script in one transaction (`XACT_ABORT ON`) and rolls it back; `apply` commits it and writes
`<TICKET>_ROLLBACK_<time>.sql` (drops the new objects; apply it the same way to undo) and a line in `applied.md`. Connection: the same
rules as KD.DbReader, but a normal (writable) connection and only when it is the project's approved database (`KD_DB_APPROVED`, set by
AGENTOVIX); production servers are always refused.
