// Framework agents: one ready-made workflow agent per skill in the AI framework (skills/.claude/skills/<name>/SKILL.md).
// They are not stored in settings: they are read from the framework folder, so a new or changed framework skill shows
// up as an agent without any setup. The user drags them onto the workflow canvas like their own agents.
//
// Id: "fw_<skill folder name>". In a chat, the agent reads the skill's SKILL.md from the project repository (put there
// by project setup) and follows it. The framework skills set disable-model-invocation, so they are read, not invoked.

const fs = require('node:fs');
const path = require('node:path');
const { FRAMEWORK_DIR } = require('./framework');

const ID_RE = /^fw_[a-z0-9][a-z0-9-]{0,60}$/;
const SKILLS_DIR = path.join(FRAMEWORK_DIR, '.claude', 'skills');

/** How each known framework skill behaves as a workflow agent. Unknown (new) skills get the default. */
const KNOWN = {
  'ai-ba-artifact-generate': { name: 'BA Analyst', icon: '📋' },
  'ai-plan-generate': { name: 'Plan Generator', icon: '🗺' },
  'ai-code-generate': { name: 'Code Generator', icon: '💻' },
  'ai-code-review': { name: 'Code Reviewer', icon: '🔎', canEdit: false, check: true },
  'ai-test-generate': { name: 'Test Generator', icon: '🧪' },
  'ai-manual-test-generate': { name: 'Manual Test Writer', icon: '📝' },
  'ai-story-to-code-generate': { name: 'Story-to-Code', icon: '🧭' },
  'ai-context-update': { name: 'Context Updater', icon: '📚' },
  'ai-ui-prototyper': { name: 'UI Prototyper', icon: '🎨' },
  'ai-ui-prototyper-context-update': { name: 'UI Prototyper Context', icon: '🖌' },
  'ai-dashboard-generate': { name: 'Usage Dashboard', icon: '📊' },
  'ai-token-usage': { name: 'Token Usage Report', icon: '🪙' },
};

/** name/description from the SKILL.md frontmatter (single-line, quoted or folded with ">"). */
function frontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const out = {};
  if (!m) return out;
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let v = kv[2].trim();
    if (v === '>' || v === '|' || v === '>-' || v === '|-') {
      const buf = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) buf.push(lines[++i].trim());
      v = buf.join(' ');
    }
    out[kv[1]] = v.replace(/^["']|["']$/g, '');
  }
  return out;
}

const title = (slug) => slug.replace(/^ai-/, '').split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');

let cache = { at: 0, list: [] };
const repoCache = new Map(); // agents dir → { at, list }

/**
 * The agents a workflow can use. Without a repo: the framework skill agents + the framework's agent team (templates).
 * With a project repo: the skill agents + THAT project's agents from <repo>/.claude/agents/*.md (its own, edited copies),
 * falling back to the framework team when the project has no agents folder yet. Re-read at most every 10 s.
 */
function list(repo) {
  const base = skillAgents();
  const dir = repo ? projectAgentsDir(repo) : null;
  if (!dir || !hasAgentFiles(dir)) return [...base, ...cachedTeam(AGENTS_DIR)];
  return [...base, ...cachedTeam(dir, repo)];
}

function cachedTeam(dir, repo = null) {
  const c = repoCache.get(dir);
  if (c && Date.now() - c.at < 10000) return c.list;
  const l = teamAgents(dir, repo);
  repoCache.set(dir, { at: Date.now(), list: l });
  return l;
}
const projectAgentsDir = (repo) => path.join(repo, '.claude', 'agents');
const hasAgentFiles = (dir) => { try { return fs.readdirSync(dir).some((f) => f.endsWith('.md')); } catch { return false; } };

function skillAgents() {
  if (Date.now() - cache.at < 10000) return cache.list;
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(SKILLS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('_')).map((d) => d.name).sort(); } catch { /* no framework */ }
  for (const slug of dirs) {
    const id = `fw_${slug.toLowerCase()}`;
    if (!ID_RE.test(id)) continue;
    let fm = {};
    try { fm = frontmatter(fs.readFileSync(path.join(SKILLS_DIR, slug, 'SKILL.md'), 'utf8')); } catch { continue; } // a folder without SKILL.md is not a skill
    const k = KNOWN[slug] || {};
    const description = String(fm.description || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    const rel = `.claude/skills/${slug}/SKILL.md`;
    out.push({
      id, name: k.name || title(slug), icon: k.icon || '🧩', framework: true, skill: slug, description,
      canEdit: k.canEdit !== false, check: Boolean(k.check), skills: [], projectId: null,
      instructions: [
        `Run the framework skill "${slug}" for this story.`,
        `Read ${rel} in the project repository and follow it step by step (also the files it tells you to read).` +
          ` If that file is missing, the project has not been set up: read ${path.join(SKILLS_DIR, slug, 'SKILL.md')} instead and say in your handoff that project setup should be run.`,
        'You run inside an automated workflow: do not wait for interactive approvals the skill asks for. Make the sensible choice, note it in your handoff, and continue. The workflow\'s own Approval steps are where the user reviews your work.',
        description ? `What the skill does: ${description}` : '',
      ].filter(Boolean).join('\n'),
    });
  }
  cache = { at: Date.now(), list: out };
  return out;
}

// ---------- agent team: <repo>/.claude/agents/<slug>.md (template: ai-framework/.claude/agents) ----------
// Full role definitions (TaskPilot, TaskArchitect, DevOrchestrator, ReviewHawk, ScenarioForge, AutoSentinel,
// QualityScout, GitPilot, and agents the user adds). The file body is the agent's instructions, as
// written; the header says how it runs here: model, icon, can-edit, check (PASS/FAIL that sends work back for fixes),
// disallowed-tools, and "run: {…}" = the run options from the agent dialog (lib/agent-config.js).
// Each project has its OWN copies (installed by project setup, edited in the UI): nothing is shared between projects.
const AGENTS_DIR = path.join(FRAMEWORK_DIR, '.claude', 'agents');
// claude-agents-kit (AGENTOVIX .NET): the kit's agents get the workspace rules and its .claude/settings.json permissions.
const KIT_AGENTS = new Set(['ticket-triage', 'code-investigator', 'code-developer', 'playwright-tester', 'pr-teams-notify', 'project-context', 'db-mapper']);
const DEFAULT_HALTERS = new Set(['task-pilot', 'task-architect', 'ticket-triage']); // may stop the pipeline to wait for an answer on the ticket
const MODEL_RE = /^[A-Za-z0-9._:\[\]-]{1,64}$/;
const RULE_RE = /^[A-Za-z]+(\([^"\\\r\n]{1,80}\))?$/; // e.g. Bash(gh pr merge:*): passed on the command line
const agentConfig = require('./agent-config');
const { assertNoSecrets } = require('./secret-scan');

/**
 * Human effort vs AI: every agent estimates how long a skilled person would need for the work it produced in this step,
 * with the AI framework's Estimation rubric (.claude/skills/_shared/telemetry-writer.md: fixed, conservative, no
 * multipliers) plus rows for the agent team's own kinds of work. The server compares it with the agent's real run time.
 */
const EFFORT_RULE = ['Effort estimate (required): in your JSON add "estimated_manual_hours": {"hours": <number>, "basis": "<the rows used with their counts>"} = the hours a skilled person would need WITHOUT AI for exactly the work you produced in this step. Use only these fixed rows (no multipliers; sum the ones that apply; 0 when you produced nothing):',
  '- read a ticket + its discussion and write the context / questions: 0.25 h + 0.1 h per open question',
  '- story analysis / acceptance criteria: 0.5 h per acceptance criterion',
  '- technical design: 1 h + 0.5 h per component affected; implementation plan: 0.25 h per task',
  '- code: 0.5 h per file changed + 0.75 h per 100 lines changed; automated tests: 0.25 h per test written',
  '- code review: 0.1 h per file reviewed + 0.25 h per problem found',
  '- manual test cases designed: 0.1 h per case; manual tests executed: 0.2 h per case run + 0.25 h per defect reported',
  '- Automated test run and analysis: 0.1 h per test class run + 0.25 h per failure analysed',
  '- deploy / validation in an org: 0.25 h per deployment',
  '- git branch, commits and pull request: 0.25 h + 0.1 h per commit + 0.5 h for the PR description',
  'Example basis: "4 files x 0.5h + 230 lines x 0.75h/100 + 6 tests x 0.25h".'].join('\n');

/** What every team agent is told about running inside this server's workflow (on top of its own definition). */
function adapter(slug, fm, cfg) {
  const lines = [
    '## How you run here (AGENTOVIX workflow)',
    'You are one step of the agent team in an automated workflow. The work item (ticket text and its discussion) is the user story below; what earlier agents handed over is under "Handoff from earlier agents".',
    'Where your instructions say "send to", "return to", "hand off" or "notify" another agent, the workflow does it: put your structured JSON output (the format in your instructions) in a ```json block inside your final "## Handoff" section.',
    'Nobody answers interactive questions during the run. Do not invent missing information: report it as described in your instructions.',
  ];
  if (cfg.handoff.ticketSummary) lines.push('Ticket comment: in your JSON also add "ticket_summary": 2 to 4 short sentences for the work item\'s stakeholders (product owner, testers): what you did or found and the result. Plain business language with Markdown allowed (**bold**, `code` for names, - bullets). No internal reasoning, tool or git details, policies, or file-by-file lists. The server posts it on the ticket.');
  lines.push(EFFORT_RULE);
  const contract = agentConfig.handoffContract(cfg);
  if (contract) lines.push(contract);
  if (cfg.ticket.clarify) {
    lines.push(
      'Clarification: when work cannot continue without stakeholder input, write the question(s) for the ticket inside <ticket-comment>...</ticket-comment> (posted to the work item when ticket comments are switched on; keep it short and professional, no secrets or personal data), and add a line of its own: "PIPELINE_STATUS: NEEDS_CLARIFICATION". Use "PIPELINE_STATUS: BLOCKED" or "PIPELINE_STATUS: NO_ACTION" for those cases. The workflow then stops; it starts again when the ticket gets a new reply. When work can continue, do not add a PIPELINE_STATUS line.',
      'Never post a comment that repeats a question already answered in the discussion.');
  }
  if (fm.check === 'true') {
    lines.push(`Verdict: blocking findings, failing tests, or required corrections → "VERDICT: CHANGES_REQUESTED" (the work goes back to ${cfg.check.fixAgent || 'the developer'} with your findings). Passed, or only non-blocking findings → "VERDICT: APPROVED". If your kind of testing does not apply to this change (for example no runnable UI), say NOT_APPLICABLE with the reason and approve.`);
  }
  if (slug === 'auto-sentinel') lines.push('Git is not your job: do not run git or gh commands (they are blocked for you). GitPilot handles branches, commits and pull requests; DevOrchestrator\'s handoff tells you what changed.');
  if (slug === 'task-architect') lines.push('In your JSON add "affected_paths": the folders this work item will create or change (e.g. KDBE/Controllers or KDFE/KD_App/src/app/Views/student). The server uses them to prepare the ticket\'s workspace.');
  if (slug === 'dev-orchestrator') lines.push('In a fix loop, the findings of ReviewHawk and the testing agents are under "Feedback you MUST address". You may delegate focused parts of the work to subagents (Task tool) when that helps.');
  if (slug === 'git-pilot') lines.push('Base branch: use the project\'s base branch (see "Git of this project" in the project knowledge) as base_branch and create the feature branch from origin/<base>. Never stack a work item on another feature branch, even when earlier ones are not merged.');
  if (slug === 'git-pilot') lines.push('Pull request: do not try gh or the provider API (not available to you). After the push is verified, put the PR in your Handoff JSON: feature_branch, base_branch, push_status, and pull_request.title + pull_request.body (the PR description your instructions describe; mark tests as pending/passed only from real evidence). The server then opens the PR (or reuses the open one for that branch) with the project\'s GitHub / GitLab connection, reports the URL in the chat and on the ticket, and the project\'s PR watcher follows its status (merged, closed, reviews). Merging, approving, closing or deleting pull requests and force-pushes are blocked for you by the server.');
  // claude-agents-kit (AGENTOVIX .NET)
  if (KIT_AGENTS.has(slug)) {
    lines.push('Workspace: you run in the workspace root (Frontier, KDBE, KDFE, KDMobile, DB, tickets). CLAUDE.kit.md, docs/conventions.md and docs/workflow.md are there; look DB questions up in docs/db-mapping.md first (one Read) before scanning DB/ or querying the database. Find code by searching first (docs/code-search.md; built-in Grep/Glob, then grep -rn), and read only the hits. Use the ticket id from the work item (its key, e.g. KDB-1234); when tickets/<ID>/ticket.md does not exist yet, create it from the work item text first, exactly as your instructions say for a pasted description.');
    lines.push('Nobody can be asked during this run: where your instructions say "tell the user", "ask" or "stop and say", write it in your report and your Handoff and end your step.');
    lines.push('Database: READ-ONLY, the sandbox only, through `dotnet run --project DB/KD.DbTools/KD.DbReader -- <command>` (CLAUDE.kit.md section 1a; it takes the sandbox login from the environment). sqlcmd and other SQL clients are blocked and may not be installed. Never INSERT/UPDATE/DELETE, run DDL, EXEC an SP or deploy a script.');
    lines.push('Git: the code lives in separate repositories, each with its own origin: KDFE/KD_App (Angular) and KDBE/KD_API (.NET). The workspace root repository has no remote and holds only docs, tickets and DB files. Run git inside the repository you change (git -C KDFE/KD_App …, git -C KDBE/KD_API …), use the same ticket branch name in each, and never treat the workspace root as the code repository.');
    lines.push('Status lines for the server: write "VERDICT: …" and "PIPELINE_STATUS: …" exactly like that, each on its own line, plain text: no bold, no backticks, no bullet, not inside a sentence. Put your Handoff JSON in a ```json block under a "## Handoff" heading at the end of your final message, every time.');
  }
  if (slug === 'ticket-triage') lines.push('Pipeline stops: when you set NEEDS-CLARIFICATION, put the numbered questions in <ticket-comment>...</ticket-comment> and end with "PIPELINE_STATUS: NEEDS_CLARIFICATION" (the flow restarts when the ticket gets a reply: record it under "Answers received"). Triaged-Not-Feasible, Triaged-Question or Duplicate → "PIPELINE_STATUS: NO_ACTION". Triaged-Bug / Triaged-Enhancement → no PIPELINE_STATUS line (the code-investigator runs next). In your Handoff JSON add "ticket_id", "type", "feasibility", "status".');
  if (slug === 'code-investigator') lines.push('In your Handoff JSON add "ticket_id", "root_cause", "replication_steps" (list), "layers" (which of KDFE / KDMobile / KDBE / DB / Frontier change) and "status". If you cannot reproduce and cannot find a root cause, say so and end with "PIPELINE_STATUS: BLOCKED".');
  if (slug === 'code-developer') lines.push('In a fix loop, the playwright-tester\'s findings are under "Feedback you MUST address". In your Handoff JSON add "repos" (list of {"repo": "KDFE/KD_App" or "KDBE/KD_API", "branch", "base_branch", "commits"}), "db_scripts" (list of {file, applied, new_objects, replaces, rollback}). DB changes are additive only: new objects named <name>_<yyyyMMddHHmm>_Grievance<ticket> (KD.DbApply name), a table copied with its data before any change, applied with KD.DbApply check then apply; existing objects and rows are never changed, and KDBE calls the new SP, "impact_analysis" (path) and "status". Commit on the ticket branch of each repository you changed; never push (pr-teams-notify pushes). When the server already put you on the ticket branch, keep it instead of cutting a new one. Browser / Playwright testing is the playwright-tester\'s step, not yours: do not start it or sub-agents for it. Never end your step with a question: decide, or report what is missing with "PIPELINE_STATUS: BLOCKED".');
  if (slug === 'playwright-tester') lines.push('Verdict: Test-Pass → "VERDICT: APPROVED". Test-Fail → "VERDICT: CHANGES_REQUESTED" with the failing steps (the work goes back to code-developer). Start with the preflight from your instructions (about a minute, before writing a spec). AGENTOVIX has already started KDBE + KDFE for this ticket (KD_APP_URL); after switching branches run "node tools/kd-stack.js restart". The app cannot run (no sandbox database, no test login in the settings or the database, the stack does not start), nothing to test (no fix commits), or a DB change file missing from DB/Changes/<ID>/applied.md → explain exactly what is missing and end with "PIPELINE_STATUS: BLOCKED". There is no manual-test pause. Never a VERDICT together with a PIPELINE_STATUS line; never fabricate screenshots.');
  if (slug === 'pr-teams-notify') lines.push('Pull request: the Approval step before you was the human confirmation. Push the ticket branch of EVERY repository the developer changed (git -C KDFE/KD_App push -u origin <branch>, git -C KDBE/KD_API push -u origin <branch>; the workspace root has no remote) and open one PR per repository with gh / az when they are available and signed in; otherwise (or as well) put them in your Handoff JSON: "pull_requests": [{repo, feature_branch, base_branch, push_status, title, body}] and, for the first one, also feature_branch, base_branch, push_status, pull_request.title + pull_request.body. The server then opens the PR with the project\'s GitHub / GitLab connection (or reuses the open one) and reports the URL. Merging, approving, closing PRs and force-pushes are blocked. Teams: the Approval also confirmed the recipient; send the message as your instructions say (webhook URL from the environment variable named in config/teams-notify.json; never print it).');
  if (slug === 'db-mapper') lines.push('Write only docs/db-mapping.md (and db-mapping-<domain>.md when you split it) and the exported definitions under DB/StoredProcedures, DB/Views, DB/Functions, DB/Triggers (KD.DbReader export). In your Handoff JSON add "source" (live sandbox DB or parsed DB/ scripts), "tables", "sps", "views" (counts) and "uncalled" (list). Database unreachable and no DB/ scripts → "PIPELINE_STATUS: BLOCKED".');
  return lines.join('\n');
}

/** Parse one agent file into the agent object (null when it is not a usable agent). */
/** Display name from the title: "TaskPilot — Work Item Context Agent" → TaskPilot; the kit's "Agent 2 — Ticket Triage & Feasibility" → Ticket Triage & Feasibility. */
function agentName(h1) {
  const parts = String(h1).split(/\s+[—-]\s+/).map((x) => x.trim()).filter(Boolean);
  let name = parts[0] || '';
  if (/^agent\s*\d+$/i.test(name) && parts[1]) name = parts[1].replace(/\s*\(.*\)$/, '');
  return name.slice(0, 60);
}

/** permissions.allow / deny of <repo>/.claude/settings.json (rules only; anything else is ignored). */
function workspacePermissions(repo) {
  const out = { allow: [], deny: [] };
  if (!repo) return out;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'settings.json'), 'utf8'));
    for (const k of ['allow', 'deny']) {
      const list = Array.isArray(j?.permissions?.[k]) ? j.permissions[k] : [];
      out[k] = list.map((r) => String(r).trim()).filter((r) => RULE_RE.test(r)).slice(0, 80);
    }
  } catch { /* no settings file */ }
  return out;
}

function parseAgentFile(dir, f, repo) {
  const slug = f.slice(0, -3).toLowerCase();
  const id = `fw_agent-${slug}`;
  if (!ID_RE.test(id)) return null;
  let text;
  try { text = fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n'); } catch { return null; }
  const fm = frontmatter(text);
  const body = text.replace(/^---\n[\s\S]*?\n---\n/, '').trim();
  if (!body) return null;
  let raw = null;
  try { raw = fm.run ? JSON.parse(fm.run) : null; } catch { raw = null; }
  // Nothing saved yet: prefill from the agent's own instructions (see agent-config suggest()).
  const team = (() => { try { return fs.readdirSync(dir).filter((x) => x.endsWith('.md')).map((x) => x.slice(0, -3).toLowerCase()); } catch { return []; } })();
  const cfg = raw ? agentConfig.normalize(raw, { halter: DEFAULT_HALTERS.has(slug) })
    : agentConfig.suggest({ slug, body: text, check: fm.check === 'true', halter: DEFAULT_HALTERS.has(slug), team });
  const h1 = (/^#\s+(.+)$/m.exec(body) || [])[1] || fm.name || slug;
  // claude-agents-kit: the workspace's .claude/settings.json allow / deny lists go on the command line too. Claude Code
  // ignores a project's settings until someone accepted its trust dialog interactively; --allowedTools always applies.
  const ws = KIT_AGENTS.has(slug) ? workspacePermissions(repo) : { allow: [], deny: [] };
  const disallowed = [...new Set([...String(fm['disallowed-tools'] || '').split(',').map((s) => s.trim()).filter((r) => r && RULE_RE.test(r)), ...cfg.tools.deny, ...ws.deny])];
  const allowed = [...new Set([...cfg.tools.allow, ...ws.allow])];
  const adapterText = adapter(slug, fm, cfg);
  return {
    id, name: agentName(h1), icon: fm.icon || '🤝', framework: !repo, team: true, file: `.claude/agents/${f}`,
    project: Boolean(repo), skill: `agent: ${slug}`, description: String(fm.description || '').slice(0, 500), order: Number(fm.order) || 99,
    canEdit: fm['can-edit'] === 'true', check: fm.check === 'true', model: MODEL_RE.test(fm.model || '') ? fm.model : '',
    disallowed, allowed, run: cfg, runSaved: Boolean(raw), halts: cfg.ticket.clarify, skills: [], projectId: null, slug, body, // body = the editable definition
    adapter: adapterText, // the server's run-time rules (shown read-only in the dialog)
    instructions: `${body}\n\n${adapterText}`,
  };
}

function teamAgents(dir = AGENTS_DIR, repo = null) {
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort(); } catch { return []; }
  return files.map((f) => parseAgentFile(dir, f, repo)).filter(Boolean).sort((a, b) => a.order - b.order);
}

const TEAM_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;
const ICON_RE = /^[^<>&"'`\r\n]{1,8}$/;
const err = (status, message) => Object.assign(new Error(message), { status });
const slugOf = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50);

/**
 * The folder an edit goes to. A project gets its own copy of the team first (from the framework), so an edit never
 * changes another project or the framework template.
 */
function writableDir(repo) {
  if (!repo) return AGENTS_DIR; // no project: edit the framework template (used by new projects)
  const dir = projectAgentsDir(repo);
  if (!hasAgentFiles(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(AGENTS_DIR).filter((x) => x.endsWith('.md'))) fs.copyFileSync(path.join(AGENTS_DIR, f), path.join(dir, f));
  }
  return dir;
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/**
 * Save an agent's definition from the agent dialog to <repo>/.claude/agents/<slug>.md (or the framework template when no
 * repo). input: instructions (markdown body), name, description, model, icon, canEdit, check, order, run (run options).
 * Other header keys are kept. create: true makes a new agent file (slug from the name). Secrets are refused.
 */
function saveTeamAgent(slug, input, repo = null, { create = false } = {}) {
  const b = input || {};
  const dir = writableDir(repo);
  if (create) slug = slugOf(b.name);
  if (!TEAM_SLUG_RE.test(String(slug))) throw err(create ? 400 : 404, create ? 'Give the agent a name (letters or digits)' : 'Unknown agent');
  const file = path.join(dir, `${slug}.md`);
  let text = '';
  if (create) {
    if (fs.existsSync(file)) throw err(400, `An agent "${slug}" already exists in this project`);
    text = `---\nname: ${slug}\n---\n\n# ${String(b.name).trim().slice(0, 60)}\n`;
  } else {
    try { text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'); } catch { throw err(404, 'Unknown agent'); }
  }
  const body = typeof b.instructions === 'string' ? b.instructions.replace(/\r\n/g, '\n').trim() : null;
  if (body !== null && body.length < 20) throw err(400, 'The instructions are too short');
  if (body !== null && body.length > 100000) throw err(400, 'The instructions are too long (max 100000 characters)');
  const model = b.model === undefined ? undefined : String(b.model || '').trim();
  if (model && !MODEL_RE.test(model)) throw err(400, 'Model: letters, digits and . _ : [ ] - only');
  const icon = b.icon === undefined ? undefined : String(b.icon || '').trim();
  if (icon && !ICON_RE.test(icon)) throw err(400, 'Icon: one emoji or a few characters');
  const oneLine = (v, n) => String(v || '').replace(/[\r\n]+/g, ' ').trim().slice(0, n);
  // Rewrite the header line by line: change only the keys the dialog edits, keep the rest.
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  const lines = m ? m[1].split('\n') : [];
  const set = (k, v) => { const i = lines.findIndex((l) => l.startsWith(`${k}:`)); const line = `${k}: ${v}`; if (i >= 0) lines[i] = line; else lines.push(line); };
  const drop = (k) => { const i = lines.findIndex((l) => l.startsWith(`${k}:`)); if (i >= 0) lines.splice(i, 1); };
  if (model !== undefined) { if (model) set('model', model); else drop('model'); }
  if (icon) set('icon', icon);
  if (typeof b.description === 'string') { const d = oneLine(b.description, 500); if (d) set('description', JSON.stringify(d)); }
  if (typeof b.canEdit === 'boolean') set('can-edit', String(b.canEdit));
  if (typeof b.check === 'boolean') set('check', String(b.check));
  if (b.order !== undefined && Number.isFinite(Number(b.order))) set('order', String(Math.max(1, Math.min(99, Math.round(Number(b.order))))));
  if (b.run !== undefined) set('run', JSON.stringify(agentConfig.normalize(b.run, { halter: DEFAULT_HALTERS.has(slug) })));
  const oldBody = m ? text.slice(m[0].length).trim() : text.trim();
  if (create && body === null) throw err(400, 'Write what the agent should do');
  const out = `---\n${lines.join('\n')}\n---\n\n${body !== null ? body : oldBody}\n`;
  assertNoSecrets(out, `The agent "${slug}"`);
  writeAtomic(file, out);
  repoCache.delete(dir);
  cache = { at: 0, list: [] };
  return list(repo).find((a) => a.slug === slug) || null;
}

/** Delete a project's agent file (never the framework template). */
function deleteTeamAgent(slug, repo) {
  if (!repo) throw err(400, 'Pick the project the agent belongs to');
  if (!TEAM_SLUG_RE.test(String(slug))) throw err(404, 'Unknown agent');
  const dir = writableDir(repo);
  const file = path.join(dir, `${slug}.md`);
  if (!fs.existsSync(file)) throw err(404, 'Unknown agent');
  fs.unlinkSync(file);
  repoCache.delete(dir);
}

module.exports = { list, saveTeamAgent, deleteTeamAgent, teamAgents, projectAgentsDir, ID_RE, AGENTS_DIR };
