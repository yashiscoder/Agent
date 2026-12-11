# DB (MSSQL)

| Folder | What |
| --- | --- |
| `KD.DbTools/` | `KD.DbReader` (**read-only**: exports SPs, shows definitions / columns / dependencies, searches SP code, runs single SELECTs, compile-checks change scripts) and `KD.DbApply` (**additive** ticket changes: new SP / table copies only). Both connect like KDBE, to the approved database only. See `KD.DbTools/README.md`. |
| `StoredProcedures/`, `Views/`, `Functions/`, `Triggers/` | Reference copies of the sandbox definitions, one `<schema>.<name>.sql` per object, written by `KD.DbReader export`. Refresh them with export; do not edit them by hand. |
| `Changes/<TICKET>/` | Every SP / schema change: `<TICKET>_<SP_Name>_<Initials>_<yyyymmddHHmm>.sql`, additive only (new objects named `<name>_<yyyyMMddHHmm>_Grievance<ticket>`), plus `applied.md` and the generated `<TICKET>_ROLLBACK_<time>.sql`. See `Changes/README.md`. |

## Rules

- **Existing objects and data are never changed.** Reading is read-only (`KD.DbReader`). The code-developer applies ticket changes only with `KD.DbApply`, which refuses anything but new objects named `<name>_<yyyyMMddHHmm>_Grievance<ticket>` (table copies with their data, new SPs) and writes into nothing but those copies.
- Only the sandbox (`config/local-db.json`); never the production server, and never a `*_Live` database unless the project ticked "Not production" for its own local copy (`allowLiveName`). KDBE's `appsettings.json` connection strings are not used for tooling.
- Do not assume `sqlcmd`, SSMS or any other database client is installed: use `KD.DbTools`.

```bash
dotnet run --project DB/KD.DbTools/KD.DbReader -- export     # refresh DB/StoredProcedures from the sandbox
```
