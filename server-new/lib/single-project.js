// AGENTOVIX .NET: one project, driven by its webhook.
//
// The project is described in server-new/project.config.json (copy project.config.example.json). On the first start the
// server creates that ONE project (the workspace root that holds Frontier, KDBE, KDFE, KDMobile and DB), installs the
// claude-agents-kit into it (agents, workflows, templates, docs, settings) and prints the webhook URL. A second project
// cannot be added. Webhooks run the kit's workflow; with "wait": true the HTTP request is held until the pipeline ends
// (or needs a person) and answers with the result.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const CONFIG_FILE = process.env.PROJECT_CONFIG ? path.resolve(process.env.PROJECT_CONFIG) : path.join(ROOT, 'project.config.json');
const DEFAULT_WORKFLOW = 'wf_kd_ticket_to_pr';
const FINAL = new Set(['completed', 'failed', 'stopped', 'interrupted']);

const DEFAULTS = {
  name: '',
  repoPath: '',
  setupOnFirstStart: true,
  webhook: {
    workflow: DEFAULT_WORKFLOW, // the workflow a webhook runs (payload "workflow" may name another one of the project)
    autoStart: true, // false: webhook chats wait as "pending" until someone clicks Start (a "wait" call always starts)
    permissionMode: 'acceptEdits', // allow-list in the kit's .claude/settings.json decides which commands run unasked
    waitTimeoutSec: 1800, // default for "wait": true
    maxWaitSec: 7200, // upper limit a payload may ask for
  },
};

let cached = null;
/** The config (project.config.json merged over the defaults; PROJECT_NAME / PROJECT_REPO env vars win). */
function config() {
  if (cached) return cached;
  let file = {};
  try {
    if (fs.existsSync(CONFIG_FILE)) file = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {
    console.error(`project.config.json is not valid JSON (${e.message}): using defaults`);
  }
  const c = { ...DEFAULTS, ...file, webhook: { ...DEFAULTS.webhook, ...(file.webhook || {}) } };
  if (process.env.PROJECT_NAME) c.name = process.env.PROJECT_NAME;
  if (process.env.PROJECT_REPO) c.repoPath = process.env.PROJECT_REPO;
  c.webhook.waitTimeoutSec = clampSec(c.webhook.waitTimeoutSec, 1800);
  c.webhook.maxWaitSec = Math.max(c.webhook.waitTimeoutSec, clampSec(c.webhook.maxWaitSec, 7200));
  if (!/^[A-Za-z0-9_.-]{1,60}$/.test(String(c.webhook.workflow || ''))) c.webhook.workflow = DEFAULT_WORKFLOW;
  cached = c;
  return c;
}
function clampSec(v, d) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 10 ? Math.min(Math.round(n), 24 * 3600) : d;
}

/**
 * First start: create the one project from the config. Returns { project, created } or { project: null, reason }.
 * settings: lib/settings.js. Never creates a second project.
 */
/** project.config.json "repoPath": a relative path (e.g. "../KD") is relative to the server folder, so a copied folder works. */
const configRepo = () => (config().repoPath ? path.resolve(ROOT, config().repoPath) : '');
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

function bootstrap(settings) {
  const existing = settings.projects();
  if (existing.length) {
    // Copied to another machine/user: the saved absolute path no longer exists, but the configured one does -> follow it.
    const p = existing[0];
    const want = configRepo();
    if (want && !isDir(p.repoPath) && isDir(want)) {
      console.log(`  Project folder ${p.repoPath} not found: using ${want} (project.config.json "repoPath").`);
      settings.updateProject(p.id, { repoPath: want });
    }
    return { project: settings.projects()[0], created: false };
  }
  const c = config();
  if (!c.repoPath) return { project: null, reason: 'No project yet: set "repoPath" in server-new/project.config.json (or PROJECT_REPO) and restart, or add the project in the app.' };
  const repo = configRepo();
  if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) return { project: null, reason: `Workspace folder not found: ${repo} (project.config.json "repoPath")` };
  const project = settings.createProject({
    name: c.name || path.basename(repo), repoPath: repo, mode: 'flow', permissionMode: c.webhook.permissionMode,
    webhook: { mode: 'flow', permissionMode: c.webhook.permissionMode, autoStart: Boolean(c.webhook.autoStart), action: 'develop' },
  });
  return { project, created: true };
}

/** One project only: refuse a second one (the UI hides "New project" too). */
function assertCanCreate(settings) {
  if (settings.projects().length) {
    throw Object.assign(new Error('AGENTOVIX .NET works with one project. Edit the existing project, or change project.config.json.'), { status: 409 });
  }
}

/** What a webhook caller gets back about a chat (no secrets: ids, statuses, verdicts, PR link, the report). */
function result(run, { report, port, withReport = true }) {
  const f = run.flow || {};
  const stages = (f.stages || []).filter((s) => !s.supersededBy).map((s) => ({
    name: s.name, status: s.status, ...(s.verdict ? { verdict: s.verdict } : {}), ...(s.pr?.url ? { pr: s.pr.url } : {}),
  }));
  const finished = FINAL.has(run.status);
  const waiting = run.status === 'waiting' || run.status === 'input';
  let data = null;
  try { data = report.data(run); } catch { data = null; }
  return {
    id: run.id,
    status: run.status,
    finished,
    outcome: data?.outcome || (finished ? run.status : ''),
    workflow: f.workflow?.name || '',
    ticket: run.source?.key || run.source?.id || '',
    halted: f.halt ? { status: f.halt.status, by: f.halt.agent } : null, // e.g. NEEDS_CLARIFICATION from ticket-triage
    // the chat waits for a person: answer a question, test by hand (the tester could not run the app), or Continue
    needs: waiting ? (run.pendingInput ? 'answer' : 'approval') : '',
    note: f.note || '',
    pullRequest: f.pr?.url || stages.find((s) => s.pr)?.pr || '',
    stages,
    links: {
      chat: `http://127.0.0.1:${port}/#/run/${encodeURIComponent(run.id)}`,
      status: `/api/webhook/{token}/runs/${encodeURIComponent(run.id)}`, // GET with the same token as the webhook URL
    },
    ...(withReport && (finished || f.halt) && data ? { report: report.markdown(data) } : {}),
  };
}

/**
 * Wait until the chat finished, stopped for a person (question / approval / clarification halt), the time ran out or the
 * caller went away. Resolves with the reason: 'done' | 'needs' | 'timeout' | 'closed' | 'gone'.
 */
function waitFor(runsMod, id, timeoutMs, req) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let waitingSince = 0;
    let closed = false;
    const onClose = () => { closed = true; };
    req.on('close', onClose);
    const tick = () => {
      const r = runsMod.runs.get(id);
      if (!r) return finish('gone');
      if (closed) return finish('closed');
      if (FINAL.has(r.status)) return finish('done');
      if (r.flow?.halt) return finish('done');
      // "waiting" also shows for a moment between steps: only a wait that lasts counts as "needs a person"
      if (r.status === 'waiting' || r.status === 'input') {
        waitingSince = waitingSince || Date.now();
        if (Date.now() - waitingSince > 15000) return finish('needs');
      } else waitingSince = 0;
      if (Date.now() - t0 > timeoutMs) return finish('timeout');
      setTimeout(tick, 2000);
    };
    const finish = (why) => { req.off('close', onClose); resolve(why); };
    tick();
  });
}

const wantsWait = (body, url) => body.wait === true || body.wait === 'true' || url.searchParams.get('wait') === '1' || url.searchParams.get('wait') === 'true';
function waitMs(body) {
  const c = config().webhook;
  const ask = Number(body.wait_timeout_sec ?? body.waitTimeoutSec);
  const sec = Number.isFinite(ask) && ask >= 10 ? Math.min(ask, c.maxWaitSec) : c.waitTimeoutSec;
  return sec * 1000;
}

module.exports = { config, bootstrap, assertCanCreate, result, waitFor, wantsWait, waitMs, DEFAULT_WORKFLOW, FINAL, CONFIG_FILE };
