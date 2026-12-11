// Server-side settings: projects, Assembla credentials, multi-agent defaults.
// Stored in server/data/settings.json. Secrets (Assembla key/secret) are never sent back to the browser.
//
// A project = one repository plus its defaults: Assembla space, mode, permissions, model and its own webhook.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const trackers = require('./trackers');
const secure = require('./secure-store');
const actions = require('./actions');
const gitops = require('./gitops');
const tokens = require('./tokens');
const net = require('./net');
const wf = require('./workflows');
const fwAgents = require('./framework-agents');
const setupFlow = require('./setup-flow');
const deploy = require('./deploy');
const skillsLib = require('./skills');
const memory = require('./memory');
const projectWorkflows = require('./project-workflows');

const DATA_DIR = path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'settings.json');

const PERMISSION_MODES = ['plan', 'default', 'acceptEdits', 'bypassPermissions', 'turbo'];
/** What each permission mode means, in plain words (the internal values stay Claude Code's names). */
const PERMISSION_INFO = {
  plan: { label: 'Read-only: plan only', short: 'Read-only' },
  default: { label: 'Ask first: refuse risky actions', short: 'Ask first' },
  acceptEdits: { label: 'Edit files: auto-approve edits', short: 'Edit files' },
  bypassPermissions: { label: 'Full access: no prompts', short: 'Full access' },
  turbo: { label: '⚡ Turbo: full access + autopilot', short: '⚡ Turbo' },
};
const RUN_MODES = ['direct', 'workflow', 'flow'];
const AGENT_IDS = ['planner', 'developer', 'tester', 'reviewer', 'security'];
const MODEL_RE = /^[A-Za-z0-9._:\[\]-]{0,64}$/; // passed on a command line, so keep it strict
/** Models offered in the UI (agent, project, setup). Aliases follow the newest model of each family. '' = inherit. */
const MODELS = [
  { id: 'opus', label: 'Opus (latest)', hint: 'Strongest reasoning: planning, hard bugs, architecture' },
  { id: 'sonnet', label: 'Sonnet (latest)', hint: 'Balanced: most coding and reviews' },
  { id: 'haiku', label: 'Haiku (latest)', hint: 'Fastest and cheapest: simple checks, summaries' },
  { id: 'claude-fable-5-2', label: 'Fable 5.2', hint: 'claude-fable-5-2' },
  { id: 'claude-opus-5-5', label: 'Opus 5.5', hint: 'claude-opus-5-5 (pinned)' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', hint: 'claude-sonnet-5-5 (pinned)' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', hint: 'claude-haiku-5-5 (pinned)' },
];
const COLORS = ['#c2410c', '#2563eb', '#16a34a', '#9333ea', '#db2777', '#0891b2', '#ca8a04', '#4f46e5'];

const httpError = (status, message) => Object.assign(new Error(message), { status });
const newToken = () => crypto.randomBytes(24).toString('hex');
const pick = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);

/** Token optimization (v3): always-on token-optimizer rules, prompt optimizer, economy mode. */
const TOKEN_DEFAULTS = () => ({ optimizer: true, promptOptimizer: { interactive: 'review', automated: 'auto', model: 'haiku' }, economy: false, lightModel: '' });
function mergeTokens(saved) {
  const d = TOKEN_DEFAULTS();
  const t = saved && typeof saved === 'object' ? saved : {};
  const po = t.promptOptimizer && typeof t.promptOptimizer === 'object' ? t.promptOptimizer : {};
  return {
    optimizer: typeof t.optimizer === 'boolean' ? t.optimizer : d.optimizer,
    promptOptimizer: {
      interactive: pick(po.interactive, ['review', 'off'], d.promptOptimizer.interactive),
      automated: pick(po.automated, ['auto', 'off'], d.promptOptimizer.automated),
      model: typeof po.model === 'string' && MODEL_RE.test(po.model.trim()) ? po.model.trim() : d.promptOptimizer.model,
    },
    economy: typeof t.economy === 'boolean' ? t.economy : d.economy,
    lightModel: typeof t.lightModel === 'string' && MODEL_RE.test(t.lightModel.trim()) ? t.lightModel.trim() : d.lightModel,
  };
}

/** Validate a tokens patch (PUT /settings {tokens}); throws 400 before anything is changed. */
function applyTokens(cur, b) {
  if (b === undefined) return cur;
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw httpError(400, '"tokens" must be an object');
  const next = JSON.parse(JSON.stringify(cur));
  const bool = (v, label) => { if (typeof v !== 'boolean') throw httpError(400, `${label} must be true or false`); return v; };
  const model = (v, label) => {
    if (typeof v !== 'string' || !MODEL_RE.test(v.trim())) throw httpError(400, `${label}: model name may only contain letters, digits, . _ : - [ ] (max 64)`);
    return v.trim();
  };
  if (b.optimizer !== undefined) next.optimizer = bool(b.optimizer, 'Token-optimizer skill');
  if (b.economy !== undefined) next.economy = bool(b.economy, 'Economy mode');
  if (b.lightModel !== undefined) next.lightModel = model(b.lightModel, 'Light model');
  const po = b.promptOptimizer;
  if (po !== undefined) {
    if (!po || typeof po !== 'object' || Array.isArray(po)) throw httpError(400, '"promptOptimizer" must be an object');
    if (po.interactive !== undefined) {
      if (!['review', 'off'].includes(po.interactive)) throw httpError(400, 'Prompt optimizer (interactive) must be "review" or "off"');
      next.promptOptimizer.interactive = po.interactive;
    }
    if (po.automated !== undefined) {
      if (!['auto', 'off'].includes(po.automated)) throw httpError(400, 'Prompt optimizer (automated) must be "auto" or "off"');
      next.promptOptimizer.automated = po.automated;
    }
    if (po.model !== undefined) next.promptOptimizer.model = model(po.model, 'Optimizer model');
  }
  return next;
}

function defaults() {
  return {
    recentRepos: [],
    flowDefaults: { agents: ['planner', 'developer', 'tester', 'reviewer'], gate: false, maxLoops: 2, parallel: 3, workflowId: '' },
    setupDefaults: { ...setupFlow.DEFAULTS }, // project setup steps (a project can have its own: project.setupFlow)
    tokens: TOKEN_DEFAULTS(),
    connections: [], // ticket systems (Assembla, Jira, GitHub, …) with their credentials
    projects: [],
  };
}

function newProject(fields, index) {
  return {
    id: crypto.randomBytes(4).toString('hex'),
    name: 'Project', repoPath: '', color: COLORS[index % COLORS.length],
    mode: 'direct', permissionMode: 'acceptEdits', model: '', tracker: null, // { connectionId, scope }
    git: null, // { remoteUrl, baseBranch, branchMode, branchPrefix, autoCommit, push } or null (see gitops.js)
    notes: '', // project knowledge: what the app is for, users, business rules (added to every prompt)
    webhook: { token: newToken(), autoStart: false, mode: 'direct', permissionMode: 'plan', action: 'develop' },
    deploy: { targetId: '', auto: false }, // default deployment of the project; auto = deploy when a team/workflow chat finishes cleanly
    createdAt: Date.now(),
    ...fields,
  };
}

let current = null;

// ---------- secrets at rest ----------
// In memory the settings hold plaintext; on disk every secret below is AES-256-GCM encrypted (see secure-store.js).
const secretFieldsOf = (auth) => (trackers.auth.AUTH_TYPES[auth?.type]?.fields || []).filter((f) => f.secret).map((f) => f.key);

/** Apply fn(value, label) to every secret: connection credentials and webhook tokens. */
function mapSecrets(s, fn) {
  for (const c of s.connections || []) {
    for (const k of secretFieldsOf(c.auth)) if (c.auth[k] !== undefined) c.auth[k] = fn(c.auth[k], `the ${k} of connection "${c.name}"`);
  }
  for (const p of s.projects || []) if (p.webhook?.token) p.webhook.token = fn(p.webhook.token, `the webhook token of project "${p.name}"`);
  for (const t of s.deployTargets || []) for (const k of Object.keys(t.secrets || {})) if (t.secrets[k]) t.secrets[k] = fn(t.secrets[k], `the ${k} of deployment "${t.name}"`);
  return s;
}

function load(defaultRepo) {
  secure.restrictDataDir();
  const base = defaults();
  let saved = {};
  if (fs.existsSync(FILE)) {
    let text;
    // A file we cannot read must never be replaced by defaults: stop instead of losing projects and credentials.
    try { text = fs.readFileSync(FILE, 'utf8'); } catch (e) {
      throw new Error(`Cannot read ${FILE} (${e.code || e.message}). Fix the file permissions; nothing was changed.`);
    }
    try { saved = JSON.parse(text); } catch (e) {
      const keep = FILE.replace(/\.json$/, `.corrupt-${Date.now()}.json`);
      fs.copyFileSync(FILE, keep);
      console.warn(`settings.json is not valid JSON (${e.message}). A copy was kept at ${keep}; starting with defaults.`);
    }
  }
  let plaintextFound = false;
  mapSecrets(saved, (v, label) => {
    if (v && !secure.isEncrypted(v)) { plaintextFound = true; return v; }
    return secure.decrypt(v, label);
  });
  if (plaintextFound || saved.assembla?.apiKey || saved.assembla?.apiSecret) console.log('Encrypting secrets that were stored in plaintext…');
  current = {
    recentRepos: saved.recentRepos || base.recentRepos,
    flowDefaults: { ...base.flowDefaults, ...(saved.flowDefaults || {}) },
    // Defaults saved before the fast setup flow (v2) are replaced by the new defaults.
    setupDefaults: (() => { try { return saved.setupDefaults?.v === setupFlow.VERSION ? setupFlow.normalize(saved.setupDefaults) : { ...setupFlow.DEFAULTS }; } catch { return { ...setupFlow.DEFAULTS }; } })(),
    tokens: mergeTokens(saved.tokens),
    dev: { showCommands: saved.dev?.showCommands === true },
    connections: Array.isArray(saved.connections) ? saved.connections : [],
    // One project only: a settings file from the multi-project edition keeps its first project.
    projects: (() => {
      const list = Array.isArray(saved.projects) ? saved.projects : [];
      if (list.length > 1) console.warn(`settings.json has ${list.length} projects: this server works with one, so only "${list[0].name}" is used.`);
      return list.slice(0, 1);
    })(),
    legacyPolling: (() => {
      if (!saved.polling) return null;
      const sp = { ...(saved.polling || {}) };
      // Before baselineIds existed, the "only new" baseline was stored with the started tickets: move it apart.
      if (saved.polling && !Array.isArray(sp.baselineIds)) { sp.baselineIds = sp.seen || []; sp.seen = []; }
      try { return normalizePolling({}, { ...POLL_DEFAULTS(), ...sp }); } catch { return POLL_DEFAULTS(); }
    })(),
    // user-made agents (plain instructions) and n8n-style workflows; bad entries are dropped, not fatal
    skills: (Array.isArray(saved.skills) ? saved.skills : []).filter((k) => k && skillsLib.ID_RE.test(String(k.id)) && k.name && k.instructions),
    customAgents: (Array.isArray(saved.customAgents) ? saved.customAgents : []).filter((a) => a && wf.CUSTOM_ID.test(String(a.id)) && a.name && a.instructions),
    workflows: [],
    // one-time defaults already added (e.g. 'token-optimizer'): a default the user deleted is not added back
    seeded: Array.isArray(saved.seeded) ? saved.seeded.map(String) : [],
    // deployment targets (FTP, GitHub Actions, …); their secrets are encrypted on disk like the connections'
    deployTargets: (Array.isArray(saved.deployTargets) ? saved.deployTargets : []).filter((t) => t && deploy.ID_RE.test(String(t.id)) && deploy.TYPES[t.type] && t.name),
  };
  for (const a of current.customAgents) a.skills = (Array.isArray(a.skills) ? a.skills : []).filter((id) => current.skills.some((k) => k.id === id));
  for (const a of current.customAgents) a.projectId = a.projectId && current.projects.some((p) => p.id === a.projectId) ? a.projectId : null;
  loadWorkflows(saved.workflows);
  if (current.flowDefaults.workflowId && !current.workflows.some((w) => w.id === current.flowDefaults.workflowId)) current.flowDefaults.workflowId = '';
  scrubOldBackup();
  const legacy = saved.assembla || {};
  const legacySpace = legacy.space;

  // Migration from the single-project settings (only for an old-format file): the old defaults, space and webhook become
  // the "Default" project, keeping the old webhook token. A fresh install starts with NO project: add one in the app.
  if (!current.projects.length && (saved.defaultRepo || saved.webhook?.token || legacySpace)) {
    const w = saved.webhook || {};
    current.projects.push(newProject({
      name: 'Default',
      repoPath: saved.defaultRepo || defaultRepo,
      mode: pick(saved.defaultMode, RUN_MODES, 'direct'),
      permissionMode: pick(saved.defaultPermissionMode, PERMISSION_MODES, 'acceptEdits'),
      model: saved.defaultModel || '',
      assemblaSpace: legacySpace || '',
      webhook: {
        token: w.token || newToken(), autoStart: Boolean(w.autoStart),
        mode: pick(w.mode, RUN_MODES, 'direct'), permissionMode: pick(w.permissionMode, PERMISSION_MODES, 'plan'),
      },
    }, 0));
    if (w.repoPath && w.repoPath !== current.projects[0].repoPath) {
      console.warn(`The old webhook repo (${w.repoPath}) differed from the default repo. Webhook chats now use the Default project's repo.`);
    }
  }
  migrateAssembla(legacy);
  for (const p of current.projects) {
    if (!p.webhook?.token) { p.webhook = { ...(p.webhook || {}), token: newToken() }; console.warn(`New webhook URL for ${p.name}: its token could not be read.`); }
    if (typeof p.notes !== 'string') p.notes = '';
    p.deploy = { targetId: current.deployTargets.some((t) => t.id === p.deploy?.targetId) ? p.deploy.targetId : '', auto: p.deploy?.auto === true };
    if (!p.deploy.targetId) p.deploy.auto = false;
    p.webhook.action = actions.pick(p.webhook.action);
    try { p.git = p.git ? gitops.normalizeConfig(p.git) : null; } catch (e) { console.warn(`Git settings of ${p.name} were invalid and are turned off: ${e.message}`); p.git = null; }
  }
  // Ticket polling is a project setting (it was one app-wide setting before): the old one moves to the first project.
  current.projects.forEach((p, i) => {
    const from = p.polling || (i === 0 ? current.legacyPolling : null) || {};
    try { p.polling = normalizePolling({}, { ...POLL_DEFAULTS(), ...from }); } catch { p.polling = POLL_DEFAULTS(); }
  });
  if (current.legacyPolling && current.projects.length) console.log(`Ticket polling settings moved to the project "${current.projects[0].name}".`);
  delete current.legacyPolling;
  // Skills of a project that no longer exists become all-projects skills; an agent keeps only skills it may have.
  for (const k of current.skills) { k.projectId = k.projectId && current.projects.some((p) => p.id === k.projectId) ? k.projectId : null; k.everyAgent = k.everyAgent === true; }
  for (const a of current.customAgents) a.skills = a.skills.filter((id) => skillsLib.fits(current.skills.find((k) => k.id === id), a.projectId));
  seedDefaults();
  save();
  return current;
}

/** Defaults added once: the built-in token-optimizer skill for every agent. */
/**
 * Every project gets the ready-made workflow that suits it (lib/workflow-templates.js: .NET / web / other) once,
 * saved in its own .claude/workflows, and ticket polling runs tickets through it unless something else was picked.
 */
const AGENT_TEAM_WORKFLOW = 'Ticket to PR';
function seedAgentTeam() {
  const templates = require('./workflow-templates');
  for (const p of current.projects) {
    const mark = `templates-v2:${p.id}`;
    if (current.seeded.includes(mark)) continue;
    if (!fs.existsSync(p.repoPath)) continue; // try again when the folder is back
    if (!workflowsOf(p.id).length) {
      const t = templates.list(p, workflowAgents(p.id)).find((x) => x.recommended && x.available);
      if (!t) continue; // project without the agent team yet (setup not run): try again next start
      try {
        const w = createWorkflow({ ...t.workflow, projectId: p.id });
        if (p.polling && !p.polling.workflowId) p.polling.workflowId = w.id;
        console.log(`Added the workflow "${w.name}" to ${p.name} (${w.file}).`);
      } catch (e) { console.warn(`Could not add the ready-made workflow to ${p.name}: ${e.message}`); continue; }
    }
    current.seeded.push(mark);
  }
}

function seedDefaults() {
  seedAgentTeam();
  seedTicketScope();
  seedTokenOptimizer();
}

/** Built-in global rule (every project, every agent): bugs / data fixes / investigation; no unrequested features. */
function seedTicketScope() {
  if (current.seeded.includes('ticket-scope')) return;
  const has = current.skills.some((k) => k.builtin === 'ticket-scope' || k.id === skillsLib.TICKET_SCOPE_ID || /^ticket[ -]?scope$/i.test(k.name));
  if (!has) {
    let md = '';
    try { md = fs.readFileSync(path.join(__dirname, '..', 'builtin-skills', 'ticket-scope', 'SKILL.md'), 'utf8'); } catch { /* missing: nothing to add */ }
    const k = skillsLib.ticketScopeSkill(md);
    if (!k) return; // try again next start
    current.skills.unshift(k);
    console.log('Added the built-in Ticket scope skill (bugs, data fixes and investigation only; features only when the ticket asks) for every agent of every project.');
  }
  current.seeded.push('ticket-scope');
}

function seedTokenOptimizer() {
  if (current.seeded.includes('token-optimizer')) return;
  const has = current.skills.some((k) => k.builtin === 'token-optimizer' || k.id === skillsLib.TOKEN_OPTIMIZER_ID || /^token[ -]?optimi[sz]er$/i.test(k.name));
  if (!has) {
    let md = '';
    try { md = fs.readFileSync(path.join(__dirname, '..', 'builtin-skills', 'token-optimizer', 'SKILL.md'), 'utf8'); } catch { /* missing: nothing to add */ }
    const k = skillsLib.tokenOptimizerSkill(md);
    if (!k) return; // try again next start
    current.skills.unshift(k);
    console.log('Added the built-in Token optimizer skill to the skill library (used by every agent).');
  }
  current.seeded.push('token-optimizer');
}

/**
 * Before ticket connections existed, Assembla was configured globally and each project had an "assemblaSpace".
 * Turn that into an "Assembla" connection (same key/secret) and point the projects at it.
 */
function migrateAssembla(legacy) {
  const spaces = current.projects.some((p) => p.assemblaSpace);
  if (!current.connections.length && (legacy.apiKey || legacy.apiSecret || spaces)) {
    current.connections.push({
      id: crypto.randomBytes(4).toString('hex'), name: 'Assembla', provider: 'assembla',
      baseUrl: legacy.baseUrl || 'https://api.assembla.com', options: { },
      auth: { type: 'apiKeySecret', keyHeader: 'X-Api-Key', apiKey: legacy.apiKey || '', secretHeader: 'X-Api-Secret', apiSecret: legacy.apiSecret || '' },
    });
  }
  const assemblaConn = current.connections.find((c) => c.provider === 'assembla');
  for (const p of current.projects) {
    if (p.assemblaSpace && !p.tracker && assemblaConn) p.tracker = { connectionId: assemblaConn.id, scope: p.assemblaSpace };
    delete p.assemblaSpace;
    delete p.salesforce; // Salesforce support was removed: drop saved org settings
    if (p.tracker === undefined) p.tracker = null;
  }
}

/** Save with every secret encrypted, atomically. */
function save() {
  const disk = mapSecrets(JSON.parse(JSON.stringify({ ...current, workflows: current.workflows.filter((w) => !w.projectId) })), (v) => secure.encrypt(v));
  secure.writeFileAtomic(FILE, JSON.stringify(disk, null, 2));
}

/**
 * The pre-projects backup (data/settings.before-projects.json) held the old Assembla key/secret and webhook token in
 * plaintext. Those values now live (encrypted) in settings.json, so remove them from the backup.
 */
function scrubOldBackup() {
  const file = path.join(DATA_DIR, 'settings.before-projects.json');
  if (!fs.existsSync(file)) return;
  try {
    const b = JSON.parse(fs.readFileSync(file, 'utf8'));
    let changed = false;
    for (const [obj, key] of [[b.assembla, 'apiKey'], [b.assembla, 'apiSecret'], [b.webhook, 'token']]) {
      if (obj?.[key] && obj[key] !== '[removed: stored encrypted in settings.json]') { obj[key] = '[removed: stored encrypted in settings.json]'; changed = true; }
    }
    if (changed) { secure.writeFileAtomic(file, JSON.stringify(b, null, 2)); console.log('Removed plaintext secrets from data/settings.before-projects.json'); }
  } catch { /* not JSON: leave it */ }
}

const get = () => current;
const projects = () => current.projects;
const getProject = (id) => current.projects.find((p) => p.id === id) || null;
const defaultProject = () => current.projects[0];

/** The project a repo path belongs to (used for chats created before projects existed). */
function projectForRepo(repoPath) {
  const norm = (p) => path.resolve(String(p || '')).toLowerCase();
  return current.projects.find((p) => norm(p.repoPath) === norm(repoPath)) || null;
}

/** The project whose repo is this folder or contains it (deepest match), so a sub-folder chat still gets the project's knowledge. */
function projectContaining(dir) {
  const norm = (p) => path.resolve(String(p || '')).toLowerCase();
  const d = norm(dir);
  return current.projects
    .filter((p) => { const r = norm(p.repoPath); return d === r || d.startsWith(r.endsWith(path.sep) ? r : r + path.sep); })
    .sort((a, b) => b.repoPath.length - a.repoPath.length)[0] || null;
}

/**
 * Safe view for the browser. No secret ever leaves the server here: credentials become "is set" flags and webhook
 * tokens are replaced by their last 4 characters (the full URL is revealed one project at a time, on request).
 */
function publicView() {
  return {
    ...current,
    projects: current.projects.map(({ webhook, ...p }) => ({
      ...p, polling: publicPolling(p.polling || POLL_DEFAULTS()), prWatch: require('./pr-watch').normalize({}, p.prWatch), repoExists: fs.existsSync(p.repoPath), git: gitops.publicConfig(p.git), tokenSkill: tokens.skillStatus(p.repoPath),
      framework: (() => { try { return require('./framework').status(p.repoPath); } catch { return null; } })(),
      webhook: { autoStart: webhook.autoStart, mode: webhook.mode, permissionMode: webhook.permissionMode, action: webhook.action || 'develop', tokenHint: webhook.token.slice(-4) },
    })),
    security: secure.status(), certificates: net.status(),
    connections: current.connections.map(publicConnection),
    trackerTypes: trackers.describe(),
    actions: actions.describe(),
    polling: publicPolling(polling()), models: MODELS,
    authTypes: trackers.auth.describe(),
    permissionModes: PERMISSION_MODES,
    permissionInfo: PERMISSION_INFO,
    skills: current.skills.map((k) => ({ ...k, usedBy: current.customAgents.filter((a) => a.skills?.includes(k.id)).map((a) => a.name) })),
    agents: AGENT_IDS,
    customAgents: current.customAgents.map((a) => ({ ...a, usedBy: workflowsUsing(a.id).map((w) => w.name) })),
    agentCatalog: BUILTIN_CATALOG,
    setupDefaults: current.setupDefaults,
    setupFlowInfo: { scouts: setupFlow.SCOUT_IDS, chunks: setupFlow.CHUNKS, files: setupFlow.CONTEXT_FILES, defaults: setupFlow.DEFAULTS },
    frameworkAgents: fwAgents.list().map((a) => ({ ...a, usedBy: [] })),
    // each project's own agent team (<repo>/.claude/agents) and which of its workflows use each agent
    projectAgents: Object.fromEntries(current.projects.map((p) => [p.id, fwAgents.list(p.repoPath).map((a) => ({ ...a, usedBy: workflowsUsing(a.id, p.id).map((w) => w.name) }))])),
    workflows: current.workflows,
    deployTargets: current.deployTargets.map((t) => ({ ...deploy.publicTarget(t), usedBy: workflowsUsingTarget(t.id).map((w) => w.name) })),
    deployTypes: deploy.describe(),
  };
}

const publicConnection = (c) => ({
  id: c.id, name: c.name, provider: c.provider, baseUrl: c.baseUrl, options: c.options || {}, tls: publicTls(c),
  auth: trackers.auth.publicAuth(c.auth), ready: trackers.auth.missingFields(c.auth).length === 0,
  usedBy: current.projects.filter((p) => p.tracker?.connectionId === c.id).map((p) => p.name),
});

/** Global settings: multi-agent defaults and token optimization. */
function update(body) {
  const c = current;
  const nextTokens = applyTokens(c.tokens, body.tokens); // validate first: a bad value changes nothing

  const f = body.flowDefaults || {};
  if (Array.isArray(f.agents)) {
    const picked = AGENT_IDS.filter((id) => f.agents.includes(id));
    if (!picked.includes('developer')) picked.splice(picked.includes('planner') ? 1 : 0, 0, 'developer');
    c.flowDefaults.agents = picked;
  }
  if (typeof f.gate === 'boolean') c.flowDefaults.gate = f.gate;
  if (f.maxLoops !== undefined && Number.isInteger(Number(f.maxLoops))) c.flowDefaults.maxLoops = Math.max(0, Math.min(5, Number(f.maxLoops)));
  if (f.parallel !== undefined && Number.isInteger(Number(f.parallel))) c.flowDefaults.parallel = Math.max(1, Math.min(4, Number(f.parallel)));
  if (f.workflowId !== undefined) {
    const id = String(f.workflowId || '');
    if (id && !getWorkflow(id)) throw httpError(400, 'That workflow does not exist');
    c.flowDefaults.workflowId = id;
  }
  if (body.setupDefaults !== undefined) c.setupDefaults = setupFlow.normalize(body.setupDefaults, c.setupDefaults);
  c.tokens = nextTokens;
  // Developer options: show the exact Claude commands, prompts and sub-agent calls in chats and agent tests.
  if (body.dev && typeof body.dev === 'object') c.dev = { showCommands: body.dev.showCommands === true };
  save();
}

// ---------- custom agents + workflows (n8n-style editor) ----------
const BUILTIN_CATALOG = [
  { id: 'planner', name: 'Planner', icon: '🧭', readOnly: true, check: false, builtin: true, tip: 'Reads the code and writes the plan; can split the work for parallel developers.' },
  { id: 'developer', name: 'Developer', icon: '🛠', readOnly: false, check: false, builtin: true, tip: 'Implements the story (or its part of the plan).' },
  { id: 'tester', name: 'Tester', icon: '🧪', readOnly: false, check: true, builtin: true, tip: 'Adds and runs tests; reports PASS or FAIL.' },
  { id: 'reviewer', name: 'Reviewer', icon: '🔍', readOnly: true, check: true, builtin: true, tip: 'Reviews the change; approves or requests changes.' },
  { id: 'security', name: 'Security', icon: '🛡', readOnly: true, check: true, builtin: true, tip: 'Looks for security problems in the change.' },
];
const customAgents = () => current.customAgents;
/**
 * What a workflow of this project may use: the user's global agents, the framework skill agents, and THE PROJECT'S OWN
 * agent team (<repo>/.claude/agents). Without a project: the framework template team.
 */
function workflowAgents(projectId) {
  const p = projectId ? getProject(projectId) : null;
  return [...(current?.customAgents || []), ...fwAgents.list(p?.repoPath || null)];
}
const workflows = () => current.workflows;
const getWorkflow = (id) => current.workflows.find((w) => w.id === id) || null;
const workflowsOf = (projectId) => current.workflows.filter((w) => w.projectId === projectId);
const workflowsUsing = (agentId, projectId) => current.workflows.filter((w) => (!projectId || w.projectId === projectId) && w.nodes.some((n) => n.agent === agentId));
const workflowsUsingTarget = (id) => current.workflows.filter((w) => w.nodes.some((n) => n.type === 'deploy' && n.target === id));

/**
 * Workflows are files in each project (<repo>/.claude/workflows/*.json). Workflows still in settings.json (from before)
 * move to the first project once.
 */
function loadWorkflows(legacy) {
  current.workflows = [];
  for (const p of current.projects) readProjectWorkflows(p);
  const owner = current.projects[0];
  for (const w of Array.isArray(legacy) ? legacy : []) {
    if (!owner || current.workflows.some((x) => x.id === w.id || (x.projectId === owner.id && x.name.toLowerCase() === String(w.name).toLowerCase()))) continue;
    try {
      const n = { ...wf.normalizeWorkflow(w, workflowAgents(owner.id), workflowsOf(owner.id), w.id, current.deployTargets), projectId: owner.id, updatedAt: w.updatedAt || Date.now() };
      n.file = projectWorkflows.write(owner.repoPath, n);
      current.workflows.push(n);
      console.log(`Workflow "${n.name}" moved into ${owner.name}: ${n.file}`);
    } catch (e) { console.warn(`Workflow "${w?.name}" could not be moved into the project: ${e.message}`); }
  }
}
function readProjectWorkflows(p) {
  for (const w of projectWorkflows.read(p.repoPath)) {
    try { current.workflows.push({ ...wf.normalizeWorkflow(w, workflowAgents(p.id), workflowsOf(p.id), w.id, current.deployTargets), projectId: p.id, projectName: w.projectName || p.name, file: w.file, updatedAt: w.updatedAt || Date.now() }); }
    catch (e) { console.warn(`Workflow "${w?.name}" of ${p.name} was skipped: ${e.message}`); }
  }
}
/** Re-read a project's workflow files (after they were edited outside the app). */
function reloadWorkflows(projectId) {
  const p = getProject(projectId);
  if (!p) return;
  current.workflows = current.workflows.filter((w) => w.projectId !== projectId);
  readProjectWorkflows(p);
}
const projectOf = (body, fallback) => {
  const id = String(body?.projectId || fallback || (current.projects.length === 1 ? current.projects[0].id : ''));
  const p = getProject(id);
  if (!p) throw httpError(400, 'Pick the project this belongs to');
  return p;
};

function createAgent(body) {
  const a = wf.normalizeAgent(body, current.customAgents, null, current.skills, current.projects);
  current.customAgents.push(a);
  save();
  return a;
}
function updateAgent(id, body) {
  const i = current.customAgents.findIndex((a) => a.id === id);
  if (i < 0) throw httpError(404, 'Agent not found');
  const next = wf.normalizeAgent(body, current.customAgents, id, current.skills, current.projects);
  if (next.projectId) {
    for (const w of workflowsUsing(id)) if (w.projectId !== next.projectId) throw httpError(400, `The workflow "${w.name}" of another project uses this agent`);
  }
  current.customAgents[i] = next;
  save();
  return current.customAgents[i];
}
function deleteAgent(id) {
  if (!current.customAgents.some((a) => a.id === id)) throw httpError(404, 'Agent not found');
  const users = workflowsUsing(id);
  if (users.length) throw httpError(409, `This agent is used by: ${users.map((w) => w.name).join(', ')}. Remove it from those workflows first.`);
  current.customAgents = current.customAgents.filter((a) => a.id !== id);
  save();
  memory.dropAgent(id);
}
function createWorkflow(body) {
  const p = projectOf(body);
  const w = { ...wf.normalizeWorkflow(body, workflowAgents(p.id), workflowsOf(p.id), null, current.deployTargets), projectId: p.id, projectName: p.name }; // saved with project name + time (updatedAt)
  w.file = projectWorkflows.write(p.repoPath, w);
  current.workflows.push(w);
  return w;
}
function updateWorkflow(id, body) {
  const i = current.workflows.findIndex((w) => w.id === id);
  if (i < 0) throw httpError(404, 'Workflow not found');
  const p = getProject(current.workflows[i].projectId);
  if (!p) throw httpError(400, 'The project of this workflow no longer exists');
  const w = { ...wf.normalizeWorkflow(body, workflowAgents(p.id), workflowsOf(p.id), id, current.deployTargets), projectId: p.id, projectName: p.name };
  w.file = projectWorkflows.write(p.repoPath, w);
  current.workflows[i] = w;
  return w;
}
function deleteWorkflow(id) {
  const w = getWorkflow(id);
  if (!w) throw httpError(404, 'Workflow not found');
  const p = getProject(w.projectId);
  if (p) projectWorkflows.remove(p.repoPath, id);
  current.workflows = current.workflows.filter((x) => x.id !== id);
  if (current.flowDefaults.workflowId === id) current.flowDefaults.workflowId = '';
  for (const q of current.projects) if (q.polling?.workflowId === id) q.polling.workflowId = '';
  save();
}
/** The compiled workflow for a new run (throws 400 when it no longer exists or belongs to another project). */
function compileWorkflow(id, projectId = undefined) {
  const w = getWorkflow(id);
  if (!w) throw httpError(400, 'That workflow does not exist any more: pick another one');
  if (projectId && w.projectId && w.projectId !== projectId) throw httpError(400, `The workflow "${w.name}" belongs to the project "${getProject(w.projectId)?.name || '?'}"`);
  return wf.compile(w, workflowAgents(w.projectId || projectId), current.deployTargets, current.skills, projectId, (pid) => getProject(pid)?.name || 'another project');
}

// ---------- skills (assigned to custom agents) ----------
const skills = () => current.skills;
/** Snapshot of the skills every agent gets in a chat of this project ("Every agent uses it"). */
const everyAgentSkills = (projectId) => skillsLib.snapshot(skillsLib.everyAgentIds(current.skills, projectId), current.skills);
const agentsUsingSkill = (id) => current.customAgents.filter((a) => a.skills?.includes(id));
function createSkill(body) {
  const k = skillsLib.normalizeSkill(body, current.skills, null, current.projects);
  current.skills.push(k);
  save();
  return k;
}
function updateSkill(id, body) {
  const i = current.skills.findIndex((k) => k.id === id);
  if (i < 0) throw httpError(404, 'Skill not found');
  const next = skillsLib.normalizeSkill(body, current.skills, id, current.projects);
  const wrong = agentsUsingSkill(id).filter((a) => !skillsLib.fits(next, a.projectId));
  if (wrong.length) throw httpError(400, `These agents have this skill but are not in that project: ${wrong.map((a) => a.name).join(', ')}. Take the skill away from them first.`);
  current.skills[i] = next;
  save();
  return current.skills[i];
}
/** Deleting a skill also takes it away from the agents that had it (running chats keep their own copy). */
function deleteSkill(id) {
  if (!current.skills.some((k) => k.id === id)) throw httpError(404, 'Skill not found');
  for (const a of agentsUsingSkill(id)) a.skills = a.skills.filter((x) => x !== id);
  current.skills = current.skills.filter((k) => k.id !== id);
  save();
}
/** Give a skill to exactly these custom agents (the Skills page's "Used by agents" picker). */
function setSkillAgents(id, agentIds) {
  if (!current.skills.some((k) => k.id === id)) throw httpError(404, 'Skill not found');
  if (!Array.isArray(agentIds)) throw httpError(400, 'agents must be a list');
  const want = new Set(agentIds.map(String));
  for (const x of want) if (!current.customAgents.some((a) => a.id === x)) throw httpError(400, 'One of the chosen agents does not exist (any more)');
  for (const a of current.customAgents) {
    const has = a.skills.includes(id);
    if (want.has(a.id) && !has) {
      if (!skillsLib.fits(current.skills.find((k) => k.id === id), a.projectId)) throw httpError(400, `${a.name} is not an agent of this skill's project`);
      if (a.skills.length >= skillsLib.LIMITS.perAgent) throw httpError(400, `${a.name} already has ${skillsLib.LIMITS.perAgent} skills`);
      a.skills.push(id);
    }
    if (!want.has(a.id) && has) a.skills = a.skills.filter((x) => x !== id);
  }
  save();
}

// ---------- deployment targets ----------
const deployTargets = () => current.deployTargets;
const getDeployTarget = (id) => current.deployTargets.find((t) => t.id === id) || null;
function createDeployTarget(body) {
  if (current.deployTargets.length >= 50) throw httpError(400, 'Too many deployments (max 50)');
  if (body?.projectId && !getProject(body.projectId)) throw httpError(400, 'That project does not exist');
  const t = deploy.normalizeTarget(body, null, current.deployTargets);
  current.deployTargets.push(t);
  save();
  return t;
}
function updateDeployTarget(id, body) {
  const i = current.deployTargets.findIndex((t) => t.id === id);
  if (i < 0) throw httpError(404, 'Deployment not found');
  if (body?.projectId && !getProject(body.projectId)) throw httpError(400, 'That project does not exist');
  const next = deploy.normalizeTarget(body, current.deployTargets[i], current.deployTargets);
  const other = next.projectId && current.projects.find((p) => p.deploy?.targetId === id && p.id !== next.projectId);
  if (other) throw httpError(409, `Project ${other.name} uses this deployment as its default: keep it "Any project" or change that project first.`);
  current.deployTargets[i] = next;
  save();
  return current.deployTargets[i];
}
function deleteDeployTarget(id) {
  if (!getDeployTarget(id)) throw httpError(404, 'Deployment not found');
  const users = workflowsUsingTarget(id);
  if (users.length) throw httpError(409, `This deployment is used by: ${users.map((w) => w.name).join(', ')}. Remove its Deploy step from those workflows first.`);
  const projs = current.projects.filter((p) => p.deploy?.targetId === id);
  if (projs.length) throw httpError(409, `This deployment is the default of project ${projs.map((p) => p.name).join(', ')}. Change it in Edit project → Deployment first.`);
  current.deployTargets = current.deployTargets.filter((t) => t.id !== id);
  save();
}
/** Remember the last deploy (shown on the Deployments page). */
function recordDeploy(id, last) {
  const t = getDeployTarget(id);
  if (!t) return;
  t.last = last;
  save();
}

// ---------- projects ----------
function applyProjectFields(p, body) {
  const gitCfg = body.git !== undefined ? gitops.normalizeConfig(body.git) : undefined; // validate first (throws 400); null = off
  if (gitCfg?.prConnectionId) {
    const c = current.connections.find((x) => x.id === gitCfg.prConnectionId);
    if (!c) throw httpError(400, 'The connection for pull requests does not exist');
    if (!['github', 'gitlab'].includes(c.provider)) throw httpError(400, `${c.name} is not a GitHub or GitLab connection`);
  }
  if (typeof body.name === 'string') {
    const name = body.name.trim().slice(0, 60);
    if (!name) throw httpError(400, 'Project name is required');
    if (current.projects.some((o) => o !== p && o.name.toLowerCase() === name.toLowerCase())) throw httpError(400, `A project named "${name}" already exists`);
    p.name = name;
  }
  if (typeof body.repoPath === 'string') {
    const repo = path.resolve(body.repoPath.trim());
    if (!body.repoPath.trim() || !fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) throw httpError(400, `Repo path not found: ${repo}`);
    p.repoPath = repo;
  }
  if (typeof body.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.color)) p.color = body.color;
  p.mode = pick(body.mode, RUN_MODES, p.mode);
  p.permissionMode = pick(body.permissionMode, PERMISSION_MODES, p.permissionMode);
  if (typeof body.model === 'string') {
    if (!MODEL_RE.test(body.model.trim())) throw httpError(400, 'Model name may only contain letters, digits, . _ : - [ ]');
    p.model = body.model.trim();
  }
  if (body.tracker !== undefined) {
    const t = body.tracker;
    if (!t || !t.connectionId) p.tracker = null;
    else {
      if (!getConnection(t.connectionId)) throw httpError(400, 'Unknown ticket connection');
      const scope = String(t.scope || '').trim().slice(0, 200);
      if (/[\r\n]/.test(scope)) throw httpError(400, 'Invalid ticket scope');
      p.tracker = { connectionId: t.connectionId, scope };
    }
  }
  const w = body.webhook || {};
  if (typeof w.autoStart === 'boolean') p.webhook.autoStart = w.autoStart;
  p.webhook.mode = pick(w.mode, RUN_MODES, p.webhook.mode);
  p.webhook.permissionMode = pick(w.permissionMode, PERMISSION_MODES, p.webhook.permissionMode);
  if (w.action !== undefined) p.webhook.action = actions.pick(w.action, p.webhook.action);
  if (typeof body.notes === 'string') {
    const notes = body.notes.replace(/\r\n/g, '\n').trim();
    if (notes.length > actions.MAX_NOTES) throw httpError(400, `Project knowledge is limited to ${actions.MAX_NOTES} characters`);
    p.notes = notes;
  }
  if (gitCfg !== undefined) p.git = gitCfg;
  // The project's own setup flow (null = use the global default from Settings).
  if (body.prWatch !== undefined) p.prWatch = require('./pr-watch').normalize(body.prWatch, p.prWatch);
  if (body.setupFlow !== undefined) p.setupFlow = body.setupFlow ? setupFlow.normalize(body.setupFlow, current.setupDefaults) : null;
  if (body.deploy !== undefined) {
    const d = body.deploy || {};
    const targetId = String(d.targetId || '');
    const t = targetId ? getDeployTarget(targetId) : null;
    if (targetId && !t) throw httpError(400, 'That deployment does not exist');
    if (t && t.projectId && t.projectId !== p.id) throw httpError(400, `"${t.name}" belongs to another project`);
    if (d.auto === true && !t) throw httpError(400, 'Pick a default deployment to deploy automatically');
    p.deploy = { targetId: t ? t.id : '', auto: Boolean(t) && d.auto === true };
  } else p.deploy ||= { targetId: '', auto: false };
}

function createProject(body) {
  if (!body.repoPath) throw httpError(400, 'Repo path is required');
  // One project only (lib/single-project.js): a second one is refused.
  if (current.projects.length) throw httpError(409, 'This server works with one project. Edit the existing project instead.');
  const dup = current.projects.find((x) => path.resolve(x.repoPath).toLowerCase() === path.resolve(String(body.repoPath)).toLowerCase());
  if (dup) throw httpError(409, `The project "${dup.name}" already uses this folder`);
  const p = newProject({ polling: POLL_DEFAULTS() }, current.projects.length);
  applyProjectFields(p, { name: body.name || path.basename(String(body.repoPath)), ...body });
  current.projects.push(p);
  readProjectWorkflows(p); // a repo that already has .claude/workflows brings them along
  save();
  return p;
}

function updateProject(id, body) {
  const p = getProject(id);
  if (!p) throw httpError(404, 'Project not found');
  applyProjectFields(p, body);
  save();
  return p;
}

function deleteProject(id) {
  if (!getProject(id)) throw httpError(404, 'Project not found');
  // The project's workflows leave the app (their files stay in <repo>/.claude/workflows and come back if it is added again).
  current.workflows = current.workflows.filter((w) => w.projectId !== id);
  // The project's own agents go with it, unless a workflow still uses them.
  const own = current.customAgents.filter((a) => a.projectId === id);
  const used = own.filter((a) => workflowsUsing(a.id).length);
  if (used.length) throw httpError(409, `This project's agents are used by workflows: ${used.map((a) => `${a.name} (${workflowsUsing(a.id).map((w) => w.name).join(', ')})`).join('; ')}. Remove them from those workflows first.`);
  current.customAgents = current.customAgents.filter((a) => a.projectId !== id);
  // The project's own skills go too (taken away from the agents that had them).
  const gone = new Set(current.skills.filter((k) => k.projectId === id).map((k) => k.id));
  current.skills = current.skills.filter((k) => !gone.has(k.id));
  for (const a of current.customAgents) a.skills = a.skills.filter((x) => !gone.has(x));
  current.projects = current.projects.filter((p) => p.id !== id);
  save();
  memory.dropProject(id);
  for (const a of own) memory.dropAgent(a.id);
}

function rotateWebhookToken(id) {
  const p = getProject(id);
  if (!p) throw httpError(404, 'Project not found');
  p.webhook.token = newToken();
  save();
  return p;
}

// ---------- ticket connections ----------
const connections = () => current.connections;
const getConnection = (id) => current.connections.find((c) => c.id === id) || null;

function applyConnectionFields(c, body) {
  if (body.provider !== undefined) {
    if (!trackers.PROVIDERS[body.provider]) throw httpError(400, `Unknown ticket system "${body.provider}"`);
    c.provider = body.provider;
  }
  const provider = trackers.PROVIDERS[c.provider];
  if (typeof body.name === 'string') {
    const name = body.name.trim().slice(0, 60);
    if (!name) throw httpError(400, 'Connection name is required');
    if (current.connections.some((o) => o.id !== c.id && o.name.toLowerCase() === name.toLowerCase())) throw httpError(400, `A connection named "${name}" already exists`);
    c.name = name;
  }
  if (typeof body.baseUrl === 'string' || !c.baseUrl) {
    const u = trackers.auth.safeUrl(body.baseUrl || provider.defaultBaseUrl);
    if (!u || u.search || u.hash) throw httpError(400, 'Base URL must be an https URL without ?query or #fragment (http is allowed only for localhost)');
    c.baseUrl = u.href.replace(/\/+$/, '');
  }
  if (body.auth || !c.auth) c.auth = trackers.auth.mergeAuth(c.auth, body.auth || { type: provider.defaultAuth, ...(provider.authDefaults?.[provider.defaultAuth] || {}) }, provider.authTypes);
  else if (!provider.authTypes.includes(c.auth.type)) throw httpError(400, `${provider.label} does not support this auth type`);
  const opts = {};
  for (const o of provider.options || []) {
    let v = body.options?.[o.key] ?? c.options?.[o.key] ?? o.default;
    v = String(v ?? '').trim();
    if (o.type === 'select' && !o.choices.some((ch) => ch.value === v)) v = o.default;
    if (o.type === 'path' && v && !v.startsWith('/')) throw httpError(400, `${o.label} must start with "/"`);
    if (o.type === 'json' && v) {
      v = v.replace(/\r?\n\s*/g, ' '); // pasted multi-line JSON is kept on one line
      let parsed;
      try { parsed = JSON.parse(v.replace(/\{\w+\}/g, '0')); } catch (e) { throw httpError(400, `${o.label} is not valid JSON (${e.message})`); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw httpError(400, `${o.label} must be a JSON object`);
    }
    if (/[\r\n]/.test(v) || v.length > (o.type === 'json' ? 4000 : 500)) throw httpError(400, `${o.label} is invalid`);
    opts[o.key] = v;
  }
  c.options = opts;
  // Custom CA for company servers / TLS-inspecting proxies (public certificates only; checking is never disabled).
  if (body.tls && typeof body.tls.caPem === 'string') {
    let parsed;
    try { parsed = net.parseCaPem(body.tls.caPem); } catch (e) { throw httpError(400, e.message); }
    c.tls = parsed.pem ? { caPem: parsed.pem } : null;
  }
}

function publicTls(c) {
  if (!c.tls?.caPem) return { certs: [] };
  try { return { certs: net.parseCaPem(c.tls.caPem).certs }; } catch { return { certs: [], error: 'stored CA could not be read' }; }
}

function createConnection(body) {
  const c = { id: crypto.randomBytes(4).toString('hex'), name: '', provider: body.provider, baseUrl: '', options: {}, auth: null };
  if (!body.name && trackers.PROVIDERS[body.provider]) body = { ...body, name: trackers.PROVIDERS[body.provider].label };
  applyConnectionFields(c, body);
  current.connections.push(c);
  save();
  return c;
}

function updateConnection(id, body) {
  const c = getConnection(id);
  if (!c) throw httpError(404, 'Connection not found');
  const copy = JSON.parse(JSON.stringify(c));
  applyConnectionFields(copy, body); // validate fully before changing the stored one
  Object.assign(c, copy);
  trackers.auth.forgetToken(c.id);
  save();
  return c;
}

function deleteConnection(id) {
  const c = getConnection(id);
  if (!c) throw httpError(404, 'Connection not found');
  const users = current.projects.filter((p) => p.tracker?.connectionId === id);
  if (users.length) throw httpError(409, `Used by: ${users.map((p) => p.name).join(', ')}. Change those projects' ticket source first.`);
  current.connections = current.connections.filter((x) => x.id !== id);
  trackers.auth.forgetToken(id);
  save();
}

/** The project's ticket connection and scope, or a clear error. */
function trackerOf(project) {
  const t = project?.tracker;
  if (!t?.connectionId) throw httpError(400, `${project?.name || 'This project'} has no ticket source. Pick one on the Projects page.`);
  const conn = getConnection(t.connectionId);
  if (!conn) throw httpError(400, `The ticket connection of ${project.name} was deleted. Pick another on the Projects page.`);
  return { conn, scope: t.scope, provider: trackers.PROVIDERS[conn.provider] };
}

// ---------- ticket polling (replaces schedules) ----------
// The project's ticket source is checked every `intervalSec` seconds; matching tickets that were not started before get
// a chat each, started in parallel (at most `maxParallel` working at once, the rest queue). Filters are applied in the
// ticket system's own query (Jira: JQL). "Only new": tickets that already match when polling is switched on (or when the
// filters change) are recorded as seen without starting, so only tickets that appear afterwards are worked on.
const POLL_LIST_RE = /^[\p{L}\p{N} _.\-@()'/:#&+]{1,60}$/u; // no " or \ : values are quoted inside JQL
const POLL_DEFAULTS = () => ({
  enabled: false, intervalSec: 30, statuses: [], types: [], assignee: '', labels: [], onlyNew: true,
  action: 'develop', maxParallel: 2, baseline: true, since: null,
  seen: [], // tickets polling started (never started again)
  baselineIds: [], // tickets that already matched when polling began: skipped only while "Only new" is on
  workflowId: '', // run each ticket through this workflow (e.g. the agent team); '' = the project's own mode
  postComments: false, // agents may post <ticket-comment> text (e.g. clarification questions) on the ticket
  attachScreenshots: undefined, // attach testers' screenshots (original + marked) to the ticket; default: same as postComments
  updateStatus: undefined, // move the ticket through the board as the pipeline runs; default: same as postComments
  statusMap: { started: 'In Progress', devComplete: 'Dev Complete', testing: 'Test in Progress', prOpened: 'PR Generated', finished: '' },
  waiting: {}, // ticketId → { since, comments }: pipelines stopped for clarification, restarted on a new comment
});

function pollList(v, what) {
  const raw = Array.isArray(v) ? v : String(v ?? '').split(',');
  const list = [...new Set(raw.map((x) => String(x).trim()).filter(Boolean))];
  if (list.length > 20) throw httpError(400, `${what}: at most 20 values`);
  for (const x of list) if (!POLL_LIST_RE.test(x)) throw httpError(400, `${what}: "${x.slice(0, 40)}" has characters that are not allowed (no quotes or backslashes)`);
  return list;
}

/** Validate polling options; returns the next config (state such as `seen` is kept unless the filters changed). */
function normalizePolling(body, cur = POLL_DEFAULTS()) {
  const b = body && typeof body === 'object' ? body : {};
  const next = { ...POLL_DEFAULTS(), ...cur };
  if (typeof b.enabled === 'boolean') next.enabled = b.enabled;
  if (typeof b.onlyNew === 'boolean') next.onlyNew = b.onlyNew;
  if (typeof b.postComments === 'boolean') next.postComments = b.postComments;
  if (typeof b.attachScreenshots === 'boolean') next.attachScreenshots = b.attachScreenshots;
  if (typeof next.attachScreenshots !== 'boolean') next.attachScreenshots = Boolean(next.postComments);
  if (typeof b.updateStatus === 'boolean') next.updateStatus = b.updateStatus;
  if (typeof next.updateStatus !== 'boolean') next.updateStatus = Boolean(next.postComments);
  const defMap = POLL_DEFAULTS().statusMap;
  const curMap = { ...defMap, ...(next.statusMap && typeof next.statusMap === 'object' ? next.statusMap : {}) };
  if (b.statusMap && typeof b.statusMap === 'object') {
    for (const k of Object.keys(defMap)) {
      if (b.statusMap[k] === undefined) continue;
      const v = String(b.statusMap[k] || '').trim();
      if (v && !POLL_LIST_RE.test(v)) throw httpError(400, `Status "${v.slice(0, 40)}": letters, digits, spaces and - _ . ( ) only`);
      curMap[k] = v;
    }
  }
  next.statusMap = Object.fromEntries(Object.keys(defMap).map((k) => [k, curMap[k] || '']));
  if (b.workflowId !== undefined) {
    const id = String(b.workflowId || '');
    if (id && !current?.workflows?.some((w) => w.id === id)) throw httpError(400, 'That workflow does not exist');
    next.workflowId = id;
  }
  if (!next.waiting || typeof next.waiting !== 'object') next.waiting = {};
  if (!Array.isArray(next.baselineIds)) next.baselineIds = [];
  if (b.intervalSec !== undefined) {
    const n = Math.round(Number(b.intervalSec));
    if (!Number.isFinite(n) || n < 15 || n > 3600) throw httpError(400, 'Check every 15 to 3600 seconds');
    next.intervalSec = n;
  }
  if (b.maxParallel !== undefined) {
    const n = Math.round(Number(b.maxParallel));
    if (!Number.isFinite(n) || n < 1 || n > 5) throw httpError(400, 'Tickets worked on at the same time: 1 to 5');
    next.maxParallel = n;
  }
  if (b.action !== undefined) next.action = actions.pick(b.action, next.action);
  if (b.statuses !== undefined) next.statuses = pollList(b.statuses, 'Status');
  if (b.types !== undefined) next.types = pollList(b.types, 'Issue type');
  if (b.labels !== undefined) next.labels = pollList(b.labels, 'Label');
  if (b.assignee !== undefined) {
    const a = String(b.assignee || '').trim();
    if (a && !POLL_LIST_RE.test(a)) throw httpError(400, 'Assignee: use an account ID / username, "currentUser()" or "unassigned" (no quotes)');
    next.assignee = a;
  }
  // Switching on, or changing what matches, starts a fresh "only new" baseline.
  const filtersChanged = ['statuses', 'types', 'labels', 'assignee', 'onlyNew'].some((k) => JSON.stringify(next[k]) !== JSON.stringify(cur[k]));
  if ((next.enabled && !cur.enabled) || filtersChanged) { next.baseline = true; next.baselineIds = []; next.since = next.enabled ? Date.now() : null; }
  if (!next.enabled) next.since = null;
  return next;
}

/** A project's ticket settings (polling, comments, status moves). Without an id: the first project's (or defaults). */
const polling = (projectId) => (projectId ? getProject(projectId) : current.projects[0])?.polling || POLL_DEFAULTS();
function pollProject(projectId) {
  const p = getProject(String(projectId || '')) || (current.projects.length === 1 ? current.projects[0] : null);
  if (!p) throw httpError(400, 'Pick a project');
  return p;
}
function updatePolling(projectId, body) {
  const p = pollProject(projectId);
  if (body?.workflowId && getWorkflow(String(body.workflowId))?.projectId !== p.id) throw httpError(400, 'Pick a workflow of this project');
  p.polling = normalizePolling(body, p.polling || POLL_DEFAULTS());
  save();
  return p.polling;
}
/** After a poll: remember the tickets it started (or recorded as the baseline). */
function markPolled(projectId, ticketIds, { baselineDone = false } = {}) {
  const p = pollProject(projectId).polling;
  // The baseline list is kept apart from started tickets, so switching "Only new" off picks those tickets up.
  if (baselineDone) { p.baseline = false; p.baselineIds = ticketIds.map(String).slice(0, 2000); save(); return; }
  if (ticketIds.length) p.seen = [...new Set([...ticketIds.map(String), ...p.seen])].slice(0, 2000);
  if (ticketIds.length) save();
}
/** A polled ticket's pipeline stopped for clarification: start it again once the ticket has more than `comments` comments. */
function markWaiting(projectId, ticketId, comments) {
  const p = pollProject(projectId).polling;
  p.waiting = { ...(p.waiting || {}), [String(ticketId)]: { since: Date.now(), comments: Number(comments) || 0 } };
  save();
}
function clearWaiting(projectId, ids) {
  const p = pollProject(projectId).polling;
  const w = { ...(p.waiting || {}) };
  for (const id of ids) delete w[String(id)];
  p.waiting = w;
  save();
}
const publicPolling = (p) => ({ ...p, seen: undefined, seenCount: (p.seen || []).length, baselineIds: undefined, baselineCount: (p.baselineIds || []).length, waiting: undefined,
  waitingFor: Object.entries(p.waiting || {}).map(([id, w]) => ({ id, since: w.since })) });

/** The setup flow a project uses: its own, else the global default. */
const setupFlowOf = (project) => setupFlow.effective(project, current.setupDefaults);

/** Remember the latest project setup result (run id, tech stack, installed skills). */
function setProjectSetup(id, patch) {
  const p = getProject(id);
  if (!p) return;
  p.setup = { ...(p.setup && p.setup.runId === patch.runId ? p.setup : {}), ...patch };
  save();
}

/** Find the project whose webhook token matches, comparing in constant time. */
function projectByToken(given) {
  let found = null;
  for (const p of current.projects) if (secure.safeEqual(given, p.webhook.token)) found = p; // no early exit: constant time
  return found;
}

/** The one place a webhook token leaves the server: the URL path for a single project, on an explicit request. */
function webhookPath(id) {
  const p = getProject(id);
  if (!p) throw httpError(404, 'Project not found');
  return `/api/webhook/${p.webhook.token}`;
}

function rememberRepo(repo) {
  current.recentRepos = [repo, ...current.recentRepos.filter((r) => r !== repo)].slice(0, 10);
  save();
}

module.exports = {
  load, get, publicView, update, rememberRepo,
  projects, getProject, defaultProject, projectForRepo, projectContaining, createProject, updateProject, deleteProject, rotateWebhookToken, projectByToken, webhookPath, setProjectSetup, setupFlowOf,
  connections, getConnection, createConnection, updateConnection, deleteConnection, trackerOf,
  markSeeded: () => save(),
  polling, updatePolling, markPolled, markWaiting, clearWaiting, MODELS, AGENT_TEAM_WORKFLOW,
  deployTargets, getDeployTarget, createDeployTarget, updateDeployTarget, deleteDeployTarget, recordDeploy,
  customAgents, workflows, getWorkflow, workflowsOf, reloadWorkflows, workflowAgentsOf: (pid) => workflowAgents(pid), createAgent, updateAgent, deleteAgent, createWorkflow, updateWorkflow, deleteWorkflow, compileWorkflow,
  skills, everyAgentSkills, createSkill, updateSkill, deleteSkill, setSkillAgents,
  PERMISSION_MODES, PERMISSION_INFO, RUN_MODES, MODEL_RE,
};
