# Investigation Report — {{TICKET_ID}}

> Filled by the **code-investigator** agent. Every claim cites `file:line`. Hypotheses are labeled as hypotheses.

**Date:** {{YYYY-MM-DD}} · **Ticket status (after):** {{status}} · **Primary root cause (one line):** {{one-liner}}

## 1. Flow trace (UI → API → DB)

```
{{KDFE route / KDMobile screen}}  →  {{Angular service method / Dart client}}  →  HTTP {{METHOD}} {{/api/...}}
   →  KDBE {{Controller.Action}}  →  {{Service}}  →  {{Repository / DbAccess}}  →  MSSQL {{uspX}}
```

| # | Layer | File:line | What happens there | Suspicious? |
| --- | --- | --- | --- | --- |
| 1 | KDFE component | {{path:line}} | {{e.g. button click → buildExportRequest()}} | ☐ |
| 2 | KDFE service | {{path:line}} | {{HTTP call, payload}} | ☐ |
| 3 | KDBE controller | {{path:line}} | {{route + input validation}} | ☐ |
| 4 | KDBE service | {{path:line}} | {{business rule}} | ☐ |
| 5 | KDBE repo | {{path:line}} | {{SP invocation, params}} | ☐ |
| 6 | DB SP | {{path:line}} | {{filter/join that misbehaves}} | ☐ |

**Reverse check:** other callers of {{SP/endpoint}}: {{list files + how their behavior differs, or “none found”}}

## 2. Replication

**Environment used:** {{what was actually run: KDBE on localhost:port, KDFE on localhost:port, sandbox DB read via KD.DbReader — or which layers could NOT run and why}}

**Steps of replication** (a stranger must be able to follow these):
1. {{setup/data needed}}
2. {{exact action: open URL / tap screen / click button}}
3. {{input values (masked)}}
4. {{observed wrong result}}
5. {{expected result}}

**Evidence:** {{links under `artifacts/{{TICKET_ID}}/investigation/`: sanitized curl request/response, backend log lines, SP execution output}}

## 3. Root-cause hypotheses (ranked)

| # | Hypothesis | Mechanism (why it causes the symptom) | Evidence | Confidence |
| --- | --- | --- | --- | --- |
| 1 | {{primary}} | {{mechanism}} | {{file:line}} | {{High/Med/Low}} |
| 2 | {{alternative}} | {{mechanism}} | {{file:line}} | {{Low}} |

## 4. Hand-off notes for the developer

- **Files most likely to change:** {{paths per layer}}
- **SP(s) involved:** {{names + whether the SP has other callers (see §1 reverse check)}}
- **DB change required?** ☐ yes ☐ no → change file name: `<TICKET>_{{SP}}_<Initials>_<timestamp>.sql`
- **Regression risks:** {{what else uses this code and could break}}
- **Suggested verification for the fix:** {{build/test/SP exec checks}}

## 5. Open questions / blocked items

{{Anything that could not be verified (e.g. “sandbox DB has no sample rows for FY2025 — needed to replicate the date edge case”), or “None”}}
