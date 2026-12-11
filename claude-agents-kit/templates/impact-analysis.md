# Impact Analysis — {{TICKET_ID}}

> Filled by the **code-developer** agent. Purpose: prove existing functionality is not affected, and give the user the exact list of pages and functions to test. Attach this list to the ticket so the user can test.

**Date:** {{YYYY-MM-DD}} · **Fix branch:** {{branch}} · **Changed objects:** {{SPs / endpoints / methods}}

## 1. Changed objects

| Object | Type | Change file / commit | check-sql result |
| --- | --- | --- | --- |
| {{uspExample}} | MSSQL SP | `DB/Changes/{{TICKET_ID}}/{{TICKET_ID}}_uspExample_{{Initials}}_{{timestamp}}.sql` | ☐ yes ({{datetime}}) |
| {{method / component}} | C# / Angular / Dart | {{path}} | n/a |

## 2. Usage map — every page & function that uses the changed objects

| # | Layer | File:line | Page / Screen (user-facing name) | Function / Method | Affected by this change? | How to verify when testing |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | KDBE repo | {{path:line}} | — (backend) | {{Repo.Method}} | ☐ yes ☐ no | {{expected behavior}} |
| 2 | KDBE API | {{path:line}} | — (route {{GET /api/...}}) | {{Controller.Action}} | ☐ yes | {{expected response}} |
| 3 | KDFE service | {{path:line}} | — | {{AngularService.method}} | ☐ yes | {{expected payload change}} |
| 4 | KDFE page | {{path:line}} | {{page name}} | {{component handler}} | ☐ yes | {{what the user sees}} |
| 5 | KDMobile screen | {{path:line}} | {{screen name}} | {{dart function}} | ☐ yes | {{what the user sees}} |
| 6 | Frontier | {{path:line}} | {{context}} | {{method}} | ☐ yes | {{expected}} |

*(Rows 4–6: keep only real rows found with the bottom-up searches in `docs/code-search.md` — delete unused rows, write “none found” if a layer has no callers.)*

## 3. Regression checks performed

| Check | Result |
| --- | --- |
| `dotnet build` / `dotnet test` (KDBE) | {{pass/fail + note}} |
| `ng build` / lint / unit tests (KDFE) | {{pass/fail + note}} |
| `flutter analyze` / `flutter test` (KDMobile) | {{pass/fail + note}} |
| Read-only check of {{SP}}'s new logic: the equivalent SELECT via `KD.DbReader query` with representative values | {{pass/fail + note}} |
| Callers from §2 exercised via local API/SP | {{pass/fail per caller}} |

## 4. Test checklist for the user (attach to the ticket)

1. {{Page}} → {{function}} → {{expected result}}
2. {{Page}} → {{function}} → {{expected result}}
3. {{Regression check on a page that only indirectly uses the SP}}
4. …

## 5. Conclusion

{{One paragraph: why the fix does not affect existing functionality beyond the rows marked “yes”, and which of those rows are intentional behavior changes vs untouched paths.}}
