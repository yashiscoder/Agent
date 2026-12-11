---
ticket_id: TICKET-0000
title: "EXAMPLE — Export on Employee list excludes inactive employees"
type: Bug            # Bug | Enhancement | Question | Not-Feasible | Duplicate (set by ticket-triage)
status: New          # see docs/workflow.md for the full lifecycle
reporter: John (QA)
priority: Medium
apps: [KDFE, KDBE, DB]
clarification_owner: ""   # who must answer when status is NEEDS-CLARIFICATION
communication: ""         # set to "Communicate with Human" when escalating
created: 2026-11-22
history:
  - 2026-11-22 intake: ticket saved from Jira, status New
---

# Ticket TICKET-0000 — Export on Employee list excludes inactive employees

## Description (verbatim from the source)

> On the Employee page, when I click **Export to Excel**, inactive employees are missing from the file.
> Expected: the export should include inactive employees when the “Include Inactive” toggle is on.
> Steps: open Employee page → toggle “Include Inactive” on → click Export → open the file.

## Attachments

- {{link or file reference}}

---

> **This is an EXAMPLE file** showing the intake format every ticket follows. Real tickets live in their own folder:
> `tickets/<TICKET-ID>/ticket.md`. Agents (ticket-triage, code-investigator, code-developer, playwright-tester,
> pr-teams-notify) update `status` and append dated `history:` lines — they never remove previous history entries.
