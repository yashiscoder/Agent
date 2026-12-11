# Fix Notes — {{TICKET_ID}}

> Filled by the **code-developer** agent when the fix is complete.

**Date:** {{YYYY-MM-DD}} · **Branch:** {{fix branch}} (cut from {{base branch}} at commit {{sha}}) · **Status after:** {{Dev-Done / Ready-For-Testing}}

## 1. What changed, per layer

| Layer | Files | Change | Why it fixes the root cause |
| --- | --- | --- | --- |
| DB (MSSQL) | `DB/Changes/{{TICKET_ID}}/{{TICKET_ID}}_{{SP}}_{{Initials}}_{{timestamp}}.sql` | {{ALTER uspX ...}} | {{ties to investigation root cause}} |
| Backend (KDBE) | {{paths}} | {{change}} | {{why}} |
| Frontend (KDFE) | {{paths}} | {{change}} | {{why}} |
| Mobile (KDMobile) | {{paths}} | {{change}} | {{why}} |
| Shared (Frontier) | {{paths}} | {{change}} | {{why}} |

*(Delete rows for untouched layers.)*

## 2. Commits

| Sha | Message |
| --- | --- |
| {{sha}} | `{{TICKET_ID}}: {{area}}: {{summary}}` |

## 3. How existing functionality was verified

- Builds/tests: {{dotnet build/test · ng build/lint/test · flutter analyze/test results}}
- Callers of changed SP/endpoint exercised locally: {{per-caller result}}
- Full usage map + user test checklist: see [impact-analysis.md](../tickets/{{TICKET_ID}}/impact-analysis.md)

## 4. Deployment notes

- DB change file `{{file}}`: compile-checked with `KD.DbReader check-sql` ({{result}}); **to be applied by a person to the sandbox** ({{db name}} at {{server}}); rollback section is inside the file. Agents do not deploy.
- Anything a deployer must know beyond the standard process: {{notes, or “none”}}

## 5. Known limitations / follow-ups

{{Anything intentionally not fixed, tech debt introduced, or “none”}}
