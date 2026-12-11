# DB Mapping — \<DatabaseName\>  *(SKELETON — regenerate with the `db-mapper` agent)*

> **Token rule for all agents:** look up DB questions HERE first (one Read) — then the exported `DB/StoredProcedures/*.sql`; query the database (read-only, `dotnet run --project DB/KD.DbTools/KD.DbReader -- …`) only when those are missing/stale. Regenerate via the `db-mapper` agent after schema changes; the `code-developer` updates touched rows + the change log directly.
>
> Source: \<sandbox server/db via KD.DbReader, or "parsed DB/ scripts"\> · Generated: \<date\> · Lines: \<n\>
> Stats: \<n\> tables · \<n\> SPs · \<n\> views · \<n\> functions · \<n\> domains

*(Rows below are FORMAT EXAMPLES only — the db-mapper replaces them with real scan results.)*

## 1. Conventions (the common things)

- Soft delete: `IsActive` bit on: \<list of tables\>
- Audit columns: `CreatedDate, CreatedBy, ModifiedDate, ModifiedBy` on: \<list of tables\>
- Status columns: \<table\>.\<col\> — 1=\<meaning\>, 2=\<meaning\>, …
- PK style: \<identity int | guid\> · FK naming: \<convention\> · Dates: \<datetime2 UTC | local\> · Money: \<decimal(18,2)\>

## 2. Domains → tables (one line per table)

### \<Domain, e.g. Employees\>
- `Employee (EmpId PK, Code, Name, Email, DeptId FK>Department, JoiningDate, IsActive) — employee master`
- `Department (DeptId PK, Name, IsActive) — departments`

### \<next domain\>
- …

## 3. Relationships (key joins only)

`Employee.DeptId → Department.DeptId` · `<table.col> → <table.col>` · …

## 4. Stored procedures (one line each)

- `uspGetEmployeeDetails (@EmpId, @IncludeInactive) → [Employee, Department] — paged employee list — caller: KDBE/.../EmployeeRepository.cs:45 — Read`
- `uspSaveAttendance (@EmpId, @Date, @Hours) → [Attendance] — upsert daily attendance — caller: KDBE/.../AttendanceService.cs:88 — Write`

## 5. Views / functions / triggers

- `vwEmployeeActive — active employees with department name — used by: \<SPs / reports\>`

## 6. Indexes & frequent search columns

- `Employee: IX_Code (unique), IX_DeptId` · frequently filtered: `Employee.IsActive`, `Attendance.Date`

## 7. Change log (append one line per schema/SP change)

- \<date\> \<TICKET\>: \<what changed + which rows above were updated\>
