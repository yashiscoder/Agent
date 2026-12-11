# Triage Report — {{TICKET_ID}}

> Filled by the **ticket-triage** agent. Keep every section; write “None found” where a search genuinely returned nothing. Do not leave blanks.

**Date triaged:** {{YYYY-MM-DD}} · **Triaged by:** ticket-triage agent · **Ticket status (after):** {{status}}

## 1. Ticket summary

- **Title:** {{title}}
- **Reported by:** {{reporter}} · **Date raised:** {{date}}
- **Affected app(s):** KDFE (web) ☐ · KDMobile (mobile) ☐ · KDBE (backend) ☐ · DB ☐ · Frontier ☐
- **What the ticket asks (verbatim, trimmed):**
  > {{quote the requested behavior}}

## 2. Feasibility check (verified against the code)

| Referenced in ticket | Found? | Where (file:line) | Note |
| --- | --- | --- | --- |
| {{screen / component}} | ☐ yes ☐ no | {{path}} | {{note}} |
| {{API endpoint / service}} | ☐ yes ☐ no | {{path}} | {{note}} |
| {{SP / table}} | ☐ yes ☐ no | {{path}} | {{note}} |

**Verdict:** ☐ Feasible as described ☐ Feasible with interpretation (stated below) ☐ Not feasible
**Interpretation / constraint notes:** {{what had to be assumed and why}}

## 3. Classification

- **Type:** ☐ Bug ☐ Enhancement ☐ Question ☐ Not-Feasible ☐ Duplicate
- **Bug deviation evidence (bugs only):** {{expected vs actual, with code evidence}}
- **Duplicate of:** {{ticket id, link}} (if applicable)

## 4. Questions *(only when status = NEEDS-CLARIFICATION)*

The instruction is not clear enough to proceed safely. The pipeline STOPS until a human answers:

1. {{question 1 — cite the file path that raised it}}
2. {{question 2}}
3. {{question 3}}

## 5. Answers received *(fill when the answers arrive, then re-classify and continue)*

- {{answer, quoted, with date}}

## 6. Size, priority, risk

- **Impact size:** ☐ S ☐ M ☐ L — reason: {{reason}}
- **Suggested priority:** {{High/Medium/Low + one-line why}}
- **Risk flags:** ☐ DB schema/SP change ☐ Auth/permissions ☐ Shared `Frontier` code ☐ Mobile-only path ☐ Affects existing reports

## 7. Recommended next step

{{Next agent + one-line instruction, e.g. “code-investigator: trace the employee export flow in KDFE → KDBE → uspGetEmployeeDetails”}}
