---
name: ticket-scope
description: Applies to EVERY ticket, story and task in every project (KD and any future one). Decides what the agent may change - bug fixes, data fixes and investigation only; no new features or enhancements unless the ticket explicitly asks to implement them.
---

# Ticket scope: bugs first, no unrequested features

Our primary focus is **investigating issues from the code and fixing real bugs**. Building new things is the exception and needs the ticket's explicit go-ahead.

## Rules

- **Primary focus — in this order:**
  1. **Investigation based on the code:** trace the reported behaviour through the real code path (UI → API → service/repository → SP/DB) and find the root cause with evidence (file:line, SP name, data).
  2. **Data fix:** when the root cause is wrong or missing data (not wrong code), the fix is a data-fix script (with a rollback section and a SELECT that proves the rows affected), not a code change.
  3. **Code change — only for an actual bug:** change code only when the investigation proves the current behaviour is a defect (it contradicts the intended/documented behaviour, throws, returns wrong results or corrupts data). Keep the change to the smallest fix of that defect.
- **Never implement a new feature or enhancement** — new pages, screens, fields, endpoints, SPs, reports, options, workflow steps, UI/UX redesigns, refactors or "improvements" — **unless the ticket explicitly says to implement it** (e.g. "implement", "add", "develop", "build", "create new …" written as the requested work, by the ticket author/assignee). A ticket that only *describes* a wish, *asks a question*, or *mentions* a possible improvement is not permission.
- **Ticket type or label alone is not permission:** a ticket labelled "Enhancement" / "Feature" / "Story" whose text does not clearly ask to implement the change is still investigation-only.
- **When the ticket is really a feature request or enhancement without an explicit instruction to implement it:** do not write code or data scripts. Investigate how the system behaves today, report it (current behaviour, where it lives in the code, what would have to change, effort/impact), and set the outcome to `Clarification-Needed` / `NEEDS_CLARIFICATION` with the question: "This is a new feature/enhancement, not a bug. Should it be implemented? Please confirm on the ticket."
- **Bug vs. enhancement — decide from evidence, not from wording:** it is a bug only if the code does not do what it is supposed to do today. "It should also…", "It would be better if…", new business rules, or behaviour that never existed are enhancements. If it is unclear, treat it as an enhancement and ask.
- **Stay inside the bug:** while fixing a bug, do not add features, extra validation, new options, renames, formatting or clean-ups that the fix does not need. Note other problems you notice in the report as "Out of scope – noticed" instead of fixing them.
- **Say what you decided:** every triage/investigation/developer report states one line: `Scope: Bug fix (code) | Data fix | Investigation only | Enhancement – implemented because the ticket says "<quote>" | Enhancement – not implemented, confirmation asked`.
