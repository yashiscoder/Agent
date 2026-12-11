# AGENTOVIX

Give Claude Code a user story, typed in, fetched from a ticket system (Assembla, Jira, GitHub, GitLab, Azure DevOps or any REST API) or pushed by a webhook. Watch it implement the story live, with token usage, and reply to it in the same chat.

## Run

```
cd server
npm start
```

Open http://127.0.0.1:4417. Requires Node 18+ and the `claude` CLI logged in on this machine. Run `npm install` once (only `playwright-core`, for marking screenshots and ticket evidence images; it uses the installed Microsoft Edge or Google Chrome, no browser download).

## The project (one per server)

This server works with **one project**: one repository (here the KD workspace) with its own agents and workflows (in its `.claude/` folder), ticket source and polling, webhook URL, PR watcher and usage.

- The project comes from `project.config.json` (`name`, `repoPath`, webhook options). On the first start the server creates it, runs project setup (claude-agents-kit) and prints the webhook URL. `PROJECT_NAME` / `PROJECT_REPO` override the file.
- **The project's sandbox database is set once, in `project.config.json` → `"database"`** (`server`, `database`, `user`, `password` or `passwordEnv`, `connectionString`, `denyServers`; see `project.config.example.json`). Edit it in the app under **Edit project → Sandbox database** (paste a connection string or fill the fields, **Test connection** runs `KD.DbReader test` with the values before you save), or in the file. From the app the password is stored encrypted (`enc:v1:…`, the same key as the ticket credentials) and never sent back to the browser; a saved connection string keeps its options but its password is stored apart (`Password=<password>`).
- **Test login** for the playwright-tester sits in the same file, `"testLogin"` (one `user` + `password`), edited under **Edit project → Sandbox database → Test login**. The password is stored encrypted; agents get `KD_TEST_USER` / `KD_TEST_PASSWORD` as environment variables only. Left empty, the tester reads `USP_SSOLogin` and takes a matching user from the sandbox database with `KD.DbReader query … --secret-out .kd-stack/test-login.json` (git-ignored; the tool prints only column names and the row count).
- **KDBE + KDFE per ticket:** before a playwright-tester turn the server runs the workspace's `node tools/kd-stack.js start`: KDBE with `dotnet run` on the sandbox database, KDFE built with `ng build` and served with its `assets/appsettings.enc.json` pointing at that KDBE (free ports, 5230 / 4200 preferred). The tester gets `KD_APP_URL` / `KD_API_URL`. The stack stops when the tester stage ends, when the run stops, fails or completes, and when the server shuts down. There is no manual-test pause: a tester that cannot run the app ends with `BLOCKED` and the reason.
- **The sandbox database:** every agent gets it as `ConnectionStrings__DbConnection`, which `KD.DbReader` (checking: triage, investigator, developer) and KDBE (testing: the playwright-tester's `dotnet run`) both read first, so checking and testing always use the same connection string, never KDBE's `appsettings.json`. The file is read again for every agent turn: no restart after an edit. A `*_Live` database or a denied server is refused. The workspace's `config/local-db.json` is only the fallback for plain `claude` sessions; the run log warns when it points somewhere else. With no database set, a run says so once and the playwright-tester stops with BLOCKED.
- A second project cannot be added (`POST /api/projects` answers 409 once the project exists), and the project cannot be deleted from the app. To point the server at another repository, edit the project (or `project.config.json`) instead.
- A `settings.json` from the multi-project edition keeps only its first project.
- There is no "All projects" level: every page (Dashboard, Overview, Chats, Tickets, Live agents, Deploy, Agents, Skills, Workflows, Memory, Usage) shows the project. The **Dashboard** is the project's card and all of its settings (defaults, ticket source, webhook, setup, knowledge, ticket polling, PR watcher). **Settings** holds the application settings.
- Chats always run in the project folder, or in a sub-folder of it (`#/new?path=<sub-folder>`). Folders outside the project are refused.
- **Safety:** Claude can't get write access to a whole drive (`C:\`), the Windows / Program Files / ProgramData folders, or your whole user folder. Planning and Investigation (read-only) are allowed there.

### From Explorer or any terminal

`tools/` has an optional Windows integration (current user only, no admin needed). It works for the project folder and its sub-folders.

| Script | What it does |
|---|---|
| `tools/install-explorer-menu.ps1` | Adds **Ask Claude here** to the right-click menu of folders and folder backgrounds (Windows 11: under *Show more options*). `-AddToPath` also lets you type `claude-here` in any terminal. |
| `tools/claude-here.cmd [folder]` | Opens the app on New story, ready to work in that folder (default: the current folder). Starts the server first if it isn't running. |
| `tools/uninstall-explorer-menu.ps1` | Removes the menu and the PATH entry. |

Install: `powershell -ExecutionPolicy Bypass -File tools\install-explorer-menu.ps1 -AddToPath`. The menu opens `http://127.0.0.1:<port>/#/new?path=<folder>`; set `CC_PORT` if you changed `PORT`.

## Project setup (framework skills + tech stack, with parallel agents)

### Fast setup (default since setup flow v2)

```
📦 Installer (no Claude)  →  📝 /ai-context-update   (one Claude session, the framework's own command, as it is)
   skipped when this           skipped when no product code changed since the last audited commit
   framework version is        and all 8 context files pass the checks
   already installed
```

- **Installer** writes `ai-instructions/.framework.json` into the project (framework version + a fingerprint of every installed file; commit it). The next install copies nothing when the version matches; otherwise it adds missing files, updates files nobody changed, **keeps files edited in the project** (or with uncommitted git changes), removes files the framework no longer has, and compares text files ignoring CRLF/LF. The server's own token-optimizer skill is no longer added by setup.
- **Context run**: the prompt is exactly `/ai-context-update` (`--full` in Full mode). The server adds, as appended system text: a **repo map** it builds itself in milliseconds (folders, manifests with dependencies and scripts, CI/infra and config file names, git history of the project folder), the project knowledge, and what the project had before. Reads of dependency/build folders (`node_modules`, `bin`, `obj`, `dist`, …) are blocked. Model: **Context model** in the setup flow (default `sonnet`; empty = the project's model). The skill itself writes the baseline and telemetry; the server then checks all 8 files and the baseline.
- **Chats** of a project get a short summary of its real `ai-instructions/project-context/CODEBASE_CONTEXT.md` (AI Quick Reference / Overview first, about 3.5 KB) in the first prompt, so Claude does not spend turns opening it. Workflow-mode chats are left to the framework skill.
- **Project cards** show *Framework up to date ✓* or *Framework update available*.
- The older team layout (Scouts, parallel Writers, Context Checker) below is still available: turn the scouts on, pick 2–8 chunks, or tick the Checker. Setup flows saved before v2 are replaced by the new defaults.

### Team layout (optional)

When you create a project, **Set up now** is ticked by default. You can also click **⚙ Run setup** or **↻ Re-run setup** on a project card. Setup opens as its own chat, with a loading banner, the live agent tree and per-agent logs:

```
Phase 1, in parallel                             Phase 2, in parallel (/ai-context-update in chunks)   Phase 3
📦 Installer (copies the framework, no Claude) ─┐  📝 Writer: CODEBASE_CONTEXT + ENTRY_POINTS ─┐
🧩 Stack Scout          (read-only)            │  📝 Writer: ARCHITECTURE + WORKFLOW         │
🗄 Data Scout           (read-only)            ├─▶ 📝 Writer: DEVELOPMENT + CONFIGURATION    ├─▶ ✅ Context Checker
🧰 Build & Test Scout   (read-only)            │  📝 Writer: DATABASE + OPERATIONS          ─┘   (cross-file check, baseline,
🏛 Architecture Scout   (read-only)           ─┘  (each writer owns different files)               telemetry, full report)
```

**Setup flow (per project).** Settings → *Project setup flow (default)* sets what every setup runs; Edit project → *Project setup* can give a project its own: the Installer on/off, which scouts run, whether the context is written, the **chunks** (1, 2, 4 or 8 parallel writers: 8, 4, 2 or 1 file each), the **mode** (*Full audit every time*, or *Auto*: the skill runs incrementally when a usable audit baseline exists), a **pause for your OK** after the scan (review the tech stack before anything is written), and the final **Context Checker**.

**The context is written by the framework's own `/ai-context-update` skill**, split into chunks (the skill's Full Audit itself says to audit files in parallel, one group per sub-agent). The server records the commit to audit against once (the skill's Step 1.5), so every writer and the checker use the same one. Each writer runs the skill's Steps 1-4 for its own files only; telemetry (Step 0) and the baseline (Step 5) are written once by the Context Checker, which also fixes facts duplicated across chunks.

**Strict checks (the server, not the agents, decides "done").**
- After each writer: each of its files must exist, have the schema header (`Last Updated`, `Verified at commit`, `Status: Active`), at least 2 sections and real content, no read-it-later placeholders (`TBD`, `(check …)`, `(see source)`), and nothing that looks like a secret. A writer that fails is marked failed; **Retry** re-runs only that writer and gives it the list of problems.
- After all writers: any file changed outside `ai-instructions/project-context/` (and `.telemetry/`, `.ai-backup/`) is reported, and the confidence is capped at 60%.
- After the checker: all 8 files again, plus `.context-audit.json` must parse and record the audited commit.

**Confidence.** Every agent (and every single-session chat) ends with `CONFIDENCE: NN% — reason` and `Not verified: …`. A chat's confidence is its weakest agent's score, capped when a check still fails (40%), problems are left open (50%), an agent failed (30%), or an agent gave no score (80%). It shows as a 🎯 badge on the chat (hover for reasons and what was not verified), as a note at the end, and in the Report. For setup, the Context Checker's score says how ready the project is for tasks.

- **Installer** follows the framework's own onboarding rules (`skills/ai-instructions/README.md`). It copies `ai-instructions/`, `.claude/skills`, `.github/skills`, `.agents/skills`, `AGENTS.md`, the telemetry and token-usage scripts, and the empty output folders. It never copies another team's logs, artifacts, audit baseline or cost config.
- **Framework files are always brought up to date:**
  - Files missing in the project are added. Identical files are left alone.
  - Files that differ are **updated to the framework version** (local edits to copied framework skills are replaced). The token-optimizer skill is updated the same way. The project's old versions are first backed up to `.ai-backup/setup-<run id>/` (git-ignored), and the Context Writers carry their project-specific rules into the project context.
  - The project's own skills (names not in the framework) are never touched.
  - `.claude/settings.json` permissions are merged.
  - `CLAUDE.md` gets the `@ai-instructions/CLAUDE.main.md` line appended.
  - Missing `.gitignore` entries are added.
  - Running setup again refreshes the framework files and the project context; the project's own skills and code are left alone.
- **Scouts** each cover one area and end with a JSON tech list. The server merges these into one de-duplicated **tech stack**, grouped by category with versions and evidence. It's shown in the chat's **Tech stack** tab and as colour-coded badges (one colour per category) on the project card.
- The **Architecture Scout** also writes a **profile** of what the software is: a one-line summary, purpose, app type, business domain, who uses it, key features and modules. The project card shows the summary with type/domain badges, users and features; **Details** on the card opens the full profile with the whole tech stack by category. If the profile is wrong, add Project knowledge and re-run setup. Projects set up before this feature get a profile on their next setup.
- **Context writers** run `/ai-context-update` for their chunk and (re)write the 8 `ai-instructions/project-context/*.md` files following `context-schema.md`. They are prefilled with what the project had before: the existing context files, the project's own agent instructions (`CLAUDE.md`, `.cursorrules`, `CONTRIBUTING.md`, …), the backed-up old framework files, the last 30 tasks of the project, and the agents' learned lessons (agent memory). Task text is masked for emails, phone numbers and secrets first. Facts the code can't show are marked `UNVERIFIABLE`.
- Retry, Stop all, replying to an agent, and clicking an agent to filter the log all work as in the multi-agent flow.
- Framework source: `FRAMEWORK_DIR` env var (default `../ai-framework`, next to `server/`; `../skills` is still found if that is the folder name).

## Pages

Every page is in the **left rail** (like a SQL editor): New story, Tickets, Live agents · Workflows, Skills, Memory, Deploy · Projects, Usage, Settings at the bottom. The chats list sits next to it; the top bar shows the page name and totals. On small screens the rail shows icons only and ☰ opens the chats.

| Page | What it does |
|---|---|
| **Projects** | See above. |
| **New story** | Story text (with a template button), then **project**. The project fills in the repo path, mode, permissions and model, and you can change any of them for this one chat. Start now, or save as *pending*. |
| **Chat** (click one in the sidebar) | Live log of Claude's messages (rendered Markdown), tool calls with expandable results, and errors. The header shows live tokens (input / output / cache read / cache write), cost, turns and Claude time. Reply box with quick replies, and the permission mode can change per reply. **Changes** tab: git diff of the repo. **Story** tab: the original text. Stop, Start (pending chats), Delete. |
| **Tickets** | Pick a project. Its ticket source is used. **Fetch tickets** with that system's filters (open / all / closed), filter the loaded rows, page through them (page numbers, offsets or Jira's page tokens). **Implement** opens a dialog (repo, mode, permissions, extra notes, all prefilled from the project) and starts a chat in that project. A ticket with an active chat in the same project links to it and is not started twice. |
| **Token usage** | Totals for the selected project (or all), a **by-project** table comparing every project, and per-chat and per-agent tables. |
| **Settings** | **Ticket connections** (add / edit / test / delete) and multi-agent defaults. |

The sidebar has search and status filters. You get a desktop notification (or a toast) when Claude finishes or fails.

## Ticket systems and authentication

In **Settings → Ticket connections**, add one connection per ticket system you use (as many as you like, even several of the same kind). Then, on each project, pick a connection and its scope.

| Ticket system | Scope on the project | Auth methods (default first) | Notes |
|---|---|---|---|
| Assembla | Space | API key + secret, bearer | Key/secret: Assembla profile → API applications & sessions |
| Jira | Project key (e.g. `PROJ`) | Basic, bearer, OAuth 2.0, custom header | **Cloud**: Basic with your email + an API token; uses `/rest/api/3/search/jql` with page tokens. **Server / Data Center**: bearer with a personal access token; uses `/rest/api/2/search` |
| GitHub Issues | `owner/repo` | Bearer (PAT), none, custom header | Pull requests are filtered out. Enterprise: base URL `https://<host>/api/v3` |
| GitLab Issues | `group/project` or ID | Custom header (`PRIVATE-TOKEN`), bearer, OAuth 2.0, none | Self-hosted: your GitLab URL |
| Azure DevOps Boards | Project name | Basic (empty user + PAT), bearer, OAuth 2.0 | Base URL includes the organization: `https://dev.azure.com/<org>` |
| Other (generic REST) | Anything (`{scope}`) | None, bearer, basic, API key + secret, custom header, query token, OAuth 2.0, login request | You give the list/ticket paths (`{scope}` `{filter}` `{page}` `{id}`) and the field names (dotted paths, e.g. `data.items`, `fields.title`) |

**Auth methods:**
- **API key + secret:** two headers. You can rename them.
- **Bearer token / PAT.**
- **Basic:** username + password or API token.
- **Custom header:** any name + value.
- **Token in the query string.**
- **OAuth 2.0 client credentials:** the token URL, client ID and secret are exchanged for a token, which is cached until shortly before it expires.
- **Login request (token from the login response):** for APIs that hand out a token at a login endpoint, such as the KD SSO API. The server POSTs a JSON body to the **Login URL**, reads the token from the response, and sends it on every call. Fields:
  - **Login URL**, **User name / SSO ID**, **Password** (encrypted, never sent to the browser).
  - **Login JSON body**: default `{"UserName":"{{username}}","Password":"{{password}}","DepartmentID":0}`; `{{username}}` / `{{password}}` are filled in JSON-escaped.
  - **Extra login headers** (optional): `Name: value` pairs separated by `;`, e.g. `x-frontend-url: https://kdhte.rajasthan.gov.in/login; Referer: https://kdhte.rajasthan.gov.in/`. Host, Content-Type, Content-Length and Cookie cannot be set.
  - **Where the token is**: `header:<name>` or `json:<path>` (dot path, case-insensitive), several comma-separated and tried in order. Default `header:x-authtoken` (what the KD API returns). A leading `Bearer ` in the value is removed.
  - **Send the token in header** (default `Authorization`) with **Token prefix** (default `Bearer`; `none` sends the token alone).
  - **Reuse the token for (minutes)**: the token is cached per connection until its JWT `exp` (or this many minutes, default 30) and fetched again after a 401/403.
  - A login that answers 200 without a token (the KD API does this for wrong credentials) is reported as a 401 with the API's message.

  KD example: Login URL `https://kdhteapi.rajasthan.gov.in/Api/api/SSO/Login`, your SSO ID and password, extra header `x-frontend-url: https://kdhte.rajasthan.gov.in/login`, the other fields as they are.

**Safety rules:**
- Secrets live only in `server/data/settings.json` and are shown in the UI as "saved". Leave a secret blank when editing to keep it.
- Base URLs must be https (plain http only for `localhost`).
- Requests never follow redirects or leave the configured base URL, even through the generic path templates.
- Header names and values are validated.

**Save & test** saves the connection and lists the spaces / projects / repos the account can see. The project dialog then suggests them.

**Upgrading:** an old global Assembla key/secret becomes an "Assembla" connection, and each project's old Assembla space becomes its scope.

### Company certificates ("unable to get local issuer certificate")

Ticket requests trust:
- Node's CA list.
- **The Windows certificate store** (Root and intermediate CAs, user and machine; read at startup).
- `NODE_EXTRA_CA_CERTS`.
- A **custom CA pasted on the connection**.

So company Jira or Azure DevOps servers and HTTPS-inspecting proxies (Zscaler and similar) work like they do in the browser.

If a test still fails with a certificate error:
1. Open Settings → Ticket connections → the connection → **Certificate**.
2. Paste or load your company's root CA. In the browser: padlock → certificate → top *root* certificate → export as Base-64 .cer.
3. Save & test.

If you instead installed the CA in Windows, click **Reload Windows certificates**.

Certificate checking is never switched off. A pasted CA applies only to that connection. Private keys are rejected, and redirects are refused so credentials never follow them.

## Several tickets at once

On the **Tickets** page, tick the tickets you want (or the header box for the whole page; the selection is kept across pages of the same project, up to 20), then click **Start N tickets →** in the bar at the bottom.

- **Every ticket gets its own chat** with its own agent, so you can follow, reply to or stop each one separately. In **Multi-agent flow** mode each ticket's chat runs its own sub-agent team (planner → developers → tester ‖ reviewer ‖ security).
- One action (Development, Bug fix, Planning, Investigation), mode, permissions and optional extra notes apply to all of them. Planning and Investigation stay read-only.
- **Tickets worked on at the same time** (1–5): the rest wait in a queue and start as soon as one finishes. The dialog shows how many Claude agents that means at most. The tickets share one folder, so pick 1 at a time if they may change the same files.
- Tickets that already have a queued or working chat are skipped (also against a single **Implement**); tickets that can't be loaded are reported.
- **Live agents** shows each batch: a progress bar, working / queued / done / failed counts, one chip per ticket linking to its chat, and **Pause queue**, **Resume** and **Stop all** (stops the working chats and pauses the queue; queued ones stay pending). Batch chats are tagged "Batch 2/5" in the sidebar.
- The queue survives a restart: pending chats of a batch that isn't paused start again when the app starts. Batch settings are kept in `data/batches.json` (ids only, no ticket content).

API: `POST /api/tickets/run-batch` with `{projectId, ticketIds[], action, mode, permissionMode, flow, maxParallel, extra, repoPath}` returns `{batch, created, skipped, failed}`. `GET /api/batches`, `POST /api/batches/:id/pause|resume|stop`.

## Security: how secrets are stored

Secrets are the ticket-system credentials (API keys and secrets, tokens, passwords, header and query values, OAuth client secrets) and the project webhook tokens.

| Where | How it's protected |
|---|---|
| On disk (`data/settings.json`) | Each secret is encrypted with **AES-256-GCM** (random IV, authenticated), stored as `enc:v1:…`. Non-secret settings stay readable. Writes are atomic (temp file + rename). |
| Master key (`data/master.key`) | **Windows:** protected with **DPAPI** for your Windows user, so another account or a copy on another machine can't use it. **macOS:** login Keychain. **Linux:** owner-only file (a warning is shown). Or set `CC_MASTER_KEY` (32 random bytes, base64) from a secrets manager. |
| Folder permissions | `data/` and `runs/` (chat logs can contain ticket text and code) are limited to your Windows user and SYSTEM. |
| Browser | `/api/config` never contains a secret: credentials show as "saved", webhook tokens as `••••last4`. A project's webhook URL is revealed only when you click **Copy** (same-origin POST). |
| Network | Listens on 127.0.0.1 only. The Host header is checked to block DNS rebinding. Writes must be same-origin. Strict Content-Security-Policy, `X-Frame-Options: DENY`, `nosniff`, `no-referrer`, and `Cache-Control: no-store` on the API. |

**Upgrading:** plaintext secrets from older versions are encrypted on the first start. The old copy in `data/settings.before-projects.json` is scrubbed. **Settings → Security** shows the encryption status and any warnings.

**Recovery:**
- If `master.key` is lost, or the settings are moved to another Windows user, encrypted values can't be read. The app says which ones, and you enter them again. Webhook tokens that can't be read are replaced with new ones.
- A `settings.json` that can't be read stops the server instead of being overwritten.
- A corrupt `settings.json` is copied to `settings.corrupt-<time>.json` before defaults are used.
- Back up `data/` together with your Windows profile, or use `CC_MASTER_KEY`.

## Webhook

Each project has its own URL, like `http://127.0.0.1:4417/api/webhook/<token>`. Open the project's **Edit** dialog, or use **Copy webhook** on its card. The token decides which project, repo and ticket source the chat goes to. POST JSON or form data to it:

```json
{ "ticket_id": "PROJ-12" }
```

The ticket ID can also arrive as `ticket_number`, `key` or `number`, or in the native webhook payloads of Jira (`issue.key`), GitHub (`issue.number`), GitLab (`object_attributes.iid`) and Azure DevOps (`resource.workItemId`). The full ticket is fetched from the project's ticket source. Without a ticket source, send `title` and `story` (or `description`) instead. The token can also go in an `X-Webhook-Token` header.

- Webhook chats are **pending** until you click Start, unless the project has auto-start on. They use the project's webhook mode and permissions (default `plan`) and the project's repo.
- A ticket that already has a pending or running chat in the same project is not queued again. There is a limit of 30 webhook chats per hour.
- **New token** (in the project's Edit dialog) invalidates that project's old URL.
- The main server listens on 127.0.0.1 only. For a cloud service like Assembla to reach the webhook, start with `WEBHOOK_PORT=4418` (PowerShell: `$env:WEBHOOK_PORT=4418; $env:WEBHOOK_HOST="0.0.0.0"; npm start`). This opens a second listener that serves **only** the webhook, which you can expose through a tunnel. Never expose port 4417.

## Actions: what Claude should do

Every chat has an **action**. Pick it on New story and in the ticket dialog. For webhooks, set it per project under **Edit project → Webhook → "When a webhook arrives, the agent should…"**.

| Action | What Claude does | Changes code? |
|---|---|---|
| **Development** (default) | Implements the story, runs the build and tests, summarises | Yes, with the chosen mode and permissions |
| **Bug fix** | Reproduces the bug, finds and explains the root cause, makes the smallest safe fix, adds a regression test, runs the tests. In a multi-agent flow, every agent is told it's a bug fix. | Yes |
| **Planning** | Writes an implementation plan: understanding, acceptance criteria, affected areas, sized tasks, test plan, risks | **No.** Always one session in read-only `plan` mode |
| **Investigation** | Reports on a question or issue: code paths with file:line references, evidence, root cause or ranked hypotheses, classification (bug, config, missing feature, expected behaviour), next step | **No.** Always read-only |

A webhook payload can ask for a different action with `"action": "fix" | "plan" | "investigate" | "develop"`. Any other value, like GitHub's `"action": "opened"`, is ignored and the project's setting is used. The chat list and header show a badge for every action except Development.

## Ticket polling (replaces Schedules)

**Projects → Settings → Ticket settings** checks the project's ticket source every **30 seconds** (15–3600, configurable) and starts a chat for every new matching ticket, **in parallel**: at most *Tickets at the same time* (1–5) work at once, the rest wait as pending chats and start when one finishes. Each project has its own polling settings (Projects page → a project's **Settings** → Ticket settings), and its own **Pull request watcher** (same place): it follows the PRs that project's chats open until they are merged or closed, and can move the ticket (e.g. to Done after merge) and comment on it.

| Setting | Meaning |
|---|---|
| Status | e.g. `To Do, Selected for Development`. Empty = any status that is not Done |
| Issue type | e.g. `Bug, Story`. Empty = any |
| Assignee | an account ID / username, `currentUser()` or `unassigned`. Empty = anyone |
| Labels | e.g. `ai` (any of them). Empty = any |
| Only new tickets | tickets that already match when polling is switched on (or the filters change) are recorded and never started; only tickets that appear afterwards are |
| What should Claude do | Development, Bug fix, Planning or Investigation (the last two stay read-only) |

- Filters go into Jira's own query (JQL), shown under the settings. Values may not contain quotes or backslashes. Other ticket systems poll their open tickets (filters are Jira-only).
- A ticket is never started twice by polling, nor while it has an open chat. Chats use the project's mode, permissions and model and show a ticket badge.
- **Poll now** checks immediately. The settings card shows the last/next check, matches, started, working/queued, errors and the recent polled chats.
- Pending polled chats continue after a restart. API: `GET /api/polling`, `PUT /api/polling`, `POST /api/polling/run`.

## Project knowledge

**Edit project → Project knowledge** (or **Knowledge** on the project card) holds what the code can't tell Claude: what the application is for, who uses it, business rules, domain terms, what must never break, conventions and environments. **Insert template** gives a starting structure. The limit is 12,000 characters.

- The notes are added to **every prompt** for that project: direct and workflow chats, every agent in a multi-agent flow, and project setup. Setup scouts use the notes to understand the purpose of the project, and context writers copy the business facts into `project-context`.
- Claude is told to treat the notes as authoritative and to point out where the code contradicts them.
- Edits apply to the next prompt. A running session keeps what it already received.
- The project card shows "Project knowledge ✓", or a dashed "No project knowledge" reminder.

## Agent team (from "AGENTOVIX - Agents")

Nine agents are defined in `ai-framework/.claude/agents/*.md` (the role definitions as written, plus a header with model, icon, whether the agent may change files, and whether it is a PASS/FAIL check). They show up on the Workflows page under the framework agents (badge **team**), are installed into every project by setup (`.claude/agents`, so Claude Code can also use them as subagents), and are wired as the workflow **Agent team: ticket to pull request**:

```
TaskPilot → TaskArchitect → DevOrchestrator + ScenarioForge → ReviewHawk ‖ AutoSentinel ‖ QualityScout → GitPilot
                                 ▲                                   │ CHANGES_REQUESTED (up to 3 fix loops)
                                 └───────────────────────────────────┘
```

| Agent | Model | Does |
|---|---|---|
| 📨 TaskPilot | sonnet | Reads the ticket and its whole discussion, finds the last pending request; asks on the ticket when information is missing |
| 🗺 TaskArchitect | opus | Execution plan (READY / NEEDS_CLARIFICATION / BLOCKED / REPLAN_REQUIRED / NO_ACTION) |
| 🛠 DevOrchestrator | opus | Implements, may delegate to subagents, fixes every blocking finding |
| 📝 ScenarioForge | sonnet | Manual test cases mapped to acceptance criteria (read-only) |
| 🦅 ReviewHawk | opus | Independent review; CHANGES_REQUESTED sends the work back to DevOrchestrator |
| 🤖 AutoSentinel | sonnet | Automated tests with the existing framework, evidence, defect reports |
| 🔍 QualityScout | sonnet | Manual test execution with screenshots (needs a runnable app) |
| 🔀 GitPilot | sonnet | Branch, commit, push, PR. The server blocks `gh pr merge/close/review`, `gh api`, force-push, branch delete, `git merge/rebase/reset --hard` |

- **Tickets with their discussion:** Jira comments (newest 30) are part of the ticket text the agents get.
- **Clarification:** TaskPilot / TaskArchitect may write `<ticket-comment>…</ticket-comment>` and `PIPELINE_STATUS: NEEDS_CLARIFICATION`. The pipeline stops; with **Post comments on tickets** on (Projects → Settings → Ticket settings, off by default) the question is posted on the Jira ticket, and polling starts the pipeline again when the ticket gets a new comment. With it off, the question is shown in the chat.
- **Ticket polling** uses this workflow by default (**Run each ticket with**); pick "The project's own mode" to go back to single sessions.
- **Workflows page:** the **Agent team** list (left) and the **Agents** section of the + step picker show these nine agents (the old built-in Planner / Developer / Tester / Reviewer / Security and the one-per-skill framework agents are no longer offered; existing workflows that use them still run). Click a team agent to see its **complete instructions** and pick its **Model**; **Save agent** writes ai-framework/.claude/agents/<name>.md (projects get it on their next setup). Your own agents (+ New agent) also have a model picker and up to 20,000 characters of instructions.
- **The team learns:** each team agent keeps its own memory per project, like the built-in agents. When ReviewHawk or a testing agent sends work back, DevOrchestrator saves the lesson ("Developer lesson: …" lines, else the reason); every agent can also note 1 to 3 lessons at the end of its task. The best lessons go into its prompt next time. See, edit, pin or delete them on the **Memory** page (the team is listed first).
- AutoSentinel has no git or CI/CD duties: git and gh commands are blocked for it; GitPilot owns git.
- Change an agent's role, model or permissions by editing its file in `ai-framework/.claude/agents`; it is picked up within 10 seconds (projects get it on the next setup). Agents that do not apply to a change (e.g. QualityScout when there is no runnable UI) report NOT_APPLICABLE and approve.

## Pull requests, marked screenshots and ticket evidence

**Pull requests (no gh CLI needed):** GitPilot creates the branch, commits and pushes, and puts the PR title and description in its handoff. The **server** then opens the pull request (or reuses the open one for that branch) through the API of a GitHub or GitLab connection, shows the link in the chat and, with "Post comments on tickets" on, comments it on the work item. It never merges, approves or closes. Set up once:
1. **Settings → Ticket connections → Add connection:** GitHub (base URL `https://api.github.com`, Enterprise: `https://<host>/api/v3`) with a fine-grained token that has **Pull requests: Read and write** (and Contents: Read) on the repository; or GitLab with a token that has `api`.
2. **Edit project → Git → Open pull requests with:** pick that connection, Save git settings.
The PR description lists the work item, the latest verdict of ReviewHawk / AutoSentinel / QualityScout, and the evidence.

**Marked screenshots:** testing agents keep the original and save `<name>-marked.png` with a red box, number, arrow and note: `node <server>/tools/annotate.js --in shot.png --out shot-marked.png --box x,y,w,h --note "…"`.
Notes are placed beside the element so they hide as little as possible; the original is never changed.

**Evidence images for end users:** testing agents mark EVERY screenshot (green box = what was verified, red box = a defect, each with a note: `annotate.js --ok/--box`) and list them in their handoff (`"screenshots": [{file, test_case, result, caption}]`). The server then adds a header above each image (work item, test case, PASSED / FAILED / BLOCKED badge, caption, agent, time, test org) and saves it as `<name>-evidence.png`; those are what the ticket and the chat report show (a marked copy replaces its plain original). The original screenshot is never changed.

**Evidence on the ticket:** with **Projects → Settings → Ticket settings → Attach screenshots to tickets** on, the screenshots of QualityScout, AutoSentinel and the Tester (originals and marked copies) are attached to the Jira ticket with a comment that lists each file and the agent's verdict.

**Ticket comments in each platform's own format:** agents write Markdown; the server converts it: Jira Cloud → Atlassian Document Format (real headings, bold, code, lists, tables, links), Jira Server / Data Center → wiki markup, Azure DevOps → HTML, GitHub / GitLab / Assembla → Markdown. Comments are short and structured (a heading per step, bold labels, a results table at the end); each team agent writes a `ticket_summary` for stakeholders in its handoff, used instead of its full report (which stays in the chat).

**Ticket status on the board:** with **Projects → Settings → Ticket settings → Update the ticket status** on, the ticket moves as the pipeline runs (each move with a comment when "Post comments on tickets" is on). Defaults match a board with In Progress / Dev Complete / Test in Progress / PR Generated / Done:

| Step | Status |
|---|---|
| Pipeline starts | In Progress |
| DevOrchestrator (or Developer) done, also after each fix loop | Dev Complete |
| Review and testing start | Test in Progress |
| Pull request opened | PR Generated |
| Pipeline finished | (empty: not changed; set **Done** if you want that) |

The server uses a transition the Jira workflow offers from the current status into the named status; when there is none, the chat says which statuses are reachable. **Load statuses from Jira** suggests the project's status names. A pipeline that stops for clarification keeps its status.

**One branch per work item, always from the base branch:** with Edit project → Git → Base branch (e.g. `main`) and "New branch per chat", every ticket starts on its own branch created from origin/<base>, so work items never build on each other. Untracked files (test results, evidence folders) no longer block this; only uncommitted changes to tracked files do (the chat says so). GitPilot is told the base branch and never stacks branches, the server always opens the PR into the project's base branch, and the chat warns when a branch still carries commits of other work items.

**Parallel tickets: separate workspaces** (Edit project → Git → Separate workspace per ticket, on by default)
- Every ticket works in its own folder `<project>-tickets/<KEY>` (a git worktree) on its own branch `feature/<KEY>`, created from the freshly fetched origin/<base>: parallel tickets never share files, and your project folder is never touched. node_modules is linked (no install). Big repositories (more files than "Partial checkout above") get a partial checkout: root files and always-included folders first, TaskArchitect's planned folders (`affected_paths`) after planning, more on demand with `git sparse-checkout add <folder>`.
- Before GitPilot the branch is synced with main again (a conflict goes back to DevOrchestrator, then the tests run again). After the push the workspace is removed (or kept for N days); a failed or stopped ticket keeps it, and the next run continues there.

**After the fact:** in a chat, click GitPilot → **🔀 Open pull request**, or a testing agent → **📎 Attach screenshots to ticket** (e.g. for chats that ran before this was set up).

## Agent models

When you create or edit an agent (Workflows → **+ New agent**) the **Model** list shows the available models: Opus, Sonnet and Haiku (latest), and pinned versions. "Chat’s model" keeps the project’s / chat’s model. The agent card shows its model, and in a chat, clicking an agent shows its details: model, effort, permissions, access, skills, attempt, start time, tokens (with input / output / cache split), cost, confidence and changed files.

## Modes and permissions

| Mode | What Claude is asked to do |
|---|---|
| Direct implementation | Explore, implement, run build/tests, summarise |
| Story-to-Code workflow | Runs `/ai-story-to-code-generate <story>`. The repo must contain the `ai-*` skills in `.claude/skills/`. The workflow stops at approval gates, so answer them with the reply box. |
| Multi-agent flow | A team of agents, each its own Claude session (see below) |

Permissions (safest first). The names in the UI are plain words; the API still takes Claude Code's values:

| In the UI | API value | What Claude may do |
|---|---|---|
| Read-only: plan only | `plan` | Read the code and propose a plan. Nothing changes. |
| Ask first: refuse risky actions | `default` | Anything needing approval is refused (background chats cannot ask). |
| Edit files: auto-approve edits | `acceptEdits` | Edit files; shell commands not allowed in the repo's `.claude/settings.json` are refused. |
| Full access: no prompts | `bypassPermissions` | Any command, without asking. Sandbox or throwaway branch only. |
| ⚡ Turbo: full access + autopilot | `turbo` | Full access, plus autopilot (below). |

**⚡ Turbo** runs Claude with `bypassPermissions` and keeps the chat moving without you:
- approval pauses ("Pause for my approval", Approval steps) are skipped;
- when Claude or an agent asks a question, it is told to pick the recommended option, state the assumption and continue (up to 3 times per chat or agent, until you reply yourself);
- an agent that fails is retried once automatically.

What Turbo does **not** change: read-only agents (Planner, Reviewer, Security, read-only custom agents) stay read-only, and a deployment set to *ask before deploying* still waits for your OK. Choosing Turbo or Full access asks for a confirmation, and the choice is shown in red.

## Multi-agent flow (parallel agent tree)

Phases run in order, and **the agents inside a phase run at the same time**:

```
🧭 Planner ──┬─ 🛠 Developer · task 1 ─┐                       ┌─ 🧪 Tester ───┐
             ├─ 🛠 Developer · task 2 ─┼─▶ merge ─(conflict?)─▶ ├─ 🔍 Reviewer ─┼─▶ ✔ complete
             └─ 🛠 Developer · task 3 ─┘    🔗 Integrator       └─ 🛡 Security ─┘
                         ▲                                              │ FAIL / CHANGES_REQUESTED
                         └──────────── 🛠 Developer (fix loop) ◀────────┘
```

| Agent | Runs | Permissions | Output |
|---|---|---|---|
| 🧭 Planner | alone | read-only | Plan, plus a JSON list of independent sub-tasks (up to *Parallel developers*) |
| 🛠 Developer | **in parallel**, one per sub-task, each in its own **git worktree** | the chat's mode | The change, plus a per-file summary |
| 🔗 Integrator | only if parallel patches conflict | the chat's mode | Resolves conflicts in the integration worktree |
| 🧪 Tester | **in parallel** with the reviewers | the chat's mode | `TEST RESULT: PASS` or `TEST RESULT: FAIL` |
| 🔍 Reviewer | **in parallel** | read-only | `VERDICT: APPROVED` or `VERDICT: CHANGES_REQUESTED` |
| 🛡 Security | **in parallel** (optional) | read-only | `VERDICT: APPROVED` or `VERDICT: CHANGES_REQUESTED` |

How the parallel developers stay safe:
1. Each Developer gets a **detached git worktree** at `HEAD` (`server/worktrees/<chat>/…`), so they can't overwrite each other's files.
2. When they finish, each worktree's changes are captured as a patch and the worktree is removed.
3. The patches are merged in a separate **integration worktree** (with a 3-way merge). If everything merges cleanly, the combined result is applied to **your working tree as uncommitted changes**. If they conflict, the Integrator resolves them in that worktree first.
4. **No branches or commits are created, and your index (what you've staged) is never touched.** If the combined patch can't be applied to your working tree, for example because you edited the same files meanwhile, the flow stops and tells you where the patch is saved.

Notes:
- Parallel developers need a **git repo with at least one commit**. Otherwise one developer does all the work, with a warning in the log. Developers start from the last commit, so uncommitted changes in your working tree are invisible to them (the log warns you about this).
- Verifier feedback (any FAIL or CHANGES_REQUESTED) is combined and sent to one Developer as a fix loop in your working tree, then verification runs again, up to *Max fix loops*.
- **Pause for my approval between phases** stops before each phase. Reply to any agent, then click **Continue**.
- **UI:**
  - The **agent tree** has one column per phase, with parallel agents stacked, plus live "what it's doing now", tokens and cost for each agent. Click an agent to filter the log to it, and the reply box addresses that agent.
  - **Stop all** kills every running agent.
  - **Retry** re-runs only the agents that failed or were stopped. **One more fix loop** appears when the loops ran out.
- **Live agents** (left rail) shows every agent working across all chats, and the nav badge counts them.
- Read-only agents run in `default` permission mode, where a headless run refuses every action that needs approval.
- Developers in a temporary worktree can't take replies after they finish, because their worktree is gone. Reply to the Integrator, a fix-loop Developer, or a verifier instead. The exception: a developer that **asks you a question** keeps its worktree until you answer and it finishes.

### How the flow is drawn

- **Chat page: workflow canvas.** Every chat shows its steps on a dot-grid canvas: the trigger (story, ticket, schedule, webhook, setup), then each agent, then the result. Parallel agents fan out and join again. A green check means the step ran, a spinning ring means it is running, an amber pulse means it needs you, and dashed nodes have not started yet. Click an agent to show only its log. Drag to move, Ctrl + wheel to zoom, ⤢ to fit. Direct chats show Trigger → Claude → Result.
- **Agent team: flow builder.** In New story, the ticket and batch dialogs, and Settings → defaults, the team is a vertical flow: Start → Planner → Developers (number in parallel) → parallel checks (Tester, Reviewer, Security) → the "All checks passed?" decision (max fix loops) → End. Switch agents on or off on each element. When **Pause for my approval** is on, a "Your approval" step shows between phases.
- **Live agents.** Each active chat is a card with the same vertical flow of its real agents and their status. Click an agent to open that chat with only its log.

## Workflows and your own agents (visual editor)

Open **Workflows** in the left rail. You build the workflow yourself in the app's visual editor.

- **Add your own agents with plain instructions.** Click **New agent**, give it a name and an icon, and write what it should do (for example "Check the changed UI for accessibility problems"). Choose **Can change files** for agents that edit, such as a docs writer. Choose **Reports PASS / FAIL** for checks: on FAIL, the work goes back to the last agent before it that can edit files (up to *Max fix loops*). Quick-start templates fill in common agents. Claude receives your instructions plus the story and what earlier agents handed over.
- **Framework agents (ready-made).** The sidebar's **Framework agents** list has one agent per skill in the AI framework (`skills/.claude/skills/*`): BA Analyst, Plan Generator, Code Generator, Code Reviewer (PASS/FAIL, read-only), Test Generator, Manual Test Writer, Story-to-Code, Context Updater, UI Prototyper and more. Each one reads its `SKILL.md` from the project repo (installed by project setup) and follows it. A new framework skill shows up here by itself. They can't be edited or deleted; add an *extra instruction for this step* to adjust one.
- **Drag and drop.** Drag any agent from the sidebar (framework agents or your own) or from the **+** step list onto the canvas: it lands where you drop it. Connect it with its handles, or click **+** on a row to add it next to the others.
- **Build the workflow.** It starts with the trigger (a story, ticket, schedule or webhook). Click **+** on a step to add the next one: built-in agents, your agents, framework agents, or **Approval** (pause until you click Continue). Drag from a step's right handle to another step to connect them. Hover a connector to delete it. Double-click a step to add an *extra instruction for this step*. Use **Tidy up** to lay it out, and Ctrl+S to save.
- **Run order:** steps run left to right in levels. A step waits for everything on the level before it, and steps on the same level run at the same time. In a git repo, agents that edit files on the same level each work in their own worktree and are merged afterwards. Without git, they take turns. A Planner followed by a single Developer can split the work into parallel developers.
- **Run it:** use **Run…** in the editor, or pick *Run with: Workflow: …* in the agent team of New story, a ticket, a batch, or Settings (the default). The chat page shows the workflow on the canvas, including the steps still to come.
- **Safety:** workflows are checked before saving: one trigger, no loops, every step connected, and known agents only. A running chat keeps a copy of its workflow and agents, so later edits do not change it. You can't delete an agent that a workflow still uses.
- **Tickets always ask for a workflow.** The ticket dialog and the "Start tickets" (batch) dialog show a required **Workflow** choice: one of your workflows, the standard agent team, a single agent, or Story-to-Code. Planning and Investigation stay one read-only session. Tickets started by a webhook or a schedule cannot ask anyone, so they use the project's webhook mode and the default workflow from Settings.
- **The running workflow on the chat page.** A workflow chat draws its graph exactly as you laid it out in the editor, with the live state of every node: done, running, needs you, or not reached yet. Click any node to open its **log panel**. The panel shows only that step's log (live), its runs (first run, fix loops, retries), time, tokens, files and verdict. It also has buttons for that step: *Continue* on an approval, *Retry* on a failure, *Reply to this agent*, and *Stop deploy*. Standard-team and single-agent chats work the same way. Esc closes the panel.

### Everything lives in the project

Each project keeps its own agentic setup **inside its repository**, under `.claude/`. Credentials and run logs never go there.

| What | Where | Notes |
|---|---|---|
| Agents (instructions + model + run options) | `<repo>/.claude/agents/<name>.md` | Normal Claude Code subagent files. The header holds `model`, `icon`, `can-edit`, `check`, `disallowed-tools` and one `run: {…}` line with the run options from the dialog. Project setup installs the team there; the first edit of a template copies the team into the project. |
| Workflows (graph, decisions, conditions) | `<repo>/.claude/workflows/<name>.json` | Written by the editor (atomic write). Workflows that were in `settings.json` move to the first project once. |
| Skills the agents follow | `<repo>/.claude/skills/…` | From the AI framework (project setup). |
| Ticket settings (polling, comments, status moves), PR watcher | the project in `server/data/settings.json` | Edited on the Dashboard. |
| Watched pull requests | `server/data/pr-watch.json` | |
| Usage telemetry | `server/data/telemetry/<YYYY-MM>.jsonl` | Numbers and names only, no prompts or code. |
| Chat logs, screenshots, patches | `server/runs/` | |

Saving refuses anything that looks like a secret (GitHub / GitLab / Atlassian / Anthropic / AWS keys, private keys, `password=…`), because `.claude/` files may be committed.

### Agent options without JSON

Click an agent (sidebar or **Edit agent…** in a step's panel). Besides name, icon, model, instructions, *Can change files* and *PASS / FAIL*, the dialog has form fields for everything the engine does with it:

- **Inputs:** the work item, the ticket discussion, the project context summary, the list of changed files, and which earlier agents' handoffs it reads (all, the ones you tick, or none).
- **Handoff:** a table of fields (name, type, required, what it holds). The server tells the agent to hand over exactly these fields and warns in the chat when a required one is missing. You can also ask for a `ticket_summary` for the ticket comment.
- **Ticket:** whether it may post comments, whether it may stop the pipeline for clarification, and which status the ticket moves to when it starts or finishes. Status moves only happen when the project's ticket settings allow them.
- **Fixes:** for a PASS/FAIL agent, which agent gets its findings.
- **Tools and limits:** extra allowed and blocked tool rules (presets included), effort, max turns, screenshots, and memory on or off.
- **Rules the server adds:** read-only, so you see the complete instructions the agent really gets.

Double-clicking a step on the canvas shows the agent's **complete instructions** and these rules.

### Decision node

Add **Decision** from the step list (+). It has several inputs and several outputs. When the run reaches it, the server starts a **new session** with the decision's own model (**Haiku by default**, the smallest) and these inputs:

- the work item;
- the results of the steps connected into it;
- the condition of each output, written as a plain prompt such as "A small, clear change with no open questions".

The session answers with the branch numbers to take. You choose whether it takes every matching branch or only the first. One output may have no condition: it is "otherwise". Steps that can only be reached through branches that weren't taken are skipped. The chat shows them as "skipped: branch not taken".

### Suggestions while you build

When you connect two steps, the editor asks for advice twice: first a quick answer from **Haiku**, then a deeper look from **Sonnet**. Examples: a missing review before the PR, overlapping decision conditions, a check with nowhere to send fixes.

The models only see step names, descriptions and conditions. They never see code, files or secrets. Nothing is changed for you. Switch it off with *on connect* in the suggestions box.

### Ready-made workflows for the project

**Ready-made for …** in the sidebar offers workflows that suit the project, built from its own agents:

- The claude-agents-kit's KD flows: **KD-TicketToPR** (recommended), **KD-TriageAndInvestigate** and **KD-BuildProjectContext**.

The project gets the recommended one once, and ticket polling runs tickets through it.

## Project listeners: tickets and pull requests

- **Ticket polling** runs for the project, with its own interval, filters, workflow and queue (*Tickets worked on at the same time*).
- **PR watcher:** every pull request the server opens for a project is followed by that project's listener (default: every 120 s) until it is merged or closed. It reports merged, closed, approved, changes requested, and checks passing or failing:
  - in the chat;
  - on the ticket as a comment, when ticket comments are on;
  - as a status move, when status moves are on (default after merge: **Done**).

  It only reads: it never merges, approves or closes.

## Usage telemetry

Every Claude turn is recorded: user, project, chat, ticket, workflow, agent, model, effort, input, output and cache tokens, cost, time, turns, tool calls by tool, files changed and errors. Decisions, project setup and suggestions are recorded too.

The **Usage** page reports this per user, project, chat, agent, model, workflow, source and day, and can export CSV. The user is the Windows user for chats started in the app, or `polling` / `webhook` for automated ones.

On the first start after this update, the totals of chats you already have are imported once.

## Skills (know-how for your agents)

Open **Skills** in the left rail. A skill is reusable know-how: coding rules, a checklist, how to do something in this codebase. Make as many as you like.

- **Create:** name, icon, *when to use it* (one line) and the instructions (Markdown, up to 8,000 characters). Templates: Unit tests, Code style, REST API design, Accessibility, Secure coding, Release notes.
- **Import / export:** **Import SKILL.md** reads a Claude Code `SKILL.md` (front matter `name` and `description`, then the instructions). **Export SKILL.md** downloads one.
- **Give skills to agents:** tick agents under *Agents with this skill*, or tick skills in the **Skills** section of the agent editor (Workflows → New agent / Edit). Up to 12 skills per agent. Agent cards show how many skills they have.
- **Applied with care:** an agent is told to decide which of its skills apply, follow every step of those, check its work against them before finishing, and end with a line `Skills applied: <skill> (what it did); <skill> (not relevant: why)`. The chat log shows that line ("🧠 … skills applied: …"), or a warning when the agent did not report its skills.
- **How they are used:** when a workflow chat starts, each of your agents gets its skills in its prompt under "Your skills". The chat keeps a copy, so editing or deleting a skill later does not change running chats. Deleting a skill takes it away from its agents.

API: `POST /api/skills`, `PUT|DELETE /api/skills/:id`, `PUT /api/skills/:id/agents` `{agents: [agentIds]}`; agents take `skills: [skillIds]`.

**Skills per project, every-agent skills and the Token optimizer.**
- A library skill is for *All projects* or for one project. Only that project's agents can have a project skill; deleting the project deletes its skills.
- **Every agent uses it**: every agent of a workflow chat (the built-in Planner, Developer, Integrator, Tester, Reviewer, Security, and your own agents) gets the skill, without assigning it. A project's every-agent skill only reaches that project's chats.
- The built-in **Token optimizer** skill (from `builtin-skills/token-optimizer/SKILL.md`) is added to the library once, with *Every agent uses it* on. You can edit it, switch it off or delete it; it is not added back.
- Pick a **Project** at the top of the Skills page (or click **Skills** on a project card) to also see:
  - **In the repository**: the skills in the repo's `.claude/skills`, `.agents/skills` and `.github/skills` folders, labelled *framework* (installed by project setup), *token optimizer* or *project's own*. Open one to read it; **Copy to my library** makes an editable copy you can give to agents.
  - **Suggested for its tech stack**: skills matched to the technologies project setup found (e.g. Angular, React, Node, Java/Spring, .NET, PostgreSQL migrations, Prisma, Jest, Playwright, Docker, Kubernetes, Terraform, GitHub Actions), each with the technology it is for. Click one to review it, then **Create skill** (for that project).
- API: `GET /api/projects/:id/skills` → `{ repoSkills, suggestions, setupDone }`; skills take `projectId` and `everyAgent`.

## Agents per project and agent memory

**Project agents.** In the agent editor, *Project* is *All projects* (the default) or one project ("Webshop only"). A project's agent only runs in that project: a workflow that uses it is refused in other projects, and one workflow cannot mix agents of two projects. Names must be unique within a project (an all-projects agent cannot share a name with any project agent). Deleting a project deletes its own agents and their memory; it is refused while a workflow still uses one of them.

**Memory.** Every agent of a workflow (the built-in Planner, Developer, Integrator, Tester, Reviewer, Security, and your own agents) keeps a memory **per project**, so it gets better at that project with every chat:
- *Recall:* when an agent starts, its best lessons for the project go into its prompt under "Your memory for this project": pinned lessons first, then confirmed ones, then recent ones (up to 20, about 4,000 characters). The log says "📒 Developer remembers 5 lessons…".
- *Learn:* the agent is asked to end with a ```` ```memory ```` block of 1 to 3 short, general lessons (a convention, a command that works, a pitfall, what the verifiers sent back). The server stores them; a lesson that is similar to one it already has is **confirmed** (counted) instead of duplicated. Lesson blocks are not passed on to the next agent.
- *Safety:* lessons are cleaned before they are saved: emails, phone numbers, `password=` / `token=` values and anything that looks like a key or token are masked. The prompt also tells the agent never to write secrets or personal data.
- *Limits:* 60 lessons per agent per project; when full, the weakest unpinned lessons are dropped.
- **Memory** page (left rail): pick a project and an agent; read every lesson with where it came from, how often it was confirmed and used; **Pin** the important ones (always used, never dropped), **Edit** or **Delete** wrong ones, **Add lesson** to teach the agent yourself, or **Forget all**.
- Stored in `data/memory/<projectId>.json` (local state, not in git). Single chats (one Claude, no workflow) and the project-setup scouts do not use memory.

API: `GET /api/memory/:projectId`; `POST /api/memory/:projectId/:agent` `{text}`; `PUT /api/memory/:projectId/:agent/:lessonId` `{text?, pinned?}`; `DELETE /api/memory/:projectId/:agent/:lessonId`; `DELETE /api/memory/:projectId/:agent` (forget all). `:agent` is a built-in id or a custom agent id. Agents take `projectId` (or `null` for all projects).

**Failed checks teach the Developer.** When the Tester reports FAIL (or a Reviewer, Security or a PASS/FAIL agent requests changes), it is asked for "Developer lesson:" lines: a general rule that would have prevented the problem. Those lines (or, without them, the first failure reasons) are saved in the memory of the agents that wrote the code in this chat (Developer, or your own editing agents), for this project only, marked "learned from Tester's failed check". The fix-loop Developer already gets it, and so does every later chat of the project.

## Chat Overview, Report and Tester screenshots

- **Overview** tab (next to Live log): what is happening without reading the log. A status line (e.g. "3 agents working", "Waiting for your answer", "Completed"), cards for the agents **working now** (what each is doing, time, tokens, lessons), the agents that **need you**, and every **step** with its agents (done, failed, verdict, retries) plus the steps not started yet. Click a card to open that agent's log. The chat opens on Overview or Live log, whichever you used last.
- **Report** tab: what the chat completed: outcome, Claude time, tokens, cost; what was asked; what each agent did (its handoff summary, skills applied, attempts); **Testing and review** with *why* each failed check failed and the lesson saved for the Developer (and "fixed in a later loop"); changed files; lessons learned; deployments; screenshots. **Download .md** or **Copy Markdown** (e.g. to paste into the ticket). Single chats get a report with Claude's answer. API: `GET /api/runs/:id/report` (`{ data, markdown }`), `GET /api/runs/:id/report.md`.
- **Tester screenshots**: in the story form (Agent team) choose *📸 Tester screenshots*: **Auto** (default: on when project setup found a user interface: a web, mobile or desktop app, or frontend technologies), **On** or **Off**. The Tester is told the stack and asked to screenshot the screens it verified with the project's own tooling (Playwright, Cypress…, or `npx playwright screenshot`), using synthetic data only, into `<repo>/.cc-screenshots/` (kept out of git via `.git/info/exclude`). Afterwards the server keeps only real PNG/JPEG/WEBP files (max 12, 5 MB each), moves them to `runs/shots/<chat>/` and removes the folder from the repo. They show in Overview and Report, with the captions from the Tester's report. Deleting the chat deletes them. API: `GET /api/runs/:id/shots/:file`.

## Deployments (FTP, GitHub Actions, …)

Open **Deploy** in the left rail to add where a chat's result goes live. Types:

| Group | Types |
|---|---|
| Upload files | **FTP / FTPS** (explicit or implicit TLS, or plain FTP with a warning), **SFTP** (OpenSSH `sftp`, key login, host must be in `known_hosts`) |
| CI/CD pipeline | **GitHub Actions** (`workflow_dispatch`, job and step progress), **GitLab CI/CD**, **Azure Pipelines**, **Jenkins** (parameters, queue → build) |
| Hosting | **Deploy hook** (Vercel, Netlify, Render, Cloudflare Pages…), **Git push** (Heroku, Dokku, Azure local git, Pages; never force-pushes) |
| Custom | **Command line** with presets for Vercel, Netlify, Firebase, AWS S3, Azure Static Web Apps / App Service, Cloudflare Pages, Docker, Kubernetes and npm scripts |

- **Deploy a chat:** click **🚀 Deploy** in the chat header and pick a target. A 🚀 node appears after the result on the canvas; click it to follow the log or stop the deploy.
- **Per project (Edit project → Deployment):** pick the project's **default deployment**; it is preselected in the chat's Deploy dialog. Optionally turn on **Deploy automatically**: a multi-agent or workflow chat of this project that finishes with no open problems deploys to the default, unless the workflow has its own Deploy step. The section also lists the deployments that belong to the project, with *Edit* and *New deployment for this project*. A project's default deployment can't be deleted or moved to another project.
- **Deploy as a workflow step:** add a **🚀 Deploy** node in the workflow editor. Targets with *Ask before deploying* on (the default) pause the workflow with "Continue" first. A failed deploy stops the workflow, and *Retry* runs it again. Agents after a deploy step see the deploy result.
- **Upload types** can run a build command first. The folder to upload must be inside the repository. **Pipelines** can push the current branch first, because they build what is on the server.
- **Secrets** (passwords, tokens, hook URLs, environment variables) are encrypted on disk like ticket credentials. They are never sent to the browser, and they are masked as `••••` in every log line. Certificates are always verified; a custom CA can be added for company servers. **Test connection** checks a target without deploying.

## What Claude changed (per message and per chat)

Every Claude turn records exactly which files it changed:
- **Git repos:** before and after each turn the server takes a snapshot of the folder as a git tree, using a temporary index file, so your index, `HEAD`, branches and refs are never touched and `.gitignore` is respected. The difference between the two snapshots is that turn's change, including new and deleted files. Parallel developers get their own diff from their worktree. When several agents share one folder at the same time, each agent's diff is limited to the files its own tools touched.
- **Folders without git:** the diff is rebuilt from Claude's Edit / Write / MultiEdit / NotebookEdit tool calls.

In the chat, a **"Changes in this message"** card appears under each turn that changed files, showing the file chips with +/− counts, an inline diff and **View diff**, a full-screen VS Code-style viewer. The viewer offers side-by-side or unified layout, a file tree, word-level highlights, and `n` / `p` to jump between files.
The **Changes** tab has three views:
- **This chat:** everything this chat changed since it started.
- **Working tree vs HEAD:** all uncommitted changes.
- **By message:** each turn's diff in order.

Turn patches are stored in `runs/<chat>.turns/` and deleted along with the chat.

## When Claude needs your input

- Claude is told to end its message with a structured `needs-input` block when it can't continue without a decision. `AskUserQuestion` calls are captured too, and in direct chats so is a final message that ends with a question.
- The question appears as a **card** with clickable options, an "Other…" field, **Send answers**, and **Let Claude decide**.
- Tools refused by the permission mode show a **permission card**: **Allow & retry** re-runs the chat with a higher mode, after a confirmation for `bypassPermissions`.
- **Multi-agent:** the agent that asks switches to the **needs input** status, which pulses amber in the agent tree, the agent chips, the sidebar and Live agents. Its phase waits for it, while other agents keep working. After you answer, the flow continues on its own. A banner above the reply box jumps to the open question, the tab title shows ❓, and a desktop notification fires if you allowed them.
- **Agent-wise log:** the chip bar above the log shows **All agents** plus one chip per agent, each with a status dot and an unread count. Clicking an agent in the tree does the same.

## Token optimization

**Token-optimizer skill** (`builtin-skills/token-optimizer/`): a built-in skill, separate from the framework skills and always on.
- **What it says** (`rules.txt`, about 160 tokens):
  - Search before reading, and read only the files and line ranges needed.
  - Never re-read an unchanged file, and don't explore the repo beyond the task.
  - Batch tool calls, and don't echo plans or file contents back.
  - Run only the relevant tests.
  - One concept per change, with no unrequested refactors or extras.
  - A final report of at most 12 lines.
- **How it's applied:** every chat, agent and setup turn gets `--append-system-prompt-file rules.txt`. Turn it off under Settings → Token optimization.
- **Project scope:** **Projects → Token-optimizer skill → Install** copies `SKILL.md` to `<repo>/.claude/skills/token-optimizer/`, so interactive Claude Code sessions in that repo follow it too. Project setup installs it automatically and always updates it to the built-in version. The Install button keeps a copy you edited unless you choose to overwrite it.

**Prompt optimizer** (story → plan before any agent starts):
- **New story:** **Optimize & review** first cleans the story locally, at no token cost. Then one cheap call (no tools, low effort, `haiku` by default) turns it into a brief that reads like a planner's plan: goal, numbered steps, acceptance criteria, files, out of scope, assumptions and open questions.
  - You see tokens before → after, multiplied by the number of agents that receive the story.
  - You can edit the prompt, then click **Start with optimized prompt**, **Use original**, or **Re-optimize**.
- **Tickets, batches, webhooks, schedules:** optimized automatically at start (*automated: auto*). There's an "Optimize prompts" checkbox in the ticket and batch dialogs.
- **In the chat:** the log shows a **🪄 Prompt optimizer** card, and the header shows a **Prompt −N%** badge. The Story tab shows the optimized and original text side by side. The agents get the optimized text.
- **If the AI call fails, times out (45 s) or isn't shorter,** the locally cleaned story is used. The optimizer's cost is shown separately.

**Engine savings:**
- `--exclude-dynamic-system-prompt-sections` keeps the system prompt identical across parallel agents and worktrees, so the prompt cache is reused.
- Verifiers get the list of changed files and review only those, instead of exploring the repo.
- Agents end with a short `## Handoff` section. Verifiers get only those sections, or a 3,000-character clip if an agent has none. Fix-loop feedback is clipped to the actionable parts.
- **Economy mode** (optional): scouts and context writers get `--effort low` plus an optional lighter model. Reviewer and security get low effort; planner and tester get medium. Developers and the integrator always keep the chat's model.

The **Usage** page shows the prompt tokens saved and the optimizer's cost (`GET /api/usage/savings`). Settings live in `settings.tokens` (`PUT /api/settings {tokens}`). The optimizer endpoint is `POST /api/prompt/optimize {story, projectId, action, mode}`, with at most 3 calls at a time.

## Repository setup (adding the project)

When there is no project yet, **+ New project** asks how to get the code:

| Choice | What happens |
|---|---|
| **Existing folder** | The folder is used as it is (git repository or not). |
| **Clone a remote repository** | The folder is created (or must be empty) and the remote is cloned into it (optional branch). |
| **Create a new repository** | `git init` on the branch you give (default `main`) in the folder, created when missing. Files already there are committed as "Initial commit". With a remote URL (a new, **empty** repository), `origin` is added and the branch is pushed with upstream tracking. |

The project then gets the repository's remote and branch as its Git settings. **Edit project** shows **Initialise a git repository here** when the project folder is not a repository yet. Remote URLs follow the rules below (no credentials in the URL, no `ext::`), drive roots and system folders are refused, nothing is ever force-pushed. Creating the remote repository itself (on GitHub, Bitbucket, …) is up to you: the GitHub CLI is not required.

## Agent permissions

- **Read-only agents in Turbo** (TaskArchitect, ReviewHawk, ScenarioForge, Planner, Reviewer, Security): no prompts either, so they can run tests and linters, but the Edit / Write tools are off and destructive commands are blocked (rm, mv, cp, git add/commit/push/reset/checkout/merge/rebase/stash/clean, npm install, gh, …). If files still change during their turn (a test run writing coverage, a shell redirect), the chat warns with the file list. In other modes they keep "ask first". **Allow & retry** with Turbo / Full access on a read-only agent uses the same no-prompts-no-edits mode.
- **Pre-approved checks for every agent:** npm/yarn/pnpm test and lint, npx jest / vitest / eslint / prettier --check / tsc --noEmit, mvn/gradle/dotnet/pytest/go/cargo test, and ls, cat, head, tail, grep, wc, sort, uniq, diff (so piped output works).
- **Read-only git without prompts:** every agent may run `git status/log/diff/show/ls-files/rev-parse`. Everything else that needs approval is still refused in background runs and shown as "needs permission".

API: `POST /api/repo/setup` (`{mode: 'existing'|'clone'|'new', repoPath, remoteUrl, branch}`).

## Git per project

Each project has its own **Git repository** section in its dialog:
- **Settings:** remote URL, base branch, and **branch mode**, which is either "stay on the current branch" or "a new branch per chat" (`<prefix><ticket key or chat id>`, created from the base branch).
- **Validation:**
  - Allowed remotes are `https://`, `ssh://`, `git@host:path` and absolute local paths; `http://` is allowed with a warning.
  - Rejected: credentials in the URL (use the Git Credential Manager instead), `ext::`/`fd::` and other transports, leading dashes, and whitespace.
  - Branch names are checked with `git check-ref-format`.
- **Test connection** shows a checklist: repo, commit, origin matches, base branch exists, and remote reachable via `git ls-remote` with a timeout. **Clone into folder** works when the project folder is empty.
- **Branch per chat** is only used when the working tree is clean and no other chat is working in the same folder. Otherwise the chat stays on the current branch and the log says why. Read-only (plan) chats never switch branches.
- **In a chat's Changes tab:**
  - **Commit changes** can commit only this chat's files.
  - `main`, `master`, `develop` and the base branch need an extra confirmation.
  - **Push** pushes the branch to `origin` with upstream tracking, and never force-pushes.
- Git runs without a shell and with `GIT_TERMINAL_PROMPT=0` and an allow-list of protocols. Credentials come only from your system's git credential helper; the app never stores them.

## Files

| Path | Contents |
|---|---|
| `server.js` | HTTP routes, webhook |
| `lib/runs.js` | Chats, parallel Claude processes, multi-agent phase engine, token accounting |
| `lib/agents.js`, `lib/worktree.js` | Agent roles and prompts (including the setup team and tech-stack merging); git worktree isolation and patch merging |
| `lib/framework.js` | Framework installer: copy rules, skill merging, settings, `CLAUDE.md` and `.gitignore` merges |
| `lib/trackers/index.js` | Ticket systems: Assembla, Jira, GitHub, GitLab, Azure DevOps, generic REST, all mapped to one ticket shape; URL guard |
| `lib/poller.js` | Ticket polling: checks the ticket source every N seconds, baseline for "only new", parallel queue of polled chats |
| `lib/actions.js` | Actions (develop / fix / plan / investigate): prompt templates, read-only rules; project-knowledge block |
| `lib/secure-store.js` | Encryption at rest (AES-256-GCM), master key via DPAPI / Keychain / `CC_MASTER_KEY`, atomic writes, folder permissions |
| `lib/trackers/auth.js` | Auth methods (API key + secret, bearer, basic, header, query, OAuth 2.0 client credentials, login request with token from the response), validation, secret masking |
| `lib/git.js` | Working-tree changes for the Changes tab (including new files) |
| `lib/snapshots.js` | Per-turn change capture: git tree snapshots with a temp index; diffs rebuilt from tool calls for non-git folders |
| `lib/gitops.js`, `lib/git-routes.js` | Git per project: validation, status, connection test, clone, branch per chat, commit, push; their API routes |
| `lib/tokens.js`, `lib/prompt-optimizer.js`, `builtin-skills/token-optimizer/` | Token settings, per-agent flags and savings; the prompt optimizer (local cleanup + one no-tools call); the always-on token-optimizer skill |
| `public/tokens.js`, `public/tokens.css` | Optimize & review plan card, optimizer log card, token settings, skill install, savings |
| `public/diff.js`, `public/diff.css` | VS Code-style diff viewer (`window.DiffView`) |
| `public/flowcanvas.js`, `public/flowcanvas.css` | Workflow canvas of a chat (`window.FlowCanvas`, step model `window.FlowModel`) |
| `lib/workflows.js` | Custom agents and workflows: validation, levels, compile to steps |
| `public/workflows.js`, `public/workflows.css` | Visual workflow editor and the agent creator (`window.Workflows`) |
| `lib/deploy.js` | Deployment types, validation, secret masking and the runners (FTP, SFTP, GitHub Actions, GitLab, Azure, Jenkins, hook, git push, command) |
| `lib/ftp.js` | Minimal FTP / FTPS client (passive mode, certificate checks always on) |
| `public/deploy.js`, `public/deploy.css` | Deployments page (`window.Deployments`) |
| `lib/skills.js` | Skills: validation, per-agent picks, snapshot for a chat, the prompt block |
| `public/skills.js`, `public/skills.css` | Skills page with SKILL.md import / export (`window.Skills`) |
| `lib/memory.js` | Agent memory per project: recall for the prompt, learn from ```` ```memory ```` blocks, masking, ranking |
| `public/memory.js`, `public/memory.css` | Memory page (`window.Memory`) |
| `lib/repo-skills.js` | Reads the skills in a project's repository (SKILL.md files) for the Skills page |
| `lib/skill-suggest.js` | Skill suggestions matched to a project's tech stack |
| `lib/report.js` | The chat report (data + Markdown) and why a check failed |
| `lib/screenshots.js` | Tester screenshots: on/off/auto, prompt, checking and moving the files |
| `public/overview.js`, `public/overview.css` | Chat Overview and Report tabs (`window.RunOverview`) |
| `public/flowbuilder.js`, `public/flowbuilder.css` | Flow-builder agent team editor and Live agents paths (`window.FlowBuilder`) |
| `public/git-ui.js`, `public/git-ui.css` | Git section of the project dialog and the commit/push box (`window.GitUI`) |
| `lib/batches.js` | Ticket batches: one chat per ticket, queue with max parallel, pause / resume / stop |
| `lib/folders.js`, `tools/` | Folder browser (directories only) and unsafe-folder rules; Explorer "Ask Claude here" menu and `claude-here` command |
| `lib/settings.js`, `lib/single-project.js` | The one project (from `project.config.json`), ticket connections (secrets masked for the browser), flow defaults, migrations |
| `public/` | The UI (plain HTML/CSS/JS) |
| `runs/`, `data/`, `worktrees/` | Local state: chat logs, settings and credentials, temporary worktrees and patches (git-ignored) |

API for projects: `POST /api/projects` (body `setup: {run}`; setup always updates framework files and writes the project context), `POST /api/projects/:id/setup`, `PUT /api/projects/:id`, `POST /api/projects/:id/rotate-webhook-token`. `POST /api/projects` only works while there is no project; `DELETE` is refused. Chats always run in the project; an optional `repoPath` must be the project folder or a sub-folder. `?project=<id>` may be left out everywhere (the one project).
Folders: `GET /api/folders` (drives, places, recent) and `GET /api/folders?path=<abs>&hidden=1` returns `{path, parent, git, dirs, project, unsafe}`.
Connections: `POST /api/connections`, `PUT|DELETE /api/connections/:id`, `POST /api/connections/:id/test`, `GET /api/connections/:id/scopes`.
Ticket polling: `GET /api/polling`, `PUT /api/polling`, `POST /api/polling/run`.
Tickets: `GET /api/tickets?project=<id>&filter=<f>&cursor=<next>` returns `{items, next}`, and `POST /api/tickets/run` takes `{projectId, ticketId, …}`.
Changes: `GET /api/runs/:id/turns`, `GET /api/runs/:id/turns/:turn/diff`, `GET /api/runs/:id/changes?scope=chat|worktree`. Input: `POST /api/runs/:id/answer` `{stageId?, answers:{[questionId]: string|string[]}, note?, permissionMode?}`. Live log: `GET /api/runs/:id/events` resumes with `Last-Event-ID` or `?since=<seq>`.
Git: `GET /api/projects/:id/git/status|branches`, `PUT /api/projects/:id/git`, `POST /api/projects/:id/git/test|clone`, `GET /api/runs/:id/git`, `POST /api/runs/:id/git/commit|push`.

Env vars: `PORT` (4417), `FRAMEWORK_DIR` (`../ai-framework`), `CC_MASTER_KEY` (optional), `DEFAULT_REPO` (only used to migrate an old single-project settings file), `CLAUDE_BIN` (`claude`), `WEBHOOK_PORT`, `WEBHOOK_HOST`.
