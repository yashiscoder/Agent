# PR Description — {{TICKET_ID}} (body for the pull request)

> Prepared by the **pr-teams-notify** agent. Paste as the PR body; adjust nothing factual.

**Title:** `{{TICKET_ID}}: {{short title}}`

---

## Ticket

- **Ticket:** {{TICKET_ID}} — {{title}} · **Type:** {{Bug / Enhancement}} · **Status:** {{Test-Pass}}
- **Requested by:** {{reporter}} · **Triage/investigation/test reports:** `tickets/{{TICKET_ID}}/`

## Summary

{{2–4 sentences: what was wrong (root cause), what this PR changes, and the user-visible result.}}

## Changes by layer

| Layer | Files | Change |
| --- | --- | --- |
| DB (MSSQL) | `DB/Changes/{{TICKET_ID}}/{{TICKET_ID}}_{{SP}}_{{Initials}}_{{timestamp}}.sql` | {{ALTER uspX: what changed; rollback section included}} |
| Backend (KDBE) | {{paths}} | {{change}} |
| Frontend (KDFE) | {{paths}} | {{change}} |
| Mobile (KDMobile) | {{paths}} | {{change}} |

*(Delete untouched layers.)*

## DB script & deployment

- Script: `{{DB script name}}` — compile-checked read-only (`KD.DbReader check-sql`); **a person applies it** to {{target}} after review; the previous definition is in the file's rollback section.

## Impact — pages & functions to test (from impact-analysis.md)

1. {{Page}} → {{function}} → {{expected}}
2. {{Page}} → {{function}} → {{expected}}
3. {{Regression check}}
Full list: `tickets/{{TICKET_ID}}/impact-analysis.md`

## Test evidence

- Playwright before/after (masked screenshots): `artifacts/{{TICKET_ID}}/before/`, `artifacts/{{TICKET_ID}}/after/`
- Verdict: {{Test-Pass}} — report: `tickets/{{TICKET_ID}}/test-report.md`
- Builds/tests: {{dotnet · ng · flutter results}}

## Reviewer checklist

- [ ] DB script reviewed (incl. rollback section)
- [ ] Impact list rows marked “affected” verified
- [ ] No secrets/PII in diff, artifacts or this description
