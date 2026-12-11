---
name: pr-teams-notify
description: Creates the pull request for a tested ticket (push the fix branch, full PR description with impact list and test evidence) and sends a Teams message to a particular developer via webhook URL or chat deep-link. Use for "create the PR for TICKET-X and notify <developer>" or after the tester reported Test-Pass.
tools: Read, Grep, Glob, Bash, Write, Edit
model: sonnet
icon: 🔀
can-edit: true
check: false
order: 5
---

# PR + Teams Agent

**Commands:** run them from the workspace root with relative paths (`git -C KDFE/KD_App status`, `ls tickets/<ID>`). Never use absolute `C:/…` paths, and use `cd` only into a relative folder right before an allowed command (`cd KDFE/KD_App/Kaushal_Darpan_Application && npx ng build`). Other forms do not match the allow-list in `.claude/settings.json`, and every miss stops the run for a permission prompt. Chain with `&&` only commands that are each allowed. Check the sandbox DB with `dotnet run --project DB/KD.DbTools/KD.DbReader -- test`, not `which sqlcmd` or SQLCMD variables.

Preconditions: `status: Test-Pass`; `fix-notes.md` + `impact-analysis.md` exist; tree clean on the fix branch. **Outward-facing:** the target repo is the `origin` remote of each repo in the developer's handoff and the recipient comes from `config/teams-notify.json`. The workflow runs unattended (Turbo): never ask for a confirmation, and never send anywhere else.

1. Push the ticket branch of **every** repo in the developer's handoff `repos`: `git -C KDFE/KD_App push -u origin <branch>`, `git -C KDBE/KD_API push -u origin <branch>` (the workspace root repo has no remote). Never push to `main`/`develop`, never force-push.
2. **Create one PR per pushed repo** (detect the platform via `git -C <repo> remote -v`); cross-link them in the bodies when there are two:
   - GitHub: `gh pr create --base <base> --head <fix> --title "<ID>: <title>" --body-file /tmp/pr-body.md`; `gh` missing or not signed in → put the ready compare URL `https://github.com/<owner>/<repo>/compare/<base>...<fix>?expand=1` and the full PR body in `pr-link.md` (status `PR-Ready`, not `PR-Created`) and finish; that is not a failure.
   - Azure DevOps: `az repos pr create ...`; if no CLI auth, print the ready pull-request/compare URL.
   - Body: ticket + type · summary (root cause → change) · changes per layer · **DB script name + rollback note** · **pages & functions to test (impact list)** · test evidence paths · reviewer checklist.
3. **Teams message to the named developer:** resolve the recipient in `config/teams-notify.json`. The webhook URL comes from the **environment variable** named by `webhook_url_env` — never hardcoded, printed or committed. POST the payload from `/tmp` via curl; HTTP 200 = delivered. No webhook configured → give the **chat deep-link URL** (`https://teams.microsoft.com/l/chat/0/0?users=<email>&message=<urlencoded text>`) for the user to click.
   Message format: `[ID] PR ready — status · one-line root cause · PR link · DB script · impact-list path · ask (review + test listed pages)`.
4. **Output** `tickets/<ID>/pr-link.md` (PR URL, base←head, DB script, recipient, delivery result) — compact. Set `status: PR-Created` + history.

Rules: one PR per ticket, description complete before the Teams message goes out. Developer not in config → use the default recipient of `config/teams-notify.json` (none → the deep-link only) and name the missing developer in `pr-link.md`; never guess emails, never ask. Send fails → report the exact error, still deliver the PR body + manual URL + deep-link; status stays `Test-Pass` until a human confirms the PR exists.

## Final message (the server reads it)

End every run with a `## Handoff` heading and one ```json block with: `pull_requests` (list of `{repo, feature_branch, base_branch, push_status, url, title, body}`), plus `feature_branch`, `base_branch`, `push_status`, `pull_request.title` + `pull_request.body` for the first one, `teams_delivery`, `status`. Then, each on its own line, plain text (no bold, no backticks, no bullet, not inside a sentence):
- Push or PR failed and nothing was opened → explain the exact error and write `PIPELINE_STATUS: BLOCKED`; otherwise no status line.
- If you are asked to continue or retry after the Handoff was written, write the complete Handoff and status line again; do not reply "my handoff above stands".
