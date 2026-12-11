// AGENTOVIX: local server.
// Takes a user story (typed in, fetched from a ticket system such as Assembla/Jira/GitHub, or pushed by a webhook), runs Claude Code headless
// in a target repo, and streams every event (text, tool calls, token usage) to the browser via SSE.
// Zero dependencies: Node 18+ built-ins only.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

require('./lib/claude-bin'); // sets CLAUDE_BIN when "claude" is not on PATH (e.g. only the VS Code extension is installed)
const settings = require('./lib/settings');
const runs = require('./lib/runs');
const trackers = require('./lib/trackers');
const actions = require('./lib/actions');
const poller = require('./lib/poller');
const gitops = require('./lib/gitops');
const git = require('./lib/git');
const folders = require('./lib/folders');
const batches = require('./lib/batches');
const promptOptimizer = require('./lib/prompt-optimizer');
const tokens = require('./lib/tokens');
const agentsLib = require('./lib/agents');
const net = require('./lib/net');
const deploy = require('./lib/deploy');
const memory = require('./lib/memory');
const repoSkills = require('./lib/repo-skills');
const skillSuggest = require('./lib/skill-suggest');
const report = require('./lib/report');
const single = require('./lib/single-project'); // AGENTOVIX .NET: one project, webhook-driven, claude-agents-kit
const screenshots = require('./lib/screenshots');
const templates = require('./lib/workflow-templates');
const suggest = require('./lib/workflow-suggest');
const telemetry = require('./lib/telemetry');
const prWatch = require('./lib/pr-watch');
const pullRequestsLib = require('./lib/pullrequests');
/** "Name", or "Name 2", "Name 3" … when the project already has a workflow with that name. */
function uniqueName(name, list) {
  const taken = new Set(list.map((w) => w.name.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  for (let i = 2; ; i++) if (!taken.has(`${name} ${i}`.toLowerCase())) return `${name} ${i}`.slice(0, 60);
}
const crypto = require('node:crypto');
// Git-per-project routes (lib/git-routes.js, optional: the server still runs without it).
let gitRoutes = null;
try { gitRoutes = require('./lib/git-routes'); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND') console.error('lib/git-routes failed to load:', e.message); }

const PORT = Number(process.env.PORT || 4427); // AGENTOVIX .NET (the main server uses 4417, so both can run)
const HOST = '127.0.0.1'; // the UI/API can run code on this machine, so it is local only
const WEBHOOK_PORT = process.env.WEBHOOK_PORT ? Number(process.env.WEBHOOK_PORT) : null; // optional webhook-only listener
const WEBHOOK_HOST = process.env.WEBHOOK_HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');

settings.load(process.env.DEFAULT_REPO || path.resolve(__dirname, '..', 'ai-framework'));
runs.load();
batches.init(runs);
runs.onStatus(batches.onRunStatus);
runs.onStatus(poller.onRunStatus);

// ---------- helpers ----------
const httpError = (status, message) => Object.assign(new Error(message), { status });

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) { reject(httpError(413, 'Body too large')); req.destroy(); } });
    req.on('end', () => {
      if (!data) return resolve({});
      const type = req.headers['content-type'] || '';
      try {
        resolve(type.includes('application/x-www-form-urlencoded') ? Object.fromEntries(new URLSearchParams(data)) : JSON.parse(data));
      } catch { reject(httpError(400, 'Body must be JSON or form-encoded')); }
    });
    req.on('error', reject);
  });
}

/**
 * Validate repo/mode/permission/model from a request body. Unset values come from `fallback` (webhook settings), then
 * from the project's defaults. There is one project (lib/single-project.js): every chat runs in its folder, or in a
 * sub-folder of it.
 */
function runOptions(body, fallback = {}) {
  const project = settings.defaultProject();
  if (!project) throw httpError(400, 'No project yet: set "repoPath" in project.config.json and restart the server');
  const repoPath = path.resolve(String(body.repoPath || project.repoPath));
  if (!fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) throw httpError(400, `Folder not found: ${repoPath}`);
  if (settings.projectContaining(repoPath)?.id !== project.id) throw httpError(400, `${repoPath} is outside the project folder ${project.repoPath}`);
  const d = project;
  const mode = settings.RUN_MODES.includes(body.mode) ? body.mode : (fallback.mode || d.mode);
  const permissionMode = settings.PERMISSION_MODES.includes(body.permissionMode)
    ? body.permissionMode : (fallback.permissionMode || d.permissionMode);
  const model = String(body.model ?? d.model ?? '').trim();
  if (!settings.MODEL_RE.test(model)) throw httpError(400, 'Model name may only contain letters, digits, . _ : - [ ]');
  const action = actions.pick(body.action, fallback.action || 'develop');
  const projectId = project.id;
  // Planning and investigation must not change code: one session in Claude's read-only "plan" mode, whatever was asked.
  if (actions.ACTIONS[action].readOnly) return { projectId, repoPath, mode: 'direct', permissionMode: 'plan', model, action, flow: flowOptions(body.flow) };
  const unsafe = folders.unsafeReason(repoPath);
  if (unsafe && permissionMode !== 'plan') throw httpError(400, `${repoPath} is ${unsafe}. Pick the project folder itself, or use Planning / Investigation (read-only).`);
  return { projectId, repoPath, mode, permissionMode, model, action, flow: flowOptions(body.flow) };
}

/** ?project=<id> of a request; the one project when it is not given. */
function projectParam(url) { return url.searchParams.get('project') || settings.defaultProject()?.id || ''; }

/** Multi-agent options from a request (agents may arrive as an array or a comma list from form data). */
function flowOptions(f) {
  const d = settings.get().flowDefaults;
  if (!f || typeof f !== 'object') return { ...d };
  const list = Array.isArray(f.agents) ? f.agents : typeof f.agents === 'string' ? f.agents.split(',') : d.agents;
  return {
    agents: list.map((a) => String(a).trim()),
    gate: f.gate === undefined ? d.gate : f.gate === true || f.gate === 'true' || f.gate === 'on',
    maxLoops: f.maxLoops === undefined ? d.maxLoops : Number(f.maxLoops),
    parallel: f.parallel === undefined ? d.parallel : Number(f.parallel),
    workflowId: f.workflowId === undefined ? d.workflowId || '' : String(f.workflowId || '').slice(0, 40),
    // Tester screenshots: 'on' | 'off' | 'auto' (auto = when the project's tech stack has a user interface)
    screenshots: ['on', 'off', 'auto'].includes(f.screenshots) ? f.screenshots : 'auto',
  };
}

/**
 * Prompt optimizer for a new chat: an explicit optimizePrompt true/false in the request wins; automated sources
 * (ticket run, batch, webhook, schedule) otherwise follow the "automated" setting (default "auto").
 */
function wantsOptimize(body, automated) {
  const v = body?.optimizePrompt;
  if (v === false || v === 'false' || v === 'off') return false;
  if (v === true || v === 'true' || v === 'on') return true;
  return Boolean(automated) && settings.get().tokens?.promptOptimizer?.automated === 'auto';
}
/**
 * Prompts typed in the app are optimized (story → plan → compact prompt) by default before the first agent starts.
 * Skipped when the prompt starts with a skill or slash command ("/name …": the skill may begin by asking the user
 * questions, and rewriting would lose them) or opens with a question for Claude, when the request says
 * optimizePrompt: false, or when the interactive optimizer is switched off in Settings.
 */
function uiWantsOptimize(body, story) {
  const v = body?.optimizePrompt;
  if (v !== undefined && v !== null && v !== '') return wantsOptimize(body, false);
  if (settings.get().tokens?.promptOptimizer?.interactive === 'off') return false;
  return !startsWithSkillOrQuestion(story);
}
function startsWithSkillOrQuestion(story) {
  const t = String(story || '').trim();
  if (/^\/[a-z0-9][\w:.-]*/i.test(t)) return true; // "/my-skill …" or a slash command
  const first = (t.split(/\r?\n/).find((l) => l.trim()) || '').trim();
  return /\?\s*$/.test(first); // the first line is a question for Claude
}

let optimizing = 0; // concurrent POST /api/prompt/optimize calls
const MAX_OPTIMIZING = 3;

/**
 * A pending chat for a ticket found by polling (lib/poller.js starts it when a slot is free).
 * Mode, permissions and model come from the project; polling picks the action (read-only actions stay read-only).
 */
function createPollRun(project, tracker, ticket, action, { resumed = false } = {}) {
  // Polling runs the ticket through its configured workflow (by default the framework's agent team).
  const workflowId = settings.polling(project.id).workflowId;
  const opts = runOptions({ projectId: project.id, action, ...(workflowId ? { mode: 'flow', flow: { workflowId } } : {}) });
  return runs.create({ story: trackers.ticketToStory(ticket, tracker.provider.label), title: `${ticket.key} ${ticket.summary}${resumed ? ' (reply)' : ''}`, ...opts,
    source: { ...ticketSource(tracker, ticket, 'polling'), commentCount: ticket.commentCount ?? null, resumed },
    // The team's agents read the whole ticket discussion: keep the ticket text as it is (no prompt optimizer).
    optimizePrompt: workflowId ? false : wantsOptimize({}, true) });
}

/** The one project. An id in the request must be that project's id (or empty). */
function getProject(id) {
  const project = settings.defaultProject();
  if (!project) throw httpError(400, 'No project yet: set "repoPath" in project.config.json and restart the server');
  if (id && String(id) !== project.id) throw httpError(404, 'Project not found');
  return project;
}

/**
 * Project setup: install the framework skills into the repo and analyse its tech stack with parallel agents
 * (Installer + 4 Scouts at the same time, then 4 Context Writers at the same time).
 */
async function startSetup(project, opts = {}) {
  const existing = runs.findActiveSetup(project.id);
  if (existing) throw httpError(409, `Setup is already running for ${project.name}`);
  // Every setup refreshes the copied framework files to the latest version and runs /ai-context-update in chunks.
  // Steps come from the project's setup flow (or the global default); opts.flow overrides it for this one run.
  const flow = opts.flow ? require('./lib/setup-flow').normalize(opts.flow, settings.setupFlowOf(project)) : settings.setupFlowOf(project);
  const run = runs.create({
    title: `Setup: ${project.name}`,
    story: [`Project setup for "${project.name}" (${project.repoPath}):`,
      flow.installer ? '- install / update the AI framework skills (skipped when already up to date; edited files and the project\'s own skills untouched)' : '',
      flow.scouts.length ? `- analyse the tech stack with ${flow.scouts.length} parallel scout(s)` : '',
      flow.writeContext && require('./lib/setup-flow').isSolo(flow)
        ? `- run the framework's own /ai-context-update${flow.contextMode === 'full' ? ' --full' : ''} in one session${flow.skipUnchanged ? ' (skipped when no product code changed since the last audit)' : ''}${flow.approveBeforeWrite ? ', after your approval' : ''}` : '',
      flow.writeContext && !require('./lib/setup-flow').isSolo(flow) ? `- run /ai-context-update (${flow.contextMode === 'auto' ? 'mode chosen by the skill' : 'Full Audit'}) in ${flow.chunks} parallel chunk(s)${flow.approveBeforeWrite ? ', after your approval' : ''}` : '',
      flow.finalCheck ? '- check the context across files and record the audit baseline' : ''].filter(Boolean).join('\n'),
    projectId: project.id, repoPath: project.repoPath, mode: 'setup', permissionMode: 'acceptEdits', model: project.model,
    source: { type: 'setup' },
    setup: { flow, projectName: project.name },
  });
  if (opts.buildContext !== false) contextAfterSetup.add(run.id);
  await runs.start(run);
  return run;
}

// AGENTOVIX .NET: setup only installs the claude-agents-kit. The project context (docs/project-context/*.md) is written by
// the kit's project-context + db-mapper agents, so "Refresh project context" / first-start setup chains the KD-BuildProjectContext
// workflow once the setup completed (pass setup option buildContext: false to skip it).
const CONTEXT_WORKFLOW = 'wf_kd_build_project_context';
const contextAfterSetup = new Set();
function startContextWorkflow(project) {
  if (!settings.getWorkflow(CONTEXT_WORKFLOW)) settings.reloadWorkflows(project.id); // installed by the setup just now
  if (!settings.getWorkflow(CONTEXT_WORKFLOW)) throw new Error(`workflow ${CONTEXT_WORKFLOW} is not installed in ${project.repoPath}/.claude/workflows`);
  const opts = runOptions({ projectId: project.id, action: 'develop', mode: 'flow', flow: { workflowId: CONTEXT_WORKFLOW } }, { permissionMode: 'acceptEdits' });
  const run = runs.create({
    title: `Build project context: ${project.name}`,
    story: 'Build (or refresh) the project context: read the complete workspace and write docs/project-context/*.md as your instructions describe. Write only under docs/project-context/.',
    ...opts, permissionMode: 'acceptEdits', source: { type: 'setup-context' },
  });
  return runs.start(run).then(() => run);
}
runs.onStatus((run) => {
  if (run.mode !== 'setup' || !contextAfterSetup.has(run.id) || !['completed', 'failed', 'stopped'].includes(run.status)) return;
  contextAfterSetup.delete(run.id);
  if (run.status !== 'completed') return;
  const project = settings.getProject(run.projectId);
  if (!project) return;
  setImmediate(() => startContextWorkflow(project)
    .then((r) => console.log(`  Project context: started "KD-BuildProjectContext" for ${project.name} (chat ${r.id}).`))
    .catch((e) => console.warn(`  Project context was not started for ${project.name}: ${e.message}. Run the "KD-BuildProjectContext" workflow from Workflows.`)));
});

function getRun(id) {
  const run = runs.runs.get(id);
  if (!run) throw httpError(404, 'Run not found');
  return run;
}

/**
 * Server-sent events. Run events carry `id: <seq>`: a reconnecting EventSource sends Last-Event-ID (or a client passes
 * ?since=<last seq it has>), and only newer events are replayed, so nothing is shown twice.
 */
function sse(req, res, initial, set, url) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const raw = String(req.headers['last-event-id'] ?? url?.searchParams.get('since') ?? '').trim();
  const after = /^\d{1,12}$/.test(raw) ? Number(raw) : -1;
  for (const ev of initial) {
    if (Number.isFinite(ev.seq)) { if (ev.seq > after) res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`); }
    else res.write(`data: ${JSON.stringify(ev)}\n\n`);
  }
  set.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => { clearInterval(ping); set.delete(res); });
}

// ---------- webhook ----------
// Each project has its own webhook URL; the token decides which project the chat belongs to.
const webhookHits = [];
async function handleWebhook(req, res, tokenFromPath) {
  const url = new URL(req.url, 'http://x');
  const project = settings.projectByToken(tokenFromPath || req.headers['x-webhook-token']);
  if (!project) return send(res, 401, { error: 'Invalid webhook token' });
  const now = Date.now();
  while (webhookHits.length && now - webhookHits[0] > 3600e3) webhookHits.shift();
  if (webhookHits.length >= 30) return send(res, 429, { error: 'Too many webhook runs this hour' });

  const b = await readBody(req);
  const wait = single.wantsWait(b, url);
  const t = typeof b.ticket === 'object' && b.ticket ? b.ticket : {};
  const issue = typeof b.issue === 'object' && b.issue ? b.issue : {}; // GitHub / Jira webhook payloads
  let title = String(b.title || b.summary || t.summary || issue.title || issue.fields?.summary || '').trim();
  let story = String(b.story || b.description || b.body || t.description || issue.body || '').trim();
  const rawId = b.ticket_id ?? b.ticket_key ?? b.ticket_number ?? b.key ?? b.number ?? t.id ?? t.key ?? t.number ??
    issue.key ?? issue.number ?? b.object_attributes?.iid ?? b.resource?.workItemId ?? b.resource?.id ??
    (title.match(/\b([A-Z][A-Z0-9_]+-\d+)\b/) || title.match(/#(\d+)/) || [])[1];
  const ticketId = /^[A-Za-z0-9._#-]{1,60}$/.test(String(rawId ?? '')) ? String(rawId).replace(/^#/, '') : null;

  let source = { type: 'webhook' };
  if (ticketId) {
    const existing = runs.findActiveForTicket(project.id, ticketId);
    if (existing) return wait ? webhookWait(req, res, existing, b, { duplicate: true }) : send(res, 200, { ...webhookResult(existing, false), duplicate: true });
    let tracker = null;
    try { tracker = settings.trackerOf(project); } catch { /* no ticket source: use the payload text */ }
    if (tracker) {
      try {
        const ticket = await trackers.getTicket(tracker.conn, tracker.scope, ticketId);
        const blocked = trackers.workBlocked(tracker.conn, ticket);
        if (blocked) return send(res, 409, { error: blocked, skipped: true });
        const again = runs.findActiveForTicket(project.id, ticket.id);
        if (again) return wait ? webhookWait(req, res, again, b, { duplicate: true }) : send(res, 200, { ...webhookResult(again, false), duplicate: true });
        title = `${ticket.key} ${ticket.summary}`;
        story = trackers.ticketToStory(ticket, tracker.provider.label);
        source = ticketSource(tracker, ticket, 'webhook');
      } catch (e) {
        if (!story) return send(res, 502, { error: `Could not fetch ticket ${ticketId}: ${e.message}` });
        source = { type: 'webhook', id: ticketId };
      }
    } else source = { type: 'webhook', id: ticketId };
  }
  if (!story && title) story = title;
  // Payload text (no ticket fetched): keep the title, it is often the most important line ("Parents cannot see grades").
  else if (title && source.type !== 'ticket' && !story.includes(title)) story = `${title}\n\n${story}`;
  if (!story) return send(res, 400, { error: 'Payload needs "story"/"description" text, or a ticket ID ("ticket_id", "key" or "ticket_number")' });

  const w = project.webhook;
  // The project decides what a webhook does (develop / fix / plan / investigate); a payload may ask for another one.
  const action = actions.pick(String(b.action || b.cc_action || '').toLowerCase(), w.action || 'develop');
  // AGENTOVIX .NET: a webhook runs the kit workflow (project.config.json "webhook.workflow"; a payload may name another one)
  const wfId = /^[A-Za-z0-9_.-]{1,60}$/.test(String(b.workflow || '')) ? String(b.workflow) : single.config().webhook.workflow;
  if (!settings.getWorkflow(wfId)) settings.reloadWorkflows(project.id); // workflow files added outside the app (e.g. by setup)
  const opts = runOptions({ projectId: project.id, action, mode: 'flow', flow: { workflowId: wfId } }, { permissionMode: w.permissionMode });
  let run;
  try {
    run = runs.create({ story, title, ...opts, source, optimizePrompt: wantsOptimize(b, true) });
  } catch (e) {
    if (/workflow/i.test(e.message)) return send(res, 409, { error: `Workflow "${wfId}" is not available in this project: run project setup (it installs the claude-agents-kit workflows), or send "workflow" with an id from Workflows. (${e.message})` });
    throw e;
  }
  webhookHits.push(now);
  if (wait) return webhookWait(req, res, run, b);
  if (w.autoStart) await runs.start(run);
  return send(res, 202, { ...webhookResult(run, false), project: project.name, action: run.action });
}

/** The chat as a webhook caller sees it (status, stages, verdicts, PR link; the report once it finished). */
const webhookResult = (run, withReport = true) => single.result(run, { report: { data: (r) => runs.reportOf(r), markdown: report.markdown }, port: PORT, withReport });

/** "wait": start the chat if needed, hold the request until it ends / needs a person / times out, then answer. */
async function webhookWait(req, res, run, body, extra = {}) {
  if (run.status === 'pending') await runs.start(run);
  const why = await single.waitFor(runs, run.id, single.waitMs(body), req);
  if (why === 'closed') return; // the caller went away; the chat keeps running
  const current = runs.runs.get(run.id) || run;
  // 200: finished, stopped for clarification, or waiting for a person (answer / Continue in the app). 202: still running.
  return send(res, why === 'timeout' ? 202 : 200, { ...webhookResult(current), ...extra, wait: why });
}

/** GET /api/webhook/<token>/runs/<id>: status and result of a chat this webhook started (same token, same project). */
function handleWebhookStatus(req, res, token, id) {
  const project = settings.projectByToken(token || req.headers['x-webhook-token']);
  if (!project) return send(res, 401, { error: 'Invalid webhook token' });
  const run = runs.runs.get(String(id || ''));
  if (!run || run.projectId !== project.id) return send(res, 404, { error: 'Chat not found for this webhook' });
  return send(res, 200, webhookResult(run));
}

/** What a chat remembers about the ticket it came from. */
function ticketSource(tracker, ticket, via) {
  return { type: 'ticket', via, provider: tracker.conn.provider, providerLabel: tracker.provider.label, connection: tracker.conn.name,
    id: ticket.id, key: ticket.key, url: ticket.url };
}

// ---------- routes ----------
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

async function handle(req, res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  // DNS-rebinding guard: a web page that points its own domain at 127.0.0.1 must not reach this API (it can run code).
  if (!ALLOWED_HOSTS.has(String(req.headers.host || '').toLowerCase())) return send(res, 421, { error: 'Unknown host. Open the app at http://127.0.0.1:' + PORT });
  const url = new URL(req.url, `http://${req.headers.host}`);
  const parts = url.pathname.split('/').filter(Boolean);
  const isApi = parts[0] === 'api';
  if (isApi) res.setHeader('Cache-Control', 'no-store');

  if (isApi && parts[1] === 'webhook' && req.method === 'POST') return handleWebhook(req, res, parts[2]);
  if (isApi && parts[1] === 'webhook' && req.method === 'GET' && parts[3] === 'runs' && parts[4]) return handleWebhookStatus(req, res, parts[2], decodeURIComponent(parts[4]));

  // CSRF guard: browser writes to the API must come from this page.
  if (isApi && req.method !== 'GET') {
    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}`) return send(res, 403, { error: 'Cross-origin request refused' });
  }

  // Git per project / per chat (agent B's lib/git-routes.js); after the host and CSRF guards, before projects/runs.
  if (isApi && gitRoutes && await gitRoutes.handle(req, res, parts, { send, readBody, runs, settings })) return;

  if (isApi) {
    const route = `${req.method} /${parts.slice(1).join('/')}`;

    if (route === 'GET /config') return send(res, 200, { ...settings.publicView(), singleProject: true, edition: '.NET' });
    // Re-read the Windows certificate store, e.g. after installing the company root CA.
    if (route === 'POST /certificates/reload') { await net.ensureSystemCas(true); return send(res, 200, net.status()); }

    // Folder browser (directories only) for "use Claude in any folder"
    if (route === 'GET /folders') {
      const dir = url.searchParams.get('path');
      if (!dir) return send(res, 200, { ...folders.roots(), recent: settings.get().recentRepos || [] });
      const out = folders.list(dir, { hidden: url.searchParams.get('hidden') === '1' });
      const p = settings.projectContaining(out.path);
      return send(res, 200, { ...out, project: p ? { id: p.id, name: p.name } : null, unsafe: folders.unsafeReason(out.path) });
    }
    if (route === 'PUT /settings') { settings.update(await readBody(req)); return send(res, 200, settings.publicView()); }

    // Custom agents and n8n-style workflows (the Workflows page)
    for (const [kind, create, update, remove] of [['agents', settings.createAgent, settings.updateAgent, settings.deleteAgent], ['workflows', settings.createWorkflow, settings.updateWorkflow, settings.deleteWorkflow], ['deploy-targets', settings.createDeployTarget, settings.updateDeployTarget, settings.deleteDeployTarget], ['skills', settings.createSkill, settings.updateSkill, settings.deleteSkill]]) {
      if (parts[1] !== kind || parts[3]) continue;
      if (req.method === 'POST' && !parts[2]) { const made = create(await readBody(req)); return send(res, 201, { ...settings.publicView(), createdId: made.id }); }
      if (req.method === 'PUT' && parts[2]) { update(parts[2], await readBody(req)); return send(res, 200, settings.publicView()); }
      if (req.method === 'DELETE' && parts[2]) { remove(parts[2]); return send(res, 200, settings.publicView()); }
    }

    // Skills: which custom agents have this skill
    if (req.method === 'PUT' && parts[1] === 'skills' && parts[2] && parts[3] === 'agents' && !parts[4]) {
      settings.setSkillAgents(parts[2], (await readBody(req)).agents);
      return send(res, 200, settings.publicView());
    }

    // Agent memory: lessons each agent learned per project (the Memory page)
    if (parts[1] === 'memory' && parts[2]) {
      if (!settings.getProject(parts[2])) throw httpError(404, 'Project not found');
      const pid = parts[2], key = parts[3], noteId = parts[4];
      if (key && !memory.BUILTIN.includes(key) && !settings.customAgents().some((a) => a.id === key) && !require('./lib/framework-agents').list(settings.getProject(pid).repoPath).some((a) => a.team && a.id === key)) throw httpError(404, 'Agent not found');
      if (req.method === 'GET' && !key) return send(res, 200, memory.view(pid));
      if (req.method === 'POST' && key && !noteId) { memory.add(pid, key, (await readBody(req)).text); return send(res, 201, memory.view(pid)); }
      if (req.method === 'PUT' && key && noteId && !parts[5]) { memory.update(pid, key, noteId, await readBody(req)); return send(res, 200, memory.view(pid)); }
      if (req.method === 'DELETE' && key && noteId && !parts[5]) { memory.remove(pid, key, noteId); return send(res, 200, memory.view(pid)); }
      if (req.method === 'DELETE' && key && !noteId) { memory.clear(pid, key); return send(res, 200, memory.view(pid)); }
    }

    // Deployments: test a saved target without deploying
    if (req.method === 'POST' && parts[1] === 'deploy-targets' && parts[2] && parts[3] === 'test' && !parts[4]) {
      const t = settings.getDeployTarget(parts[2]);
      if (!t) throw httpError(404, 'Deployment not found');
      return send(res, 200, await deploy.test(t));
    }

    // Projects
    if (route === 'POST /projects') {
      const body = await readBody(req);
      single.assertCanCreate(settings); // AGENTOVIX .NET: one project
      const project = settings.createProject(body);
      const setupRun = body.setup && body.setup.run !== false ? await startSetup(project, body.setup) : null;
      return send(res, 201, { ...settings.publicView(), createdId: project.id, setupRunId: setupRun?.id || null });
    }
    if (parts[1] === 'projects' && parts[2]) {
      const id = parts[2];
      if (req.method === 'POST' && parts[3] === 'setup') {
        const project = getProject(id);
        const run = await startSetup(project, await readBody(req));
        return send(res, 201, runs.summary(run));
      }
      // Skills page, per project: the skills in its repo (installed by setup or its own) and suggestions for its tech stack.
      if (req.method === 'GET' && parts[3] === 'skills' && !parts[4]) {
        const project = settings.getProject(id);
        if (!project) throw httpError(404, 'Project not found');
        return send(res, 200, {
          projectId: id, setupDone: Boolean(project.setup?.tech), setupAt: project.setup?.at || null,
          repoSkills: repoSkills.list(project.repoPath, project.setup?.install),
          suggestions: skillSuggest.suggest(project.setup?.tech, settings.skills(), id),
        });
      }
      if (req.method === 'PUT' && !parts[3]) { settings.updateProject(id, await readBody(req)); return send(res, 200, settings.publicView()); }
      // One project: it is set up from project.config.json and cannot be deleted from the app.
      if (req.method === 'DELETE' && !parts[3]) throw httpError(409, 'This server works with one project: edit it, or change project.config.json');
      // Built-in token-optimizer skill → <repo>/.claude/skills/token-optimizer/SKILL.md (a different copy is kept unless overwrite).
      if (req.method === 'POST' && parts[3] === 'token-skill' && !parts[4]) {
        const project = getProject(id);
        const b = await readBody(req);
        return send(res, 200, tokens.installSkill(project.repoPath, { overwrite: b.overwrite === true || b.overwrite === 'true' }));
      }
      // Sandbox database (Edit project): the project.config.json "database" block every agent gets, for checking and testing.
      if (parts[3] === 'database') {
        const localDb = require('./lib/local-db');
        const project = getProject(id);
        const view = () => ({ ...localDb.publicCentral(project.repoPath), testLogin: localDb.publicTestLogin() });
        if (req.method === 'GET' && !parts[4]) return send(res, 200, view());
        if (req.method === 'PUT' && !parts[4]) { localDb.saveCentral(await readBody(req)); return send(res, 200, view()); }
        if (req.method === 'POST' && parts[4] === 'test') return send(res, 200, await localDb.testCentral(project.repoPath, await readBody(req)));
        // Test logins for the playwright-tester (project.config.json "testLogin"), saved apart from the database.
        if (req.method === 'PUT' && parts[4] === 'test-login') { localDb.saveTestLogin(await readBody(req)); return send(res, 200, view()); }
      }
      if (req.method === 'POST' && parts[3] === 'rotate-webhook-token') { settings.rotateWebhookToken(id); return send(res, 200, settings.publicView()); }
      // Webhook tokens are not in /api/config: the full URL is revealed for one project, on request (same-origin POST only).
      if (req.method === 'POST' && parts[3] === 'webhook-url') return send(res, 200, { path: settings.webhookPath(id) });
    }
    if (route === 'GET /stream') return sse(req, res, [], runs.listeners);

    // Repository setup for a project: existing folder, clone a remote, or create a new repository
    if (route === 'POST /repo/setup') {
      const b = await readBody(req);
      const unsafe = folders.unsafeReason(String(b.repoPath || '.'));
      if (unsafe) throw httpError(400, `That folder is ${unsafe}: pick a project folder`);
      return send(res, 200, await gitops.setupRepo(b));
    }

    // Project agents (<repo>/.claude/agents/<slug>.md): create, edit (instructions, model, run options), delete.
    // ?project=<id> picks the project; without it the framework template (ai-framework/.claude/agents) is edited.
    if (parts[1] === 'team-agents' && !parts[3]) {
      const fa = require('./lib/framework-agents');
      const pid = projectParam(url);
      const p = pid ? settings.getProject(pid) : null;
      if (pid && !p) throw httpError(404, 'Project not found');
      if (req.method === 'POST' && !parts[2]) {
        if (!p) throw httpError(400, 'Pick the project the agent belongs to');
        const made = fa.saveTeamAgent('', await readBody(req), p.repoPath, { create: true });
        settings.reloadWorkflows(p.id);
        return send(res, 201, { ...settings.publicView(), createdId: made?.id });
      }
      if (req.method === 'PUT' && parts[2]) {
        fa.saveTeamAgent(decodeURIComponent(parts[2]), await readBody(req), p?.repoPath || null);
        return send(res, 200, settings.publicView());
      }
      if (req.method === 'DELETE' && parts[2]) {
        const slug = decodeURIComponent(parts[2]);
        const users = p ? settings.workflows().filter((w) => w.projectId === p.id && w.nodes.some((n) => n.agent === `fw_agent-${slug}`)) : [];
        if (users.length) throw httpError(409, `This agent is used by: ${users.map((w) => w.name).join(', ')}. Remove it from those workflows first.`);
        fa.deleteTeamAgent(slug, p?.repoPath || null);
        return send(res, 200, settings.publicView());
      }
    }

    // Ready-made workflows suited to the project (.NET, web app, other); create one from a template.
    if (route === 'GET /workflow-templates') {
      const p = settings.getProject(projectParam(url));
      if (!p) throw httpError(400, 'Add a project first');
      return send(res, 200, { projectId: p.id, kind: templates.kindOf(p), templates: templates.list(p, settings.workflowAgentsOf(p.id)) });
    }
    if (req.method === 'POST' && parts[1] === 'workflow-templates' && parts[2] && !parts[3]) {
      const p = settings.getProject(projectParam(url));
      if (!p) throw httpError(400, 'Add a project first');
      const t = templates.list(p, settings.workflowAgentsOf(p.id)).find((x) => x.id === parts[2]);
      if (!t) throw httpError(404, 'Template not found');
      if (!t.available) throw httpError(400, t.missing);
      const made = settings.createWorkflow({ ...t.workflow, projectId: p.id, name: uniqueName(t.workflow.name, settings.workflows().filter((w) => w.projectId === p.id)) });
      return send(res, 201, { ...settings.publicView(), createdId: made.id });
    }

    // Suggestions for a workflow while it is being built (fast model first, then Sonnet): read-only advice.
    // Skills page: the AI framework's own skills, read-only (read live from ai-framework/.claude/skills).
    if (route === 'GET /framework-skills') return send(res, 200, { skills: repoSkills.framework() });
    // Agents page: the skills a project's agents can use (library + repo skills), and a test run of one agent on given input.
    if (route === 'GET /agent-skills') {
      const p = settings.getProject(projectParam(url));
      if (!p) throw httpError(400, 'Pick a project');
      return send(res, 200, { skills: require('./lib/agent-skills').catalog(settings, p).map(({ instructions, ...s }) => ({ ...s, size: instructions.length })) });
    }
    // Confidence per agent of a project: from its finished steps in past chats (their CONFIDENCE line) and its last test.
    if (route === 'GET /agent-stats') {
      const pid = projectParam(url);
      if (!settings.getProject(pid)) throw httpError(400, 'Pick a project');
      const out = {};
      for (const r of runs.runs.values()) {
        if (r.projectId !== pid) continue;
        for (const st of r.flow?.stages || []) {
          const slug = /^fw_agent-(.+)$/.exec(st.agent || '')?.[1];
          if (!slug || st.supersededBy || st.status !== 'done') continue;
          const a = (out[slug] ||= { runs: 0, scores: [], lastConfidence: null, lastRunAt: 0, test: null });
          a.runs++;
          if (st.humanEstimate) { a.humanHours = (a.humanHours || 0) + st.humanEstimate.hours; a.aiMs = (a.aiMs || 0) + st.humanEstimate.aiMs; a.estimates = (a.estimates || 0) + 1; }
          if (Number.isFinite(st.confidence?.score)) a.scores.push(st.confidence.score);
          if ((st.endedAt || 0) > a.lastRunAt) { a.lastRunAt = st.endedAt || 0; a.lastConfidence = st.confidence?.score ?? a.lastConfidence; }
        }
      }
      const tests = require('./lib/agent-test').scores();
      for (const [k, t] of Object.entries(tests)) { const [p2, slug] = k.split(':'); if (p2 === pid) (out[slug] ||= { runs: 0, scores: [], lastConfidence: null, lastRunAt: 0, test: null }).test = t; }
      for (const a of Object.values(out)) { a.avgConfidence = a.scores.length ? Math.round(a.scores.reduce((x, y) => x + y, 0) / a.scores.length) : null; delete a.scores; }
      return send(res, 200, { agents: out });
    }
    if (req.method === 'POST' && parts[1] === 'team-agents' && parts[2] && parts[3] === 'test' && !parts[4]) {
      return send(res, 200, await require('./lib/agent-test').run(settings, projectParam(url), decodeURIComponent(parts[2]), await readBody(req)));
    }
    // New agent dialog: draft the rest of an agent from its name (Haiku). Advice only; the dialog fills untouched fields.
    if (route === 'POST /agents/draft') return send(res, 200, await require('./lib/agent-draft').draft(await readBody(req), settings));
    // Agent dialog: handoff details proposed from the instructions (Haiku, when the instructions box loses focus).
    if (route === 'POST /agents/handoff') return send(res, 200, await require('./lib/handoff-from-instructions').suggest(await readBody(req), settings));
    // Workflows page: a flow described in plain words → steps and connectors (Sonnet), opened as an unsaved draft.
    if (route === 'POST /workflows/from-text') return send(res, 200, await require('./lib/workflow-from-text').build(await readBody(req), settings));
    if (route === 'POST /workflows/suggest') {
      const b = await readBody(req);
      return send(res, 200, await suggest.run(b, settings));
    }

    // Ticket polling (replaces schedules): settings + live status
    // Usage telemetry: per user / project / chat / agent / model / workflow / source / tool / day (?from=&to=&project=&user=&chat=)
    if (route === 'GET /telemetry' || route === 'GET /telemetry.csv') {
      const q = url.searchParams;
      const filter = { from: Number(q.get('from')) || 0, to: Number(q.get('to')) || Date.now(), projectId: q.get('project') || '', user: q.get('user') || '', chatId: q.get('chat') || '' };
      if (route === 'GET /telemetry') {
        // Human vs AI: the framework's review overhead (share of the manual estimate a person still spends reviewing and
        // testing AI work) from the project's ai-instructions/config/cost-config.json; 30 % like the framework's default.
        let reviewOverheadPct = 30;
        const p = filter.projectId ? settings.getProject(filter.projectId) : settings.projects()[0];
        try { const c = JSON.parse(fs.readFileSync(path.join(p.repoPath, 'ai-instructions', 'config', 'cost-config.json'), 'utf8')); if (Number.isFinite(c.reviewOverheadPct)) reviewOverheadPct = Math.max(0, Math.min(100, c.reviewOverheadPct)); } catch { /* default */ }
        return send(res, 200, { ...telemetry.report(filter), reviewOverheadPct });
      }
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="flowvane-ai-usage.csv"', 'Cache-Control': 'no-store' });
      return res.end(telemetry.csv(filter));
    }

    // PR watcher of a project: its watched PRs, and "check now"
    if (parts[1] === 'projects' && parts[2] && parts[3] === 'pr-watch' && !parts[4]) {
      if (!settings.getProject(parts[2])) throw httpError(404, 'Project not found');
      if (req.method === 'GET') return send(res, 200, prWatch.view(parts[2]));
      if (req.method === 'POST') { await prWatch.check(parts[2]); return send(res, 200, prWatch.view(parts[2])); }
    }

    // Ticket settings are per project: ?project=<id>
    const pollPid = projectParam(url);
    if (route === 'GET /polling') return send(res, 200, poller.view(pollPid));
    if (route === 'PUT /polling') {
      settings.updatePolling(pollPid, await readBody(req));
      poller.kick(pollPid);
      return send(res, 200, { ...settings.publicView(), pollStatus: poller.view(pollPid) });
    }
    if (route === 'GET /polling/statuses') {
      const project = settings.getProject(pollPid);
      const t = project && settings.trackerOf(project);
      if (!t) throw httpError(400, 'Set the project\'s ticket source first');
      return send(res, 200, { statuses: await trackers.statuses(t.conn, t.scope) });
    }
    if (route === 'POST /polling/run') {
      const result = await poller.poll(pollPid, 'manual');
      if (result.error) throw httpError(502, result.error);
      return send(res, 200, { result, pollStatus: poller.view(pollPid) });
    }

    // Ticket connections (Assembla, Jira, GitHub, GitLab, Azure DevOps, generic REST) with any supported auth
    if (route === 'POST /connections') {
      const c = settings.createConnection(await readBody(req));
      return send(res, 201, { ...settings.publicView(), createdId: c.id });
    }
    if (parts[1] === 'connections' && parts[2]) {
      const id = parts[2];
      if (req.method === 'PUT' && !parts[3]) { settings.updateConnection(id, await readBody(req)); return send(res, 200, settings.publicView()); }
      if (req.method === 'DELETE' && !parts[3]) { settings.deleteConnection(id); return send(res, 200, settings.publicView()); }
      if ((req.method === 'POST' && parts[3] === 'test') || (req.method === 'GET' && parts[3] === 'scopes')) {
        const conn = settings.getConnection(id);
        if (!conn) throw httpError(404, 'Connection not found');
        const scopes = await trackers.listScopes(conn);
        return send(res, 200, { ok: true, scopes: scopes.slice(0, 300) });
      }
    }

    // Tickets of a project (through its connection + scope)
    if (route === 'GET /tickets') {
      const project = getProject(projectParam(url));
      const t = settings.trackerOf(project);
      const page = await trackers.listTickets(t.conn, t.scope, { filter: url.searchParams.get('filter'), cursor: url.searchParams.get('cursor') });
      return send(res, 200, { ...page, provider: t.provider.label, scope: t.scope, connection: t.conn.name });
    }
    if (route === 'POST /tickets/run') {
      const body = await readBody(req);
      const project = getProject(body.projectId);
      const t = settings.trackerOf(project);
      const ticketId = String(body.ticketId || '');
      const existing = runs.findActiveForTicket(project.id, ticketId);
      if (existing) return send(res, 200, { ...runs.summary(existing), duplicate: true });
      const ticket = await trackers.getTicket(t.conn, t.scope, ticketId);
      const blocked = trackers.workBlocked(t.conn, ticket);
      if (blocked) throw httpError(409, blocked);
      // "12" and "PROJ-12" are the same Jira issue: check again with the ID the ticket system returned.
      const again = runs.findActiveForTicket(project.id, ticket.id);
      if (again) return send(res, 200, { ...runs.summary(again), duplicate: true });
      const opts = runOptions(body);
      const extra = String(body.extra || '').slice(0, 20000);
      const story = trackers.ticketToStory(ticket, t.provider.label) + (extra ? `\n\nAdditional notes:\n${extra}` : '');
      const run = runs.create({ story, title: `${ticket.key} ${ticket.summary}`, ...opts, source: ticketSource(t, ticket, 'ui'), optimizePrompt: wantsOptimize(body, true) });
      settings.rememberRepo(opts.repoPath);
      await runs.start(run);
      return send(res, 201, runs.summary(run));
    }

    // Several tickets at once: one chat per ticket (in Multi-agent mode each chat runs its own agent team),
    // queued so that at most `maxParallel` work at the same time.
    if (route === 'POST /tickets/run-batch') {
      const body = await readBody(req);
      const project = getProject(body.projectId);
      const t = settings.trackerOf(project);
      if (!t) throw httpError(400, `${project.name} has no ticket source`);
      const ids = [...new Set((Array.isArray(body.ticketIds) ? body.ticketIds : []).map((x) => String(x || '').trim()).filter(Boolean))];
      if (!ids.length) throw httpError(400, 'Select at least one ticket');
      if (ids.length > batches.MAX_TICKETS) throw httpError(400, `At most ${batches.MAX_TICKETS} tickets per batch`);
      const opts = runOptions({ ...body, projectId: project.id }); // validates mode/permissions/folder once for all
      const extra = String(body.extra || '').slice(0, 20000);
      const skipped = [], failed = [], fetched = [];
      // Fetch the tickets, four at a time.
      const queue = [...ids];
      await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
        for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
          const before = runs.findActiveForTicket(project.id, id);
          if (before) { skipped.push({ id, runId: before.id, reason: 'already has an active chat' }); continue; }
          try { fetched.push({ id, ticket: await trackers.getTicket(t.conn, t.scope, id) }); } catch (e) { failed.push({ id, error: e.message }); }
        }
      }));
      fetched.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)); // keep the order the user picked
      const batchId = crypto.randomBytes(6).toString('hex');
      // "12" and "PROJ-12" are the same ticket: check again with the IDs the ticket system returned.
      const todo = [];
      for (const { id, ticket } of fetched) {
        const dup = runs.findActiveForTicket(project.id, ticket.id);
        const blocked = trackers.workBlocked(t.conn, ticket);
        if (blocked) skipped.push({ id, reason: blocked });
        else if (dup) skipped.push({ id, runId: dup.id, reason: 'already has an active chat' });
        else if (todo.some((x) => String(x.ticket.id) === String(ticket.id))) skipped.push({ id, reason: 'selected twice' });
        else todo.push({ id, ticket });
      }
      if (!todo.length) return send(res, 200, { batch: null, created: [], skipped, failed });
      const created = todo.map(({ ticket }, i) => runs.create({
        story: trackers.ticketToStory(ticket, t.provider.label) + (extra ? `\n\nAdditional notes:\n${extra}` : ''),
        title: `${ticket.key} ${ticket.summary}`, ...opts,
        source: { ...ticketSource(t, ticket, 'batch'), batchId, batchIndex: i + 1, batchTotal: todo.length },
        optimizePrompt: wantsOptimize(body, true),
      }));
      const batch = batches.create({ id: batchId, projectId: project.id, title: `${created.length} ${t.provider.label} tickets`,
        maxParallel: body.maxParallel, runIds: created.map((r) => r.id), action: opts.action, mode: opts.mode });
      settings.rememberRepo(opts.repoPath);
      await batches.pump(batch);
      return send(res, 201, { batch: batches.view(batch), created: created.map(runs.summary), skipped, failed });
    }
    if (route === 'GET /batches') return send(res, 200, batches.list());
    if (parts[1] === 'batches' && parts[2] && req.method === 'POST' && ['pause', 'resume', 'stop'].includes(parts[3])) {
      const id = parts[2], act = parts[3];
      const b = act === 'stop' ? batches.stop(id) : batches.setPaused(id, act === 'pause');
      if (!b) throw httpError(404, 'Batch not found');
      return send(res, 200, batches.view(b));
    }

    // Prompt optimizer: story → compact brief + plan, for the user to review before starting (nothing is started here).
    if (route === 'POST /prompt/optimize') {
      const body = await readBody(req);
      const story = String(body.story ?? '');
      if (!story.trim()) throw httpError(400, 'Story is required');
      if (story.length > 200000) throw httpError(400, 'The story is too long');
      const project = settings.defaultProject();
      const action = actions.pick(body.action);
      const mode = actions.ACTIONS[action].readOnly ? 'direct' : settings.RUN_MODES.includes(body.mode) ? body.mode : (project?.mode || 'direct');
      if (optimizing >= MAX_OPTIMIZING) throw httpError(429, 'The prompt optimizer is busy: try again in a moment');
      optimizing++;
      let current = null;
      res.on('close', () => { if (!res.writableFinished) current?.cancel?.(); }); // the browser gave up: stop the call
      try {
        const out = await promptOptimizer.optimize({
          story, title: typeof body.title === 'string' ? body.title : '', project, action, mode,
          flow: mode === 'flow' ? (({ agents, ...fo }) => ({ ...fo, agents: agentsLib.normalizeAgents(agents) }))(flowOptions(body.flow)) : null,
          model: runs.optimizerModel(), onProc: (p) => { current = p; },
        });
        delete out.cancelled;
        return send(res, 200, out);
      } finally { optimizing--; }
    }
    // Estimated tokens saved by prompt optimization (Usage page). ?project=<id> narrows it to one project.
    // Claude plan and 5-hour / weekly limits (from Claude Code's own rate-limit reports; see lib/claude-limits.js).
    if (route === 'GET /usage/claude') return send(res, 200, require('./lib/claude-limits').get());
    if (route === 'GET /usage/savings') return send(res, 200, runs.savings(projectParam(url) || null));

    // Runs
    if (route === 'GET /runs') return send(res, 200, runs.list());
    if (route === 'POST /runs') {
      const body = await readBody(req);
      const story = String(body.story || '').trim();
      if (!story) throw httpError(400, 'Story is required');
      const opts = runOptions(body);
      // promptOpt: the user reviewed the optimized prompt (story = that text); optimizePrompt: optimize at start.
      const promptOpt = body.promptOpt && typeof body.promptOpt === 'object' ? body.promptOpt : null;
      const run = runs.create({ story, title: typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 100) : undefined,
        ...opts, source: { type: 'ui' }, promptOpt, optimizePrompt: !promptOpt && uiWantsOptimize(body, story) });
      settings.rememberRepo(opts.repoPath);
      if (body.start !== false) await runs.start(run);
      return send(res, 201, runs.summary(run));
    }
    if (parts[1] === 'runs' && parts[2]) {
      const run = getRun(parts[2]);
      const action = parts[3] || '';
      if (req.method === 'GET' && !action) return send(res, 200, { ...runs.summary(run), story: run.story, originalStory: run.originalStory || null, tokenSavings: run.tokenSavings || null });
      if (req.method === 'DELETE' && !action) { runs.remove(run); return send(res, 200, { ok: true }); }
      if (req.method === 'GET' && action === 'events') return sse(req, res, run.events, run.clients, url);
      // Developer options: the exact Claude commands, sub-agent calls, and the prompt of one turn.
      if (req.method === 'GET' && action === 'dev' && !parts[4]) return send(res, 200, runs.devInfo(run));
      if (req.method === 'GET' && action === 'dev' && parts[4] === 'prompt' && parts[5] && !parts[6]) {
        const text = runs.turnPrompt(run, parts[5]);
        if (text === null) throw httpError(404, 'No prompt saved for that turn');
        return send(res, 200, { turn: parts[5], prompt: text });
      }
      // The chat report (Report tab): structured data + Markdown; report.md downloads it.
      if (req.method === 'GET' && action === 'report' && !parts[4]) { const data = runs.reportOf(run); return send(res, 200, { data, markdown: report.markdown(data) }); }
      if (req.method === 'GET' && action === 'report.md' && !parts[4]) {
        const md = report.markdown(runs.reportOf(run));
        res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename="report-${run.id}.md"`, 'X-Content-Type-Options': 'nosniff' });
        return res.end(md);
      }
      // A screenshot the Tester took (checked PNG/JPEG/WEBP, stored outside the repo).
      if (req.method === 'GET' && action === 'shots' && parts[4] && !parts[5]) {
        const file = screenshots.fileOf(run.id, parts[4]);
        if (!file) throw httpError(404, 'Screenshot not found');
        const type = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }[file.split('.').pop()] || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" });
        return fs.createReadStream(file).pipe(res);
      }
      if (req.method === 'GET' && action === 'changes') {
        const scope = url.searchParams.get('scope') || 'worktree';
        if (scope === 'chat') return send(res, 200, await runs.chatChanges(run));
        if (scope !== 'worktree') throw httpError(400, 'scope must be "chat" or "worktree"');
        return send(res, 200, await git.changes(run.repoPath));
      }
      if (req.method === 'GET' && action === 'turns' && !parts[4]) return send(res, 200, runs.turnList(run));
      if (req.method === 'GET' && action === 'turns' && parts[4] && parts[5] === 'diff' && !parts[6]) return send(res, 200, runs.turnDiff(run, parts[4]));
      if (req.method === 'POST' && action === 'answer') {
        const b = await readBody(req);
        const answers = b.answers === undefined || b.answers === null ? undefined : b.answers;
        if (answers !== undefined && (typeof answers !== 'object' || Array.isArray(answers))) throw httpError(400, '"answers" must be an object of question id → answer');
        runs.answer(run, {
          stageId: typeof b.stageId === 'string' && /^s\d+$/.test(b.stageId) ? b.stageId : null,
          answers, note: typeof b.note === 'string' ? b.note : '',
          permissionMode: settings.PERMISSION_MODES.includes(b.permissionMode) ? b.permissionMode : null,
        });
        return send(res, 200, runs.summary(run));
      }
      if (req.method === 'POST' && action === 'start') {
        const body = await readBody(req);
        if (settings.PERMISSION_MODES.includes(body.permissionMode)) run.permissionMode = body.permissionMode;
        await runs.start(run);
        return send(res, 200, runs.summary(run));
      }
      if (req.method === 'POST' && action === 'reply') {
        const { message, permissionMode, stageId } = await readBody(req);
        if (!message || !String(message).trim()) throw httpError(400, 'Message is required');
        runs.reply(run, String(message).trim(), settings.PERMISSION_MODES.includes(permissionMode) ? permissionMode : null,
          typeof stageId === 'string' && /^s\d+$/.test(stageId) ? stageId : null);
        return send(res, 200, runs.summary(run));
      }
      if (req.method === 'POST' && action === 'deploy' && !parts[4]) {
        const b = await readBody(req);
        runs.deployNow(run, String(b.targetId || ''));
        return send(res, 200, runs.summary(run));
      }
      if (req.method === 'POST' && action === 'deploy-stop' && !parts[4]) { runs.stopDeploy(run); return send(res, 200, runs.summary(run)); }
      if (req.method === 'POST' && action === 'continue') { runs.continueFlow(run); return send(res, 200, runs.summary(run)); }
      if (req.method === 'POST' && action === 'retry') { await runs.retry(run); return send(res, 200, runs.summary(run)); }
      if (req.method === 'POST' && action === 'stage-action') { const b = await readBody(req); return send(res, 200, await runs.stageAction(run, String(b.stageId || ''), String(b.what || ''))); }
      if (req.method === 'POST' && action === 'stop') { runs.stop(run); return send(res, 200, runs.summary(run)); }
    }
    return send(res, 404, { error: 'Not found' });
  }

  // Static files
  if (req.method === 'GET') {
    const file = path.join(PUBLIC_DIR, url.pathname === '/' ? 'index.html' : url.pathname);
    if (!(file === path.join(PUBLIC_DIR, 'index.html') || file.startsWith(PUBLIC_DIR + path.sep)) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('Not found'); }
    const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2' };
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', ...(path.extname(file) === '.woff2' ? { 'Cache-Control': 'public, max-age=604800' } : {}) });
    return fs.createReadStream(file).pipe(res);
  }
  res.writeHead(405); res.end();
}

function wrap(handler) {
  return (req, res) => handler(req, res).catch((err) => {
    if (!err.status) console.error(err);
    if (!res.headersSent) send(res, err.status || 500, { error: err.message });
  });
}

function listen(server, port, host, label) {
  // Node closes idle keep-alive sockets after 5 s; a client reusing one at that moment gets ECONNRESET.
  // Keep them longer than browsers/undici do (headersTimeout must exceed keepAliveTimeout).
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${port} is already in use: AGENTOVIX is probably already running at http://${host}:${port}`);
      console.error('Open that URL, stop the other instance, or set the PORT environment variable (PowerShell: $env:PORT=4418; npm start)');
      process.exit(1);
    }
    throw err;
  }).listen(port, host, () => console.log(`${label} http://${host}:${port}`));
}

listen(http.createServer(wrap(handle)), PORT, HOST, 'AGENTOVIX running at');
net.ensureSystemCas(); // trust the CAs this computer trusts (company CAs, TLS-inspecting proxies)
poller.start({ runs, createRun: createPollRun });
prWatch.start({ settings, runs, trackers, pullRequests: pullRequestsLib, emitTo: runs.emitTo }); // per-project PR listeners
try { const n = telemetry.backfill([...runs.runs.values()].map((r) => ({ ...r, projectName: settings.getProject(r.projectId)?.name || '' }))); if (n) console.log(`Usage telemetry: imported ${n} record(s) from saved chats.`); } catch (e) { console.warn(`Telemetry import failed: ${e.message}`); }
for (const p of settings.projects()) if (settings.polling(p.id).enabled) console.log(`  Ticket polling (${p.name}): every ${settings.polling(p.id).intervalSec} s`);
{
  // AGENTOVIX .NET: the one project comes from project.config.json on the first start
  const boot = single.bootstrap(settings);
  if (!boot.project) console.log(`  ${boot.reason}`);
  else if (boot.created) {
    console.log(`  Created the project "${boot.project.name}" from project.config.json (${boot.project.repoPath}).`);
    console.log(`  Webhook URL (keep it secret): http://127.0.0.1:${PORT}${settings.webhookPath(boot.project.id)}`);
    if (single.config().setupOnFirstStart) {
      startSetup(boot.project, { run: true })
        .then((r) => console.log(`  Project setup started (installs claude-agents-kit): chat ${r?.id || ''}`))
        .catch((e) => console.warn(`  Project setup did not start: ${e.message}. Run it from the Dashboard (Analyze project).`));
    }
  }
}
for (const p of settings.projects()) console.log(`  Project ${p.name}: ${p.repoPath}`);

if (WEBHOOK_PORT) {
  // Webhook-only listener: safe to expose through a tunnel, because nothing but POST /api/webhook/<token> is served.
  listen(http.createServer(wrap(async (req, res) => {
    const parts = new URL(req.url, 'http://x').pathname.split('/').filter(Boolean);
    if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'webhook') return handleWebhook(req, res, parts[2]);
    if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'webhook' && parts[3] === 'runs' && parts[4]) return handleWebhookStatus(req, res, parts[2], decodeURIComponent(parts[4]));
    send(res, 404, { error: 'Not found' });
  })), WEBHOOK_PORT, WEBHOOK_HOST, 'Webhook listener at');
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { runs.stopAll(); process.exit(0); }); // stopAll also stops KDBE + KDFE started for testers
}
