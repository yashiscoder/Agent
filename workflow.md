# Ticket Workflow — Pipeline, Statuses, Human-in-the-Loop

This document defines how a ticket moves through the agent pipeline. Every agent reads this before acting.

## 1. Pipeline overview

```
            ┌──────────────────────────────────────────────────────────┐
            │ Ticket intake: tickets/<ID>/ticket.md  (status: New)     │
            └───────────────────────────┬──────────────────────────────┘
                                        ▼
                              [ticket-triage]
                     feasibility · bug/enhancement · classify
                                        │
              unclear / missing info    │    feasible & clear
              ┌─────────────────────────┴───────────────┐
              ▼                                         ▼
   status: NEEDS-CLARIFICATION               [code-investigator]
   numbered questions                        flow trace UI→API→DB
   pipeline STOPS                            replicate the issue
              │                                  steps of replication
              │                                         │
              │                                         ▼
              │                              status: Investigation-Done
              └── a human answers → re-triage           ▼
                                                  [code-developer]
                                                  branch + fix C#/Angular/
                                                  Flutter/DB + SP .sql file
                                                  + impact list (pages & functions)
                                                        │
                                                        ▼
                                            status: Dev-Done / Ready-For-Testing
                                                        │
                                                        ▼
                                              [playwright-tester]
                                              masked screenshots,
                                              before-fix vs after-fix
                                                        │
                                          Test-Fail ◄───┤───► Test-Pass
                                              │         │         │
                                              ▼         │         ▼
                                      back to developer │  [pr-teams-notify]
                                                        │  PR + Teams message
                                                        ▼  to the named developer
                                                  status: PR-Created
```

## 2. Status lifecycle and owner

| # | Status | Set by | Next actor |
| --- | --- | --- | --- |
| 1 | `New` | intake | ticket-triage |
| 2 | `NEEDS-CLARIFICATION` | ticket-triage | **a human** — answers the numbered questions (ticket comment or pasted) → re-triage |
| 3 | `Triaged-Bug` / `Triaged-Enhancement` / `Triaged-Not-Feasible` / `Triaged-Question` / `Duplicate` | ticket-triage | code-investigator (bug/enhancement) |
| 4 | `In-Investigation` | code-investigator | code-investigator |
| 5 | `Investigation-Done` | code-investigator | code-developer |
| 6 | `In-Development` | code-developer | code-developer |
| 7 | `Dev-Done` / `Ready-For-Testing` | code-developer | playwright-tester (on KDBE + KDFE started by AGENTOVIX) |
| 8 | `Test-Pass` / `Test-Fail` | playwright-tester | pr-teams-notify / back to developer |
| 9 | `PR-Created` | pr-teams-notify | reviewer / release |
| 10 | `Blocked` | any | human — reason must be in `history` |

Status lives in the YAML frontmatter of `tickets/<ID>/ticket.md`. Every agent updates `status` and appends a dated `history` line. No status may ever skip backwards silently — if work goes back (e.g. `Test-Fail` → developer), say so in `history`.

## 3. Human-in-the-loop: NEEDS-CLARIFICATION

The rule: **if the instruction is not clear, stop and ask a human — never guess.** There is no routing to a named person: whoever owns the ticket answers.

1. The triage agent detects ambiguity (missing steps, contradictory requirements, referenced screens/fields/SPs not found in code, implied approvals).
2. It sets `status: NEEDS-CLARIFICATION` and adds a **Questions** section to the triage report: numbered, answerable questions, each citing the file path that raised it. Then it **stops**; the pipeline halts.
3. A human answers — as a comment on the ticket (AGENTOVIX restarts the flow on a new reply) or by pasting the answers into the session.
4. The triage agent records them under **“Answers received”**, re-classifies and continues.

## 4. Human gates

| Gate | Who | Rule |
| --- | --- | --- |
| After `NEEDS-CLARIFICATION` | Ticket owner | Pipeline stops until the questions are answered |
| After `Ready-For-Testing` | User/tester | User receives the impact list (pages + functions) and may test manually; automated test runs in parallel |
| Before PR + Teams message | User | Confirm target repo, reviewer, and the Teams recipient — outward-facing actions |

## 5. Definition of done per stage

- **Triage done:** triage-report.md complete (no empty sections), type + feasibility + S/M/L recorded, status advanced or questions written.
- **Investigation done:** full flow traced with file:line citations, replication steps reproducible by a stranger, primary root cause named with evidence, hand-off notes present.
- **Development done:** branch cut from base, builds/tests green for touched layers, DB change file with rollback section passes `KD.DbReader check-sql` (not deployed by the agent: a person applies it to the sandbox), impact-analysis.md lists every page/function using changed SPs/endpoints, fix-notes.md written.
- **Testing done:** same spec run on base and fix branch, masked before/after screenshots saved, test-report.md with per-step PASS/FAIL, verdict set.
- **PR done:** PR open with full description (incl. DB script name + impact list), Teams message delivered (or deep-link fallback provided), pr-link.md written.

## 6. Running the whole pipeline

Say: *“Run the full pipeline for TICKET-1234.”* The orchestrating assistant runs agents 1→5 in order, stops at every gate, and summarizes each report. One-time prerequisite: run the **project-context** and **db-mapper** agents first if `docs/project-context/` or `docs/db-mapping.md` is missing — triage and investigation are faster and more accurate with it.

## 7. KD flows (ready-made workflows)

The same pipeline as ready-made workflows in `.claude/workflows/`. **AGENTOVIX .NET** (`../server-new`) runs them: from its webhook, from a ticket, or from New story. Claude Code alone ignores this folder; there, use the one-sentence instruction in §6.

| Flow | Id | Steps | Stops for a person |
| --- | --- | --- | --- |
| **KD-TicketToPR** (webhook default) | `wf_kd_ticket_to_pr` | ticket-triage → code-investigator → code-developer → playwright-tester → **Approval** → pr-teams-notify | `NEEDS-CLARIFICATION` after triage; the Approval before the PR + Teams message |
| **KD-TriageAndInvestigate** | `wf_kd_triage_investigate` | ticket-triage → code-investigator | `NEEDS-CLARIFICATION` after triage. No branch, no fix, no PR |
| **KD-BuildProjectContext** | `wf_kd_build_project_context` | project-context → db-mapper | none. Run once per workspace, and again after big changes |

```
KD-TicketToPR

 ticket ─► ticket-triage ─► code-investigator ─► code-developer ─► playwright-tester ─► Approval ─► pr-teams-notify
              │ unclear                                    ▲                     │ Test-Fail
              ▼                                            └─────────────────────┘ fix loop (max 2)
     stop: NEEDS-CLARIFICATION
     (numbered questions)
```

- **Fix loop:** playwright-tester is the flow's PASS/FAIL check. `Test-Fail` sends its findings back to code-developer, and then the test runs again, up to 2 times.
- **Stops:** triage ending in `NEEDS-CLARIFICATION` stops the flow (`NEEDS_CLARIFICATION`). `Triaged-Not-Feasible`, `Triaged-Question` or `Duplicate` stop it as `NO_ACTION`. A tester with nothing to test (no fix commits), a DB change file missing from `DB/Changes/<ID>/applied.md`, an app that cannot start or no usable test login stops it as `BLOCKED`.
- **Database changes (additive only):** the code-developer never changes an existing SP, table or row. It creates new copies named `<name>_<yyyyMMddHHmm>_Grievance<ticket>` (tables copied with their data), checks the script with `KD.DbApply check` (always rolled back), applies it with `KD.DbApply apply` (approved database, all or nothing) and points KDBE's fix branch at the new SP. `DB/Changes/<ID>/` keeps the script, `applied.md` and a rollback script that drops the new objects.
- **Running app per ticket:** before the playwright-tester starts, AGENTOVIX runs `node tools/kd-stack.js start`: KDBE (`dotnet run`, the sandbox DB) and KDFE (`ng build`, served with `assets/appsettings.enc.json` pointing at that KDBE), so both are aligned. The tester restarts it after switching between base and fix branches; AGENTOVIX stops both when the tester stage ends, and when the run stops, fails or completes. There is no manual-test pause.
- **Test login:** Edit project → Test login (one user + password, `KD_TEST_USER` / `KD_TEST_PASSWORD`). Empty → the tester reads `USP_SSOLogin` and takes a matching user from the sandbox DB into the git-ignored `.kd-stack/test-login.json`; values are never printed.
- **One database for checking and testing:** the sandbox connection is set once, in `server-new/project.config.json` → `"database"`. AGENTOVIX gives it to every agent as `ConnectionStrings__DbConnection`, which KD.DbReader (checking) and KDBE (testing) both read first. `config/local-db.json` is only the fallback for plain `claude` sessions.
- **The Approval step** is human gate 3 (§4): read the impact list and the test report, then click **Continue**. Only then are the PR and the Teams message sent.
- **Editing a flow:** change it in the Workflows editor of AGENTOVIX .NET. It is saved back into the workspace's `.claude/workflows/`. Keep the Approval step unless the team agrees otherwise.
