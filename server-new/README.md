# AGENTOVIX .NET

A copy of the AGENTOVIX server (`../server`) made for **one .NET workspace**, driven by **its webhook**, with the agent team from **`../claude-agents-kit`**:

```
POST webhook (ticket) ──► ticket-triage ──► code-investigator ──► code-developer ──► playwright-tester ──► your approval ──► pr-teams-notify
                              │ unclear?                                 ▲                 │ Test-Fail
                              └─► stops: NEEDS-CLARIFICATION             └─────────────────┘ (fix loop, up to 2)
```

The workspace is the folder that holds the sibling projects the kit expects:

```
<workspace>/
├── Frontier/   shared library            ├── KDMobile/  Flutter (Android)
├── KDBE/       .NET Core (C#) Web API    ├── DB/        MSSQL scripts, stored procedures
└── KDFE/       Angular
```

Everything else from AGENTOVIX still works (live chat log, flow canvas, Changes / diff, Report, Usage, Memory, Workflows editor, Deploy). See `README-SERVER.md` for the full feature reference.

---

## 1. What is different from `server/`

| | `server/` (AGENTOVIX) | `server-new/` (AGENTOVIX .NET) |
|---|---|---|
| Projects | any number | **one** (from `project.config.json`; a second one is refused) |
| Agent team / framework | `../ai-framework` (TaskPilot … GitPilot, `/ai-context-update`) | **`../claude-agents-kit`** (ticket-triage … pr-teams-notify, + db-mapper) |
| Project setup | installs the framework + writes the project context | installs the kit (agents, workflows, templates, docs, allow-list). The context is written by the kit's **project-context** agent, and the DB index `docs/db-mapping.md` by **db-mapper** (workflow "KD-BuildProjectContext") |
| Webhook | creates a chat, answers at once | runs the kit workflow; answers at once **or waits for the result** (`"wait": true`), plus a status endpoint |
| Port | 4417 | **4427** (both can run side by side) |
| Data | `server/data`, `server/runs` | its own `server-new/data`, `server-new/runs` |

## 2. Requirements (Windows)

| Needed for | Install |
|---|---|
| The server | Node.js 18+ (`node -v`) |
| Every agent | Claude Code CLI, signed in (`claude --version`, then `claude` once to log in) |
| Branches, commits, PRs | Git for Windows (Claude Code uses its **Git Bash** for shell commands) |
| KDBE | .NET SDK matching the projects (`dotnet --list-sdks`) |
| KDFE | Node.js + the project's packages (`npm ci` in KDFE); the agents call `npx ng …` |
| KDMobile (optional) | Flutter SDK (`flutter doctor`) |
| DB | SQL Server (local) + `sqlcmd` (SQL Server command line utilities); `-E` = Windows login |
| Playwright tests | `npx playwright install chromium` in KDFE once (or use the installed Edge: `channel: 'msedge'`) |
| PR creation (optional) | `gh` (GitHub, `gh auth login`) or `az` + `az extension add --name azure-devops` (Azure DevOps). Without them the server opens the PR through a GitHub / GitLab connection (step 4.3) |
| Teams message (optional) | A Teams "Workflows" (or incoming) webhook URL per developer, in an environment variable (step 4.4) |

## 3. Start

```powershell
cd server-new
copy project.config.example.json project.config.json   # then edit it (below)
npm install                                             # only playwright-core; already present if copied with node_modules
npm start                                               # http://127.0.0.1:4427
```

`project.config.json` (git-ignored):

| Key | Meaning | Default |
|---|---|---|
| `name` | Project name in the app | folder name |
| `repoPath` | The **workspace root** (the folder with Frontier, KDBE, KDFE, KDMobile, DB). Use `/` or `\\` in JSON | required |
| `setupOnFirstStart` | On the first start, run project setup = install the kit into the workspace | `true` |
| `webhook.workflow` | Workflow a webhook runs | `wf_kd_ticket_to_pr` |
| `webhook.autoStart` | Start webhook chats at once (`false`: they wait as *pending* until you click Start; a `wait` call always starts) | `true` |
| `webhook.permissionMode` | `acceptEdits` (edits files; shell commands only from the allow-list in `.claude/settings.json`), `bypassPermissions` (anything, sandbox only), `plan` (read-only) | `acceptEdits` |
| `webhook.waitTimeoutSec` | How long a `"wait": true` call waits by default | `1800` |
| `webhook.maxWaitSec` | The most a payload may ask for | `7200` |

Environment variables override two keys: `PROJECT_REPO`, `PROJECT_NAME`. `PROJECT_CONFIG` points at another config file. All server variables of AGENTOVIX still apply (`PORT`, `WEBHOOK_PORT`, `WEBHOOK_HOST`, `CLAUDE_BIN`, `FRAMEWORK_DIR`, `CC_MASTER_KEY`).

**First start** prints:

```
  Created the project "KD workspace" from project.config.json (C:\Work\KD).
  Webhook URL (keep it secret): http://127.0.0.1:4427/api/webhook/<token>
  Project setup started (installs claude-agents-kit): chat 2026…
```

Setup copies into the workspace (and records what it copied in `.claude/agents-kit.json`):

```
CLAUDE.md                 created, or "@CLAUDE.kit.md" appended to yours
CLAUDE.kit.md             the kit's workspace guide (map, agents, pipeline, rules, commands, Windows notes)
.claude/agents/*.md       the seven agents (incl. db-mapper)
.claude/workflows/*.json  three ready-made workflows (below)
.claude/settings.json     the kit's allow-list merged into yours (dotnet, npm, npx ng/playwright, flutter, sqlcmd -S localhost, safe git)
docs/workflow.md, docs/conventions.md, docs/db-mapping.md (skeleton until db-mapper runs), templates/*, config/*.example.json, tickets/TICKET-0000.example.md
.gitignore                + config/teams-notify.json, .claude/settings.local.json, .ai-backup/
```

A file you already have with different content is backed up to `.ai-backup/setup-<chat>/` before it is replaced; files you edit after an install are kept on the next install. Re-run setup any time from the Dashboard (**Refresh project context**) to pick up kit changes.

**Project context:** when a setup completes (first start, or **Refresh project context**), the server starts the **"KD-BuildProjectContext"** workflow by itself, which writes `docs/project-context/*.md` for the other agents (a chat named *Build project context: KD*). You can also run it by hand from **Workflows** (New story → any text, with that workflow). An API caller can skip it with `POST /api/projects/:id/setup` body `{"buildContext": false}`.

**Ticket scope (global rule, every project):** the built-in **Ticket scope** skill (`builtin-skills/ticket-scope/SKILL.md`, added to the Skills library on start, used by every agent of every project) makes the primary focus investigation based on the code, data fixes, and code changes only for actual bugs. New features and enhancements are not implemented unless the ticket explicitly says to implement them; otherwise the agents report and ask for confirmation (`Clarification-Needed`). The KD kit says the same in `CLAUDE.kit.md` rule 9 and in the triage and developer agents.

**Database: agents always use the local sandbox.** `KD/config/local-db.json` (git-ignored; template `config/local-db.example.json`) names the one database agents may use (`172.18.177.203` / `Kaushal_Darpan_Sandbox`). The server passes it to every agent as `ConnectionStrings__DbConnection` (ASP.NET Core uses it before `appsettings.json`, so `dotnet run` never reaches the Live DB that `appsettings.json` may point at) and as `SQLCMDSERVER` / `SQLCMDDBNAME` / `SQLCMDUSER` / `SQLCMDPASSWORD` for `sqlcmd`. A config naming a `*_Live` database is refused. `CLAUDE.kit.md` section 1a and the agents say the same, and `.claude/settings.json` denies `sqlcmd` against the Live servers. Copy `config/local-db.json` along with the workspace (it is not in git).

**Copying the server to another PC / Windows user:** copy `server-new/`, `claude-agents-kit/` and the workspace (`KD/`) side by side. `project.config.json` uses `"repoPath": "../KD"` (relative to `server-new/`), and a saved project path that no longer exists is switched to it on start. `data/master.key` is locked to the Windows user that made it: on another user/PC it is moved to `data/master.key.unreadable-*.bak` and a new key is made, so saved ticket credentials must be entered again and the webhook URL changes (the new one is printed and shown in the app).

## 4. Configure the project (in the app)

Open http://127.0.0.1:4427 → the project is picked automatically.

1. **Edit project → Git**: base branch (e.g. `develop`), "New branch per chat" or "Separate workspace per ticket", and **Open pull requests with** a GitHub / GitLab connection if you want the server to open PRs.
2. **Ticket source (optional)**: Settings (project) → Ticket connection → *Add connection* (Jira, Azure DevOps, GitHub, GitLab, Assembla, REST). With a source, a webhook that sends only `ticket_id` gets the full ticket (description + comments) fetched. Without one, send the text in the payload.
3. **PRs**: the **pr-teams-notify** agent pushes the fix branch and tries `gh pr create` / `az repos pr create`. If those are not signed in, it hands the PR title/body to the server, which opens it through the connection from step 1. Merging, approving, closing PRs and force-pushes are always blocked.
4. **Teams**: copy `config/teams-notify.example.json` → `config/teams-notify.json` in the workspace, set each developer's `webhook_url_env`, and set the variable for the user that runs the server, e.g.
   `setx TEAMS_WEBHOOK_DEVELOPER "https://…"` (new terminals only; restart `npm start`). The URL is never printed or committed.
5. **Masking**: copy `config/masking-rules.example.json` → `config/masking-rules.json` and list the selectors to blur on your screens.

## 5. The webhook

`POST http://127.0.0.1:4427/api/webhook/<token>` (or the token in an `X-Webhook-Token` header). Get the URL from the first-start log or **Edit project → Webhook → Copy**. **New token** in the same place invalidates the old URL.

### Payload

| Field | Meaning |
|---|---|
| `ticket_id` (or `key`, `ticket_number`, `number`, Jira `issue.key`, Azure DevOps `resource.workItemId`, GitHub `issue.number`, GitLab `object_attributes.iid`) | The ticket. Fetched from the ticket source when there is one. A ticket that already has an active chat is not started twice (you get that chat back, `"duplicate": true`) |
| `title`, `story` / `description` | Ticket text when there is no ticket source (or the fetch fails) |
| `wait` | `true` (or `?wait=1` on the URL): hold the request until the pipeline ends, stops for a person, or the time is up |
| `wait_timeout_sec` | Per-call wait limit (10 … `maxWaitSec`) |
| `workflow` | Another workflow of the project, e.g. `wf_kd_triage_investigate` |
| `action` | `develop` (default), `fix`, `plan` or `investigate` (`plan` / `investigate` run one read-only session, no workflow) |

### Examples

Git Bash:

```bash
URL="http://127.0.0.1:4427/api/webhook/<token>"
# start and return at once
curl -s -X POST "$URL" -H "Content-Type: application/json" \
  -d '{"ticket_id":"KDB-1234","title":"Export misses inactive employees","story":"On the Employee page …"}'
# start and wait up to 45 minutes for the result
curl -s -X POST "$URL?wait=1" -H "Content-Type: application/json" \
  -d '{"ticket_id":"KDB-1234","story":"…","wait_timeout_sec":2700}'
```

PowerShell:

```powershell
$url  = "http://127.0.0.1:4427/api/webhook/<token>"
$body = @{ ticket_id = "KDB-1234"; title = "Export misses inactive employees"; story = "On the Employee page …"; wait = $true } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri $url -ContentType "application/json" -Body $body -TimeoutSec 3600
```

### Response

Without `wait`: **202** at once.

```json
{
  "id": "20261122154742-10ee1b", "status": "running", "finished": false, "outcome": "In progress",
  "workflow": "KD-TicketToPR", "ticket": "KDB-1234",
  "halted": null, "needs": "", "note": "", "pullRequest": "", "stages": [],
  "links": { "chat": "http://127.0.0.1:4427/#/run/20261122154742-10ee1b", "status": "/api/webhook/{token}/runs/20261122154742-10ee1b" },
  "project": "KD workspace", "action": "develop"
}
```

With `wait`: the same object when the wait ends, plus `"wait"` (why it ended) and, once finished or stopped, `"report"` (the chat report as Markdown).

| `wait` | HTTP | Meaning |
|---|---|---|
| `done` | 200 | Finished (`status` `completed` / `failed` / `stopped`), or stopped on purpose: `halted.status` = `NEEDS_CLARIFICATION` (ticket-triage wrote the numbered questions), `NO_ACTION` or `BLOCKED` |
| `needs` | 200 | Waiting for a person: `needs` = `approval` (the Approval before the PR: click **Continue** in the chat) or `answer` (an agent asked a question) |
| `timeout` | 202 | Still running; poll the status URL |

`stages`: one entry per step with `name`, `status` and, for the tester, `verdict` (`APPROVED` / `CHANGES_REQUESTED`). `pullRequest`: the PR URL once opened.

**Status any time:** `GET /api/webhook/<token>/runs/<id>` returns the same object (only chats of this webhook's project).

### Limits and exposure

- At most 30 webhook chats per hour.
- The server listens on 127.0.0.1 only. For a cloud system (Jira, Azure DevOps service hooks) to reach it, start a webhook-only listener and put **only that port** behind a tunnel / reverse proxy:
  `$env:WEBHOOK_PORT=4428; $env:WEBHOOK_HOST="0.0.0.0"; npm start` → serves just `POST /api/webhook/<token>` and `GET /api/webhook/<token>/runs/<id>`. Never expose 4427.
- Long waits: proxies and tunnels often cut idle requests after 60–100 s. Behind one, call without `wait` and poll the status URL.

## 6. The KD flows (workflows the kit brings)

| Id | Name | Steps |
|---|---|---|
| `wf_kd_ticket_to_pr` | KD-TicketToPR (webhook default) | ticket-triage → code-investigator → code-developer → playwright-tester (Test-Fail → back to code-developer, max 2 loops) → **Approval** → pr-teams-notify |
| `wf_kd_triage_investigate` | KD-TriageAndInvestigate | ticket-triage → code-investigator (no branch, no fix, no PR) |
| `wf_kd_build_project_context` | KD-BuildProjectContext | project-context → db-mapper → `docs/project-context/*.md` + `docs/db-mapping.md` |

They are normal workflows: change them in **Workflows** (they are saved back into `<workspace>/.claude/workflows/`). Removing the Approval node lets PRs and Teams messages go out without a person, which the kit's rules (`CLAUDE.kit.md` §3) forbid; keep it unless your team decides otherwise.

**Human gates in a run**

- *Clarification*: ticket-triage sets `NEEDS-CLARIFICATION` and writes numbered questions (in `Tickets/<ID>/triage-report.md`, and as a ticket comment when **Post comments on tickets** is on) and the run stops with `NEEDS_CLARIFICATION`. When the ticket gets a reply, send the webhook again (or use ticket polling, which restarts on new comments).
- *Before the PR*: the chat waits at **Approval**; read the impact list and test report in the chat (Overview / Report), then click **Continue**.

What each agent writes into the workspace: `Tickets/<ID>/ticket.md` (status + history), `triage-report.md`, `investigation-report.md`, `fix-notes.md`, `impact-analysis.md`, `test-report.md`, `pr-link.md`; DB scripts in `DB/Changes/<ID>/`; masked screenshots in `artifacts/<ID>/before|after/`.

## 7. Changes made to `claude-agents-kit`

The kit was written on a Mac; it now works on Windows and inside this server. The agents' instructions are unchanged apart from these points:

- **Agent headers**: the kit's agents carry real models (sonnet / opus; "inherit" is not a model name for `claude --model`), plus `icon`, `can-edit`, `check` (playwright-tester is the PASS/FAIL check) and `order`.
- **Windows commands**: Git Bash vs PowerShell notes, `npx ng` instead of a global `ng`, `sqlcmd` named-instance quoting, Playwright browser install / Edge channel, background dev servers, Teams post with `mktemp` (bash) or `Invoke-WebRequest` (PowerShell) instead of `/tmp` and `/dev/null`, HTTP 202 accepted from Teams "Workflows" webhooks.
- **Server-friendly**: code-developer keeps a ticket branch the server already created; pr-teams-notify treats the workflow's Approval as the confirmation and can hand the PR to the server.
- **New files**: `CLAUDE.kit.md` (the guide; `CLAUDE.md` now imports it), `.claude/settings.json` (allow / deny list), `.claude/workflows/*.json` (the three workflows).

The server adds run-time rules for these agents (Handoff JSON fields, `PIPELINE_STATUS` lines, verdicts): see `lib/framework-agents.js` → `adapter()`. They are shown read-only in each agent's dialog.

## 8. Troubleshooting

| Symptom | Fix |
|---|---|
| `No project yet: set "repoPath"…` at start | Create `project.config.json` (step 3) and restart |
| Webhook answers 409 *Workflow … is not available* | Setup has not installed the kit yet (or failed): Dashboard → **Refresh project context**, or send `"workflow"` with an id from Workflows |
| Webhook 401 | Wrong / rotated token: copy the URL again |
| Agent log: *needs permission* for a command | It is not in the allow-list: add it to the workspace's `.claude/settings.json` (or run that chat with Full access) |
| `sqlcmd` not found | Install the SQL Server command line utilities and reopen the terminal that runs `npm start` |
| Playwright: browser not found | `npx playwright install chromium` in KDFE, or `channel: 'msedge'` in `playwright.config.ts` |
| PR not opened | Sign in `gh` / `az`, or set **Edit project → Git → Open pull requests with** a GitHub / GitLab connection |
| Teams: "not delivered" | The env var named in `config/teams-notify.json` is not set for the user running the server (`setx`, then restart) |
| Port 4427 in use | `$env:PORT=4437; npm start` |
