// Run store + Claude process management.
// A "run" is one chat. Modes:
//   direct / workflow: one Claude session; replies resume it.
//   flow: a multi-agent tree. Phases run in order; the agents inside a phase run IN PARALLEL:
//         plan → develop (parallel sub-tasks in isolated git worktrees) → integrate (only if patches conflict)
//         → verify (Tester / Reviewer / Security in parallel) → fix loop → verify …

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const agents = require('./agents');
const wt = require('./worktree');
const settings = require('./settings');
const framework = require('./framework');
const actions = require('./actions');
const claudeLimits = require('./claude-limits');
const snapshots = require('./snapshots');
const gitops = require('./gitops');
const tokens = require('./tokens');
const promptOptimizer = require('./prompt-optimizer');
const deploy = require('./deploy');
const memory = require('./memory');
const setupFlow = require('./setup-flow');
const confidence = require('./confidence');
const repoMap = require('./repo-map');
const trackers = require('./trackers');
const localDb = require('./local-db');
const kdStack = require('./kd-stack'); // KDBE + KDFE for the playwright-tester, started and stopped per ticket // AGENTOVIX .NET: agents always get the local sandbox DB (config/local-db.json)
const pullRequests = require('./pullrequests');
const workspaces = require('./workspaces');
const evidence = require('./evidence');
const projectContext = require('./project-context');
const skillsLib = require('./skills');
const screenshots = require('./screenshots');
const report = require('./report');
const agentConfig = require('./agent-config');
const telemetry = require('./telemetry');
const prWatch = require('./pr-watch');
const agentSkills = require('./agent-skills');
const wfLib = require('./workflows');

const RUNS_DIR = path.join(__dirname, '..', 'runs');
const WT_ROOT = path.join(__dirname, '..', 'worktrees'); // same folder lib/worktree.js uses
const PATCH_DIR = path.join(WT_ROOT, '_patches');
const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';
fs.mkdirSync(RUNS_DIR, { recursive: true });
require('./secure-store').restrictDir(RUNS_DIR); // chat logs can hold ticket text and code: owner-only

/** @type {Map<string, any>} */
const runs = new Map();
const listeners = new Set(); // SSE clients of /api/stream (run list updates)
const procs = new Map();     // runId -> Map(key -> child process); kept out of the saved run
const lastBroadcast = new Map();
const optimizers = new Map(); // runId -> { proc, cancelled } while the prompt optimizer runs before the first agent
const deploying = new Map();  // runId -> Map(deployId -> AbortController) while a deployment runs

const metaPath = (id) => path.join(RUNS_DIR, `${id}.json`);
const logPath = (id) => path.join(RUNS_DIR, `${id}.jsonl`);
const turnsDir = (id) => path.join(RUNS_DIR, `${id}.turns`); // one <turn>.patch per Claude turn
const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const httpError = (status, message) => Object.assign(new Error(message), { status });
const procsOf = (run) => { if (!procs.has(run.id)) procs.set(run.id, new Map()); return procs.get(run.id); };
const isBusy = (run) => procsOf(run).size > 0 || optimizers.has(run.id) || Boolean(run.flow?.busy) || Boolean(deploying.get(run.id)?.size) ||
  Boolean(run.flow?.stages.some((s) => s.status === 'running')); // includes agents still creating their worktree

function addUsage(target, u = {}) {
  target.input += u.input_tokens || 0;
  target.output += u.output_tokens || 0;
  target.cacheRead += u.cache_read_input_tokens || 0;
  target.cacheWrite += u.cache_creation_input_tokens || 0;
}

// ---------- persistence ----------
function sleepSync(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ } }

/** Atomic: write a temp file, then rename over the old one (retried: Windows briefly locks files that are being read). */
function saveMeta(run) {
  const { clients, events, ...meta } = run;
  const file = metaPath(run.id);
  const tmp = `${file}.${process.pid}.tmp`;
  const data = JSON.stringify(meta, null, 2);
  try {
    fs.writeFileSync(tmp, data);
    for (let i = 0; ; i++) {
      try { fs.renameSync(tmp, file); return; } catch (e) {
        if (i >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
        sleepSync(15 * (i + 1));
      }
    }
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    fs.writeFileSync(file, data); // last resort: a plain write still beats losing the state
  }
}

function readEvents(id) {
  if (!fs.existsSync(logPath(id))) return [];
  const events = [];
  let bad = 0;
  for (const l of fs.readFileSync(logPath(id), 'utf8').split('\n')) {
    if (!l.trim()) continue;
    try { events.push(JSON.parse(l)); } catch { bad++; } // e.g. a line cut short by a crash: skip only that line
  }
  if (bad) console.warn(`Run ${id}: skipped ${bad} unreadable event line(s)`);
  return events;
}

function load() {
  for (const f of fs.readdirSync(RUNS_DIR)) {
    if (!f.endsWith('.json')) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(RUNS_DIR, f), 'utf8'));
      const events = readEvents(meta.id);
      meta.seqNext = events.reduce((m, e) => (Number.isFinite(e.seq) ? Math.max(m, e.seq + 1) : m), 0);
      for (const t of meta.turnLog || []) if (!t.endedAt) { t.endedAt = meta.updatedAt || Date.now(); t.interrupted = true; }
      if (meta.status === 'running') meta.status = 'interrupted';
      for (const d of meta.deploys || []) if (d.status === 'running') Object.assign(d, { status: 'failed', error: 'Interrupted by a server restart', endedAt: meta.updatedAt || Date.now() });
      if (meta.flow) {
        meta.flow.busy = '';
        meta.flow.phases ||= [];
        for (const s of meta.flow.stages || []) if (s.status === 'running') s.status = 'interrupted';
      }
      const run = { source: { type: 'ui' }, ...meta, events, clients: new Set() };
      // Chats from before projects existed: attach them to the project with the same repo.
      if (run.projectId === undefined) run.projectId = settings.projectForRepo(run.repoPath)?.id || null;
      delete run.proc;
      // The event log is the source of truth for totals (also backfills chats saved before usage tracking).
      run.usage = emptyUsage(); run.turns = 0; run.costUsd = 0;
      for (const ev of events) {
        if (ev.kind === 'claude' && ev.msg?.type === 'result') {
          addUsage(run.usage, ev.msg.usage); run.turns++; run.costUsd += ev.msg.total_cost_usd || 0;
        }
      }
      runs.set(meta.id, run);
    } catch (e) {
      console.warn(`Skipping unreadable run file ${f}: ${e.message}`);
    }
  }
}

// ---------- views & events ----------
function flowSummary(flow) {
  if (!flow) return null;
  return {
    agents: flow.agents, parallel: flow.parallel, gate: flow.gate, maxLoops: flow.maxLoops, loops: flow.loops,
    done: flow.done, note: flow.note || '', busy: flow.busy || '', git: flow.git,
    awaiting: flow.awaiting ? { kind: flow.awaiting.kind, label: flow.awaiting.label, step: flow.awaiting.step ?? null, approval: flow.awaiting.approval || '',
      items: flow.awaiting.items.map((i) => ({ agent: i.agent, label: i.label || '', nodeId: i.nodeId || null })) } : null,
    phases: flow.phases, setup: flow.setup || null, shots: flow.shots || null,
    workflow: flow.workflow ? { id: flow.workflow.id, name: flow.workflow.name, graph: flow.workflow.graph || null, deploys: flow.workflow.deploys || {},
      steps: flow.workflow.steps.map((st) => (st.gate ? { gate: true, label: st.label, nodeIds: st.nodeIds || [] } : { label: st.label, agents: st.items.map((i) => i.agent), nodeIds: st.items.map((i) => i.nodeId) })) } : null,
    custom: flow.custom ? Object.fromEntries(Object.entries(flow.custom).map(([id, a]) => [id, { name: a.name, icon: a.icon, check: a.check, readOnly: a.readOnly, model: a.model || '', skills: a.skillNames || [] }])) : null, tech: flow.tech || null, profile: flow.profile || null, install: flow.install || null,
    halt: flow.halt || null, postedComments: flow.postedComments || 0, offEdges: flow.offEdges || [],
    context: flow.context ? { commit: flow.context.commit, mode: flow.context.mode, solo: Boolean(flow.context.solo), skipped: Boolean(flow.context.skipped) } : null,
    stages: flow.stages.map(({ result, spec, commands, ...s }) => ({ ...s, commandCount: (commands || []).length, subagentCalls: (s.subagentCalls || []).map(({ prompt, result: r2, ...c }) => c), hasFeedback: Boolean(spec?.feedback), repliable: Boolean(s.sessionId && (!s.worktree || s.status === 'input')) })),
  };
}

const inputStages = (run) => (run.flow?.stages || []).filter((s) => s.status === 'input' && !s.supersededBy);

/** Who is waiting for the user: {kind:'question'|'permission', stage, turn, count} or null. */
function needsInputOf(r) {
  if (r.flow) {
    const list = inputStages(r);
    if (!list.length) return null;
    return { kind: list[0].needsInput?.kind || 'question', stage: list[0].id, turn: list[0].needsInput?.turn || null, count: list.length };
  }
  const p = r.pendingInput;
  return p ? { kind: p.kind, stage: null, turn: p.turn, count: 1 } : null;
}

function summary(r) {
  return {
    id: r.id, title: r.title, status: r.status, projectId: r.projectId || null, action: r.action || 'develop', repoPath: r.repoPath, mode: r.mode, model: r.model,
    permissionMode: r.permissionMode, createdAt: r.createdAt, updatedAt: r.updatedAt,
    costUsd: r.costUsd || 0, usage: r.usage, turns: r.turns || 0, source: r.source,
    sessionId: r.sessionId || r.flow?.stages.find((s) => s.sessionId)?.sessionId || null,
    activeMs: r.activeMs || 0, turnStartedAt: r.turnStartedAt || null, flow: flowSummary(r.flow),
    runningAgents: procsOf(r).size, needsInput: needsInputOf(r), git: r.git?.branch ? { branch: r.git.branch, base: r.git.base || null } : null,
    promptOpt: r.promptOpt ? { originalTokens: r.promptOpt.originalTokens, optimizedTokens: r.promptOpt.optimizedTokens, savedPct: r.promptOpt.savedPct, source: r.promptOpt.source } : null,
    optimizing: optimizers.has(r.id),
    deploys: r.deploys || [],
    confidence: r.confidence || null,
  };
}

function broadcastList(run, throttle = false) {
  if (throttle && Date.now() - (lastBroadcast.get(run.id) || 0) < 700) return;
  lastBroadcast.set(run.id, Date.now());
  const line = `data: ${JSON.stringify({ type: 'run', run: summary(run) })}\n\n`;
  for (const res of listeners) res.write(line);
}

function emit(run, event) {
  if (!Number.isFinite(run.seqNext)) run.seqNext = run.events.length;
  // seq is unique and increasing (also after corrupt log lines were skipped): SSE clients resume from it (Last-Event-ID).
  const ev = { seq: run.seqNext++, ts: Date.now(), ...event };
  run.events.push(ev);
  fs.appendFileSync(logPath(run.id), JSON.stringify(ev) + '\n');
  const line = `id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`;
  for (const res of run.clients) res.write(line);
}

function setStatus(run, status) {
  run.updatedAt = Date.now();
  const changed = run.status !== status;
  run.status = status;
  saveMeta(run);
  if (changed) emit(run, { kind: 'status', status });
  broadcastList(run);
  if (changed) for (const hook of statusHooks) { try { hook(run); } catch (e) { console.error('status hook failed:', e.message); } }
}
const statusHooks = []; // e.g. the ticket-batch queue starts the next chat when one finishes
const onStatus = (fn) => statusHooks.push(fn);
// A run that stops, fails or completes never keeps KDBE + KDFE running.
onStatus((run) => { if (['stopped', 'failed', 'completed'].includes(run.status) && kdStack.holds(run)) kdStack.release(run); });

/** A chat that could not start at all (used by queues so it is not retried forever). */
function markFailed(run, message) {
  emit(run, { kind: 'flow_note', level: 'err', text: message });
  setStatus(run, 'failed');
}

// ---------- create ----------
function create({ story, title, projectId, repoPath, mode, permissionMode, model, source, flow, setup, action, promptOpt, optimizePrompt }) {
  const id = `${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
  const approved = promptOpt && mode !== 'setup' ? approvedPromptOpt(promptOpt, story) : null;
  const run = {
    id, title: (title || approved?.plan?.title || (approved?.original || story).split('\n')[0]).slice(0, 100), story, projectId: projectId || null, action: actions.pick(action), repoPath, mode, permissionMode,
    model: model || '', sessionId: null, status: 'pending', costUsd: 0, usage: emptyUsage(), turns: 0,
    activeMs: 0, turnStartedAt: null, source: source || { type: 'ui' },
    turnSeq: 0, turnLog: [], baseTree: null, pendingInput: null, seqNext: 0,
    createdAt: Date.now(), updatedAt: Date.now(), events: [], clients: new Set(),
  };
  // "Every agent uses it" skills (e.g. the Token optimizer): copied now, like the agents, so later edits do not change this chat.
  const globalSkills = mode === 'flow' ? settings.everyAgentSkills(projectId || null) : [];
  if (mode === 'flow' && flow?.workflowId) {
    // n8n-style workflow made in the editor: compiled now, so later edits of the workflow or its agents do not change this chat.
    const wf = settings.compileWorkflow(String(flow.workflowId), projectId || null);
    const chain = wf.steps.map((st) => st.label).join(' → ');
    const w = settings.getWorkflow(wf.id);
    if (w.turbo === true) run.permissionMode = 'turbo'; // the workflow is set to run unattended (Workflows editor → Turbo)
    run.flow = {
      agents: wf.agents, parallel: w.parallel, gate: false, maxLoops: w.maxLoops,
      loops: 0, phases: [], stages: [], awaiting: null, done: false, note: '', busy: '', git: null,
      workflow: { id: wf.id, name: wf.name, steps: wf.steps, deploys: wf.deploys || {},
        graph: { nodes: w.nodes.map(({ id: nid, type, x, y, agent, target, label }) => ({ id: nid, type, x, y, ...(agent ? { agent } : {}), ...(target ? { target } : {}), ...(label ? { label } : {}) })), edges: w.edges,
          incoming: wf.graph.incoming, types: wf.graph.types } },
      custom: Object.fromEntries(Object.entries(wf.custom).map(([id, def]) => [id, agents.customAgent({ ...def, skills: skillsLib.merge(def.skills, globalSkills) }, chain)])),
    };
  } else if (mode === 'flow') {
    run.flow = {
      agents: agents.normalizeAgents(flow?.agents || agents.SELECTABLE),
      parallel: Math.max(1, Math.min(4, Number(flow?.parallel ?? 3) || 1)),
      gate: Boolean(flow?.gate),
      maxLoops: Math.max(0, Math.min(5, Number(flow?.maxLoops ?? 2) || 0)),
      loops: 0, phases: [], stages: [], awaiting: null, done: false, note: '', busy: '', git: null,
    };
  }
  if (run.flow && globalSkills.length) run.flow.globalSkills = globalSkills;
  // Tester screenshots: on / off / auto (auto = when the project's tech stack has a user interface).
  if (run.flow && mode === 'flow') run.flow.shots = screenshots.decide(flow?.screenshots, settings.getProject(projectId));
  if (mode === 'setup') {
    // Project setup: same engine and agent tree as a flow, with its own phases (see setupScanSpec).
    // The project's setup flow (or the global default): which steps run, chunk size, context mode, approval, final check.
    const opts = setupFlow.normalize(setup?.flow || {});
    run.setupProject = setup?.projectName || '';
    run.flow = {
      agents: [...(opts.installer ? ['installer'] : []), ...opts.scouts, ...(opts.writeContext ? ['writer'] : []), ...(opts.finalCheck ? ['ctx_checker'] : [])],
      parallel: Math.max(1, opts.scouts.length + (opts.installer ? 1 : 0), opts.chunks), gate: false, maxLoops: 0,
      loops: 0, phases: [], stages: [], awaiting: null, done: false, note: '', busy: '', git: null,
      setup: { ...opts }, tech: null, install: null, context: null,
    };
  }
  if (approved) {
    // The user reviewed the optimized prompt before starting: story = the (edited) optimized text, no second optimization.
    run.originalStory = approved.original;
    run.promptOpt = approved.meta;
  } else if (optimizePrompt && mode !== 'setup') run.optimizePending = true; // optimized by start(), before the first agent
  runs.set(id, run);
  saveMeta(run);
  emit(run, { kind: 'created', source: run.source, flow: run.flow ? { agents: run.flow.agents, parallel: run.flow.parallel, gate: run.flow.gate, maxLoops: run.flow.maxLoops, ...(run.flow.workflow ? { workflow: run.flow.workflow.name } : {}) } : null });
  if (approved) emitPromptOptimized(run, approved.plan, approved.meta.costUsd, approved.note);
  broadcastList(run);
  return run;
}

// ---------- prompt optimizer (v3) ----------
/** A promptOpt object from the client (the review card): sanitised; token counts are recomputed here. */
function approvedPromptOpt(p, story) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const original = String(p.original ?? '').slice(0, 200000);
  if (!original.trim()) return null;
  const plan = promptOptimizer.sanitizePlan(p.plan) || promptOptimizer.sanitizePlan({});
  plan.prompt = story.slice(0, 20000);
  const originalTokens = tokens.estimateTokens(original), optimizedTokens = tokens.estimateTokens(story);
  const cost = Number(p.costUsd);
  return {
    original, plan,
    note: typeof p.note === 'string' ? p.note.slice(0, 300) : '',
    meta: { originalTokens, optimizedTokens, savedPct: savedPctOf(originalTokens, optimizedTokens), source: p.source === 'ai' ? 'ai' : 'local',
      costUsd: Number.isFinite(cost) ? Math.max(0, Math.min(10, cost)) : 0, at: 'create' },
  };
}
const savedPctOf = (o, n) => (o ? Math.round((Math.max(0, o - n) / o) * 100) : 0);

function emitPromptOptimized(run, plan, costUsd, note) {
  const m = run.promptOpt;
  emit(run, { kind: 'prompt_optimized', original: run.originalStory, optimized: run.story, plan, originalTokens: m.originalTokens,
    optimizedTokens: m.optimizedTokens, savedPct: m.savedPct, source: m.source, costUsd: costUsd || 0, ...(note ? { note } : {}) });
}

/** The story went into one more agent prompt: count the tokens the optimization saved there (Usage page). */
function countStoryUse(run) {
  if (!run.promptOpt) return;
  const per = Math.max(0, run.promptOpt.originalTokens - run.promptOpt.optimizedTokens);
  const t = run.tokenSavings ||= { promptTokensSaved: 0, agents: 0 };
  t.agents++;
  t.promptTokensSaved = per * t.agents;
}

/** Optimizer model: the economy light model when set, else the prompt-optimizer model (default haiku). */
function optimizerModel() {
  const t = settings.get().tokens || {};
  return (t.economy && t.lightModel) || t.promptOptimizer?.model || '';
}

/** Optimize run.story before the first agent (optimizePrompt). Resolves false when the run was stopped/deleted meanwhile. */
async function optimizeAtStart(run) {
  const slot = { proc: null, cancelled: false };
  optimizers.set(run.id, slot);
  setStatus(run, 'running');
  let res;
  try {
    res = await promptOptimizer.optimize({
      story: run.story, title: run.title, project: settings.getProject(run.projectId), action: run.action, mode: run.mode,
      flow: run.flow, model: optimizerModel(), onProc: (p) => { slot.proc = p; if (slot.cancelled) p.cancel(); },
    });
  } finally {
    if (optimizers.get(run.id) === slot) optimizers.delete(run.id);
  }
  if (slot.cancelled || !runs.has(run.id) || run.status === 'stopped') return false;
  run.originalStory = run.story;
  run.story = res.optimized.text;
  run.optimizePending = false;
  run.promptOpt = { originalTokens: res.original.tokens, optimizedTokens: res.optimized.tokens, savedPct: res.savedPct, source: res.source,
    costUsd: res.costUsd || 0, at: 'start' };
  saveMeta(run);
  emitPromptOptimized(run, res.plan, res.costUsd, res.note);
  broadcastList(run);
  return true;
}

// ---------- one Claude turn ----------
function activityOf(c) {
  const i = c.input || {};
  const what = i.file_path || i.path || i.command || i.pattern || i.description || i.url || '';
  const short = String(what).replace(/\\/g, '/').split('/').slice(-2).join('/');
  return `${c.name}${short ? ` ${short.slice(0, 60)}` : ''}`;
}

const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const MAX_LINE = 8 * 1024 * 1024;          // one stdout line larger than this is dropped
const TOOL_RESULT_LIMIT = 60 * 1024;       // stored tool_result text per block
const SNAPSHOT_TIMEOUT = Number(process.env.CC_SNAPSHOT_TIMEOUT_MS) || 5000; // before-snapshot; slower → tools mode
const CAPTURE_TIMEOUT = 60000;
const MAX_TRACKED_FILES = 300;
const ZERO = () => ({ files: 0, add: 0, del: 0 });

const cwdKey = (d) => { const p = path.resolve(d); return process.platform === 'win32' ? p.toLowerCase() : p; };
const withTimeout = (p, ms) => new Promise((resolve) => {
  const t = setTimeout(() => resolve(null), ms);
  Promise.resolve(p).then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(null); });
});
const clipStr = (v, n) => { const s = String(v ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };

// Turns working in the same folder at the same time (e.g. parallel verifiers in the repo): their git deltas overlap.
const activeCwds = new Map(); // cwdKey -> Set(turn ctx)
function claimCwd(ctx) {
  const k = cwdKey(ctx.cwd);
  if (!activeCwds.has(k)) activeCwds.set(k, new Set());
  const set = activeCwds.get(k);
  if (set.size) { ctx.shared = true; for (const o of set) o.shared = true; }
  set.add(ctx);
}
function releaseCwd(ctx) {
  const k = cwdKey(ctx.cwd);
  const set = activeCwds.get(k);
  if (set) { set.delete(ctx); if (!set.size) activeCwds.delete(k); }
}

function readText(abs) {
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return null;
    if (st.size > 2 * 1024 * 1024) return `\0large file ${st.size} ${st.mtimeMs}`;
    return fs.readFileSync(abs, 'utf8');
  } catch { return null; }
}
const relTo = (base, abs) => {
  const r = path.relative(base, abs);
  return (r && !r.startsWith('..') && !path.isAbsolute(r) ? r : abs).replace(/\\/g, '/');
};

/** Remember what this turn's tools touched (and the file content before the tool ran, for tools mode). */
function trackTools(ctx, blocks) {
  for (const b of blocks) {
    if (b?.type !== 'tool_use') continue;
    const i = b.input || {};
    if (SHELL_TOOLS.has(b.name)) ctx.usedShell = true;
    if (b.name === 'AskUserQuestion' && Array.isArray(i.questions)) ctx.askTool = i;
    const f = i.file_path || i.notebook_path;
    if (!EDIT_TOOLS.has(b.name) || typeof f !== 'string' || !f) continue;
    const abs = path.resolve(ctx.cwd, f);
    ctx.touched.add(abs);
    // The CLI runs the tool after it streamed the tool_use, so reading now normally gets the old content.
    if (!ctx.beforeContents.has(abs) && ctx.beforeContents.size < MAX_TRACKED_FILES) ctx.beforeContents.set(abs, readText(abs));
    if (b.name === 'Edit') ctx.edits.push({ abs, edits: [i] });
    if (b.name === 'MultiEdit' && Array.isArray(i.edits)) ctx.edits.push({ abs, edits: i.edits });
  }
}

/** Tools mode: unified diffs of the files Claude's edit tools touched. */
function toolsDiff(ctx) {
  const files = [], texts = [];
  for (const [abs, before0] of ctx.beforeContents) {
    const after = readText(abs);
    let before = before0;
    if (before === after && after !== null) {
      // The tool may already have run when the file was read: undo its Edit/MultiEdit inputs to recover the old text.
      let t = after;
      for (const e of ctx.edits.filter((x) => x.abs === abs).reverse()) {
        for (const x of [...e.edits].reverse()) {
          if (typeof x?.old_string !== 'string' || typeof x?.new_string !== 'string' || !x.new_string || !t.includes(x.new_string)) continue;
          t = x.replace_all ? t.split(x.new_string).join(x.old_string) : t.replace(x.new_string, () => x.old_string);
        }
      }
      before = t;
    }
    const d = snapshots.fileDiff(relTo(ctx.cwd, abs), before, after);
    if (d) { const { text, ...f } = d; files.push(f); texts.push(text); }
  }
  return { files, totals: snapshots.totalsOf(files), patch: texts.join('') };
}

/** After a turn: what it changed (git delta of its folder, or rebuilt from its edit tools). Emits turn_changes once. */
function captureTurn(run, ctx) {
  ctx.capture ||= (async () => {
    let res = null;
    try {
      if (!fs.existsSync(ctx.cwd)) res = { mode: ctx.before ? 'git' : 'tools', files: [], totals: ZERO(), patch: '' }; // worktree already removed
      else if (ctx.before) {
        const after = await withTimeout(snapshots.snap(ctx.cwd), CAPTURE_TIMEOUT);
        const d = after && await snapshots.diffTrees(after.top, ctx.before.tree, after.tree);
        if (d) {
          res = { mode: 'git', ...d };
          if (ctx.shared && !ctx.usedShell) {
            // Another agent worked in the same folder at the same time: keep only the files this agent's tools touched.
            const keep = [...ctx.touched].map((abs) => path.relative(after.top, abs).replace(/\\/g, '/')).filter((r) => r && !r.startsWith('..'));
            res = { mode: 'git', ...snapshots.filterDiff(d, keep) };
          }
        }
      }
      if (!res) res = { mode: 'tools', ...toolsDiff(ctx) };
    } catch (e) {
      res = { mode: ctx.before ? 'git' : 'tools', files: [], totals: ZERO(), patch: '' };
      console.warn(`turn ${ctx.turn} of ${run.id}: could not capture changes: ${e.message}`);
    } finally { releaseCwd(ctx); }
    if (!runs.has(run.id)) return; // deleted meanwhile
    const patch = snapshots.capPatch(res.patch || '');
    if (patch) {
      try { fs.mkdirSync(turnsDir(run.id), { recursive: true }); fs.writeFileSync(path.join(turnsDir(run.id), `${ctx.turn}.patch`), patch); } catch (e) { console.warn(`could not save turn patch: ${e.message}`); }
    }
    const files = res.files.slice(0, 500);
    const flags = { ...(ctx.shared ? { shared: true } : {}), ...(ctx.stopped ? { stopped: true } : {}), ...(res.files.length > files.length ? { moreFiles: res.files.length - files.length } : {}) };
    Object.assign(ctx.entry, { endedAt: Date.now(), mode: res.mode, files, totals: res.totals, ...flags });
    saveMeta(run);
    recordTurn(run, ctx, res);
    emit(run, { kind: 'turn_changes', turn: ctx.turn, ...(ctx.stage ? { stage: ctx.stage.id } : {}), mode: res.mode, files, totals: res.totals, ...flags });
  })();
  return ctx.capture;
}

// ---------- developer view: the exact Claude command of each turn, and the sub-agents an agent started ----------
/**
 * Keep the command line the server ran for this turn (binary + arguments, folder) and the prompt
 * it sent on stdin (saved next to the turn's patch). Settings → Developer options shows them in the chat.
 */
function recordCommand(run, ctx, args, cwd, opts) {
  try {
    const line = [path.basename(CLAUDE_BIN), ...args.map((a) => (/[\s"]/.test(a) && !/^".*"$/.test(a) ? `"${a}"` : a))].join(' ');
    const cmd = { line, cwd, stdin: `prompt on stdin (${String(opts.prompt || '').length.toLocaleString()} characters)`, at: Date.now() };
    fs.mkdirSync(turnsDir(run.id), { recursive: true });
    fs.writeFileSync(path.join(turnsDir(run.id), `${ctx.turn}.prompt.md`), String(opts.prompt || ''));
    ctx.entry.command = cmd;
    if (ctx.stage) (ctx.stage.commands ||= []).push({ turn: ctx.turn, ...cmd });
    emit(run, { kind: 'command', turn: ctx.turn, ...(ctx.stage ? { stage: ctx.stage.id } : {}), line, cwd });
  } catch { /* the developer view is optional */ }
}

/** Sub-agents an agent starts (Task / Agent tool calls) are tracked: what each was asked, when it started and finished. */
function trackSubagents(run, stage, blocks) {
  for (const b of blocks) {
    if (b?.type !== 'tool_use' || !['Task', 'Agent'].includes(b.name)) continue;
    const i = b.input || {};
    const call = { id: b.id, description: String(i.description || '').slice(0, 200), type: String(i.subagent_type || 'general-purpose').slice(0, 60),
      model: String(i.model || ''), background: Boolean(i.run_in_background), prompt: String(i.prompt || '').slice(0, 12000), startedAt: Date.now(), endedAt: null, status: 'running', result: '' };
    (stage.subagentCalls ||= []).push(call);
    const parallel = stage.subagentCalls.filter((c) => c.status === 'running').length;
    emit(run, { kind: 'flow_note', level: 'info', stage: stage.id, text: `👥 ${stage.name} started sub-agent: ${call.description || call.type}${parallel > 1 ? ` (${parallel} running in parallel)` : ''}${call.background ? ' ⚠ in the background' : ''}` });
  }
}
function finishSubagents(run, stage, msg) {
  const content = Array.isArray(msg.message?.content) ? msg.message.content : [];
  for (const c of content) {
    if (c?.type !== 'tool_result') continue;
    const call = (stage.subagentCalls || []).find((x) => x.id === c.tool_use_id && x.status === 'running');
    if (!call) continue;
    const text = Array.isArray(c.content) ? c.content.map((x) => x?.text || '').join('\n') : String(c.content || '');
    // Newer Claude Code starts sub-agents asynchronously: this first result is only the launch receipt. The real end
    // comes as a system "task_notification" (see subagentNotice).
    if (/^Async agent launched/i.test(text.trim())) { call.async = true; call.agentId = (/agentId:\s*(\w+)/.exec(text) || [])[1] || ''; continue; }
    call.endedAt = Date.now(); call.status = c.is_error ? 'failed' : 'done'; call.result = text.slice(0, 4000);
    emit(run, { kind: 'flow_note', level: c.is_error ? 'err' : 'ok', stage: stage.id, text: `👥 Sub-agent ${call.status === 'done' ? 'finished' : 'failed'}: ${call.description || call.type} (${Math.round((call.endedAt - call.startedAt) / 1000)} s)` });
  }
}
/** A background sub-agent finished (system message task_notification / task_updated). */
function subagentNotice(run, stage, msg) {
  if (msg.subtype !== 'task_notification') return;
  const call = (stage.subagentCalls || []).find((x) => x.status === 'running' && (x.id === msg.tool_use_id || (x.agentId && x.agentId === msg.task_id)));
  if (!call) return;
  const ok = !/fail|error|killed|cancel/i.test(String(msg.status || ''));
  call.endedAt = Date.now(); call.status = ok ? 'done' : 'failed'; call.result = String(msg.summary || '').slice(0, 4000);
  const still = stage.subagentCalls.filter((x) => x.status === 'running').length;
  emit(run, { kind: 'flow_note', level: ok ? 'ok' : 'err', stage: stage.id, text: `👥 Sub-agent ${ok ? 'finished' : 'failed'}: ${call.description || call.type} (${Math.round((call.endedAt - call.startedAt) / 1000)} s)${still ? ` · ${still} still working` : ''}` });
}

/** Does this Task call start that configured sub-agent? The agent may reword the name ("Positive cases writer" →
 *  "Positive test cases writer"), so match on most of its words in the call's description and the start of its prompt. */
function subagentMatches(w, c) {
  const words = (s) => String(s).toLowerCase().split(/[^a-z0-9]+/).filter((x) => x.length > 2);
  const want = words(w.name);
  const have = new Set(words(`${c.description} ${String(c.prompt || '').slice(0, 400)}`));
  return want.length > 0 && want.filter((x) => have.has(x)).length / want.length >= 0.6;
}

/** After the agent: sub-agents it should have started (Agents page flow) but did not, or that never returned. */
function checkSubagents(run, stage, def) {
  const want = def.run?.subagents || [];
  const calls = stage.subagentCalls || [];
  const open = calls.filter((c) => c.status === 'running');
  if (open.length) emit(run, { kind: 'flow_note', level: 'gate', stage: stage.id, text: `⚠ ${stage.name} finished while ${open.length} sub-agent(s) had not returned: ${open.map((c) => c.description || c.type).join(', ')}` });
  if (!want.length) return;
  const missing = want.filter((w) => !calls.some((c) => subagentMatches(w, c)));
  stage.subagentCheck = { expected: want.map((w) => w.name), started: calls.length, missing: missing.map((m) => m.name) };
  emit(run, { kind: 'flow_note', level: missing.length ? 'gate' : 'ok', stage: stage.id,
    text: missing.length ? `👥 ${stage.name} did not start: ${missing.map((m) => m.name).join(', ')} (it should explain why in its report).` : `👥 ${stage.name} ran all ${want.length} sub-agent(s) of its flow.` });
}

/**
 * Human effort vs AI for one finished step: the agent's "estimated_manual_hours" (framework rubric) against the time it
 * really ran. Kept on the stage (Report) and in telemetry (Usage → Human vs AI).
 */
function recordEffort(run, stage) {
  const j = pullRequests.handoffJson(stage.result);
  const e = j?.estimated_manual_hours ?? j?.estimatedManualHours;
  const hours = typeof e === 'number' ? e : Number(e?.hours);
  if (!Number.isFinite(hours) || hours < 0 || hours > 1000) return;
  const aiMs = Math.max(0, (stage.endedAt || Date.now()) - (stage.startedAt || Date.now()));
  stage.humanEstimate = { hours: Math.round(hours * 100) / 100, basis: String(e?.basis || '').slice(0, 300), aiMs };
  const project = settings.getProject(run.projectId);
  telemetry.record({ kind: 'estimate', user: telemetry.userOf(run), projectId: run.projectId, project: project?.name || '', chatId: run.id, chat: run.title, ticket: run.source?.key || '',
    source: run.source?.via || run.source?.type || 'ui', workflowId: run.flow?.workflow?.id || '', workflow: run.flow?.workflow?.name || '', stage: stage.id, agent: stage.agent, agentName: stage.name,
    model: stage.model || 'default', usage: {}, costUsd: 0, ms: 0, turns: 0, humanHours: stage.humanEstimate.hours, basis: stage.humanEstimate.basis, aiMs });
  emit(run, { kind: 'flow_note', level: 'info', stage: stage.id, text: `⏱ ${stage.name}: about ${stage.humanEstimate.hours} h of human work done in ${Math.max(1, Math.round(aiMs / 60000))} min${stage.humanEstimate.basis ? ` (${stage.humanEstimate.basis})` : ''}.` });
}

/** One telemetry record for a finished Claude turn (usage from its result, files from its captured changes). */
function recordTurn(run, ctx, res) {
  if (!ctx.tele) return; // no result (stopped before Claude answered)
  const st = ctx.stage;
  const u = ctx.tele.usage || {};
  const project = settings.getProject(run.projectId);
  telemetry.record({
    kind: st?.agent?.startsWith('dec_') ? 'decision' : run.mode === 'setup' ? 'setup' : 'turn',
    user: telemetry.userOf(run), projectId: run.projectId, project: project?.name || '', chatId: run.id, chat: run.title, ticket: run.source?.key || '',
    source: run.source?.via || run.source?.type || 'ui', workflowId: run.flow?.workflow?.id || '', workflow: run.flow?.workflow?.name || '',
    stage: st?.id || '', agent: st?.agent || 'claude', agentName: st?.name || 'Claude', model: st?.model || run.model || 'default', effort: st?.effort || '', permission: st?.permission || run.permissionMode,
    mode: run.mode, action: run.action, usage: { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens },
    costUsd: ctx.tele.costUsd, ms: ctx.tele.ms || (ctx.entry.endedAt - ctx.entry.startedAt), apiMs: ctx.tele.apiMs, turns: ctx.tele.turns, tools: ctx.toolCounts || {},
    files: res.files.length, add: res.totals?.add || 0, del: res.totals?.del || 0, ok: ctx.tele.ok, error: ctx.tele.error,
    verdict: st?.verdict || '', loop: run.flow?.loops || 0, attempt: st?.attempt || 1,
  });
}

// ---------- needs input ----------
function normalizeQuestions(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 8).map((q, i) => {
    if (typeof q === 'string') q = { question: q };
    if (!q || typeof q !== 'object') return null;
    const question = clipStr(q.question || q.text || '', 2000).trim();
    if (!question) return null;
    const options = (Array.isArray(q.options) ? q.options : []).slice(0, 10).map((o) => (typeof o === 'string' ? { label: clipStr(o, 200), description: '' }
      : o && typeof o === 'object' ? { label: clipStr(o.label || o.value || '', 200), description: clipStr(o.description || '', 600) } : null)).filter((o) => o && o.label);
    return { id: String(q.id || `q${i + 1}`).replace(/[^\w.-]/g, '').slice(0, 40) || `q${i + 1}`, header: clipStr(q.header || '', 60), question, options, multiSelect: Boolean(q.multiSelect) };
  }).filter(Boolean);
}

function denialSummary(tool, input) {
  const what = input.command || input.file_path || input.notebook_path || input.path || input.url || input.pattern || input.description || '';
  return clipStr(`${tool}${what ? `: ${String(what).replace(/\s+/g, ' ')}` : ''}`, 160);
}
function clipInput(input) {
  const out = {};
  for (const [k, v] of Object.entries(input || {}).slice(0, 20)) out[k] = typeof v === 'string' ? clipStr(v, 2000) : JSON.stringify(v ?? null).length > 2000 ? '[large value]' : v;
  return out;
}
function normalizeDenials(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((d) => d && typeof d === 'object' && (d.tool_name || d.tool) !== 'AskUserQuestion').slice(0, 20).map((d) => {
    const tool = String(d.tool_name || d.tool || 'tool').slice(0, 60);
    const input = d.tool_input || d.input || {};
    return { tool, toolUseId: d.tool_use_id || d.toolUseId || null, summary: denialSummary(tool, input), input: clipInput(input) };
  });
}

/** Last paragraph of the final text ends with "?" (outside code blocks). */
function lastParagraphQuestion(text) {
  const t = String(text || '').replace(/```[\s\S]*?```/g, '').trim();
  if (!t) return null;
  const last = t.split(/\n\s*\n/).pop().trim();
  return /\?[\s*_)"'”]*$/.test(last) ? last : null;
}

/** Does the finished turn need the user? {kind, source, questions, denials, text} or null. */
function detectNeedsInput(ctx, resultText, { heuristic }) {
  const text = String(resultText || '');
  let source = null, questions = [], rest = text;
  const m = [...text.matchAll(/```needs-input[ \t]*\r?\n([\s\S]*?)```/g)].pop();
  if (m) {
    source = 'block';
    rest = text.replace(m[0], '').trim();
    let parsed = null;
    try { parsed = JSON.parse(m[1]); } catch { /* not JSON: show the raw text as the question */ }
    questions = normalizeQuestions(Array.isArray(parsed) ? parsed : parsed?.questions);
    if (!questions.length) questions = [{ id: 'q1', header: '', question: clipStr(m[1].trim() || 'Claude needs your input to continue.', 2000), options: [], multiSelect: false }];
  } else if (ctx.askTool) {
    source = 'ask_tool';
    questions = normalizeQuestions(ctx.askTool.questions);
  } else if (heuristic) {
    const q = lastParagraphQuestion(text);
    if (q) { source = 'heuristic'; questions = [{ id: 'q1', header: '', question: clipStr(q, 2000), options: [], multiSelect: false }]; }
  }
  const denials = normalizeDenials(ctx.denials);
  if (!source && !denials.length) return null;
  return { kind: source ? 'question' : 'permission', turn: ctx.turn, source, questions, denials, text: clipStr(rest, 6000) };
}

/** The user answered (a new turn of that session starts): clear the pending question and tell the UI. */
function resolveInput(run, stage, turn) {
  const pending = stage ? stage.needsInput : run.pendingInput;
  if (!pending) return;
  if (stage) delete stage.needsInput; else run.pendingInput = null;
  emit(run, { kind: 'input_resolved', ...(stage ? { stage: stage.id } : {}), turn: pending.turn, by: turn });
}

/** Keep the stored event log small: huge tool results (file dumps, images) are cut. The live UI gets the same event. */
function trimToolResults(msg) {
  const cut = (s) => (s.length > TOOL_RESULT_LIMIT ? `${s.slice(0, TOOL_RESULT_LIMIT)}\n… (${s.length - TOOL_RESULT_LIMIT} more characters not stored)` : s);
  const content = msg.message?.content;
  if (Array.isArray(content)) {
    for (const b of content) {
      if (b?.type !== 'tool_result') continue;
      if (typeof b.content === 'string') b.content = cut(b.content);
      else if (Array.isArray(b.content)) {
        b.content = b.content.map((c) => {
          if (c?.type === 'text' && typeof c.text === 'string') return { ...c, text: cut(c.text) };
          return JSON.stringify(c ?? null).length > TOOL_RESULT_LIMIT ? { type: 'text', text: `[${c?.type || 'content'} not stored: too large]` } : c;
        });
      }
    }
  }
  for (const k of ['tool_use_result', 'toolUseResult']) {
    if (msg[k] === undefined) continue;
    const size = JSON.stringify(msg[k] ?? null).length;
    if (size > TOOL_RESULT_LIMIT) msg[k] = { truncated: true, size };
  }
  return msg;
}

// ---------- Turbo mode ----------
// Turbo = full access (Claude Code's bypassPermissions) + autopilot: approval pauses are skipped (except deployments
// that ask before deploying), questions are answered with Claude's own best choice, and a failed agent is retried once.
const isTurbo = (run) => run?.permissionMode === 'turbo';
const cliPermission = (mode) => (mode === 'turbo' || mode === 'turbo-readonly' ? 'bypassPermissions' : mode);

// Read-only agents in Turbo: no prompts, but nothing that changes files, history, orgs or packages.
const READ_ONLY_DENY = [
  'Edit', 'Write', 'NotebookEdit',
  ...['rm', 'rmdir', 'del', 'mv', 'cp', 'move', 'copy', 'touch', 'mkdir', 'chmod', 'sed -i', 'perl -i', 'tee', 'truncate', 'dd',
    'git add', 'git commit', 'git push', 'git pull', 'git fetch', 'git reset', 'git checkout', 'git switch', 'git restore', 'git merge', 'git rebase',
    'git stash', 'git clean', 'git cherry-pick', 'git revert', 'git tag', 'git branch -d', 'git branch -D', 'git branch --delete', 'git remote', 'git config', 'git apply', 'git am',
    'npm install', 'npm i', 'npm ci', 'npm uninstall', 'npm update', 'npm publish', 'yarn add', 'yarn remove', 'pnpm add', 'pnpm remove', 'pip install',
    'gh', 'curl -X', 'curl --request', 'Remove-Item', 'Set-Content', 'Out-File', 'New-Item', 'Move-Item', 'Copy-Item'].map((c) => `Bash(${c}:*)`),
];

// Verification commands every agent may run without a prompt (tests, linters, type checks) and read-only helpers that
// such commands are piped into. Running tests may write coverage / snapshot files; it does not change source code.
const CHECK_ALLOW = [
  'npm test', 'npm run test', 'npm run lint', 'npm run test:unit', 'npm run typecheck', 'npm run check', 'yarn test', 'yarn lint', 'pnpm test', 'pnpm lint',
  'npx jest', 'npx vitest run', 'npx eslint', 'npx prettier --check', 'npx tsc --noEmit', 'npx stylelint',
  'mvn test', 'mvn -q test', 'gradle test', './gradlew test', 'dotnet test', 'dotnet build', 'pytest', 'python -m pytest', 'go test', 'go vet', 'cargo test',
  'ls', 'cat', 'head', 'tail', 'grep', 'wc', 'sort', 'uniq', 'diff', 'pwd', 'which', 'echo',
].map((c) => `Bash(${c}:*)`);
const TURBO_MAX_ANSWERS = 3; // per chat / per agent, until the user replies themselves
const TURBO_ANSWER = '⚡ Turbo mode (autopilot): the user is not answering questions right now. For each open question, choose the recommended or most sensible option yourself, state your assumption in one line, and continue until the task is completely done. Do not ask again.';
/** Answer a question on the user's behalf (Turbo). Returns true when an answer was sent. */
function turboAnswer(run, stage) {
  const holder = stage || run;
  if (!isTurbo(run) || (holder.turboAnswers || 0) >= TURBO_MAX_ANSWERS) return false;
  holder.turboAnswers = (holder.turboAnswers || 0) + 1;
  emit(run, { kind: 'flow_note', level: 'info', ...(stage ? { stage: stage.id } : {}), text: `⚡ Turbo: ${stage ? stage.name : 'Claude'} asked a question; told it to pick the best option and continue (${holder.turboAnswers}/${TURBO_MAX_ANSWERS}).` });
  setImmediate(() => {
    try { reply(run, TURBO_ANSWER, null, stage?.id || null, true); }
    catch (e) { emit(run, { kind: 'flow_note', level: 'err', text: `⚡ Turbo could not answer: ${e.message}` }); refreshStatus(run); }
  });
  return true;
}

const NOT_FOUND_HINT = `Claude Code CLI could not be started (CLAUDE_BIN="${CLAUDE_BIN}"). Install it (npm install -g @anthropic-ai/claude-code) and check that "claude" runs in a terminal, or set the CLAUDE_BIN environment variable to its full path.`;

/**
 * Run one Claude turn. opts: { prompt, display, sessionId, permissionMode, stage, cwd }.
 * Several turns of the same run may be in flight at once (one per stage).
 * The 409 check and the "running" state are synchronous; Claude itself only starts after the before-snapshot
 * of its folder was taken (so it cannot change files before that). "Stop" while waiting cancels the start.
 * onFinish({ ok, resultText, needsInput }) is called unless the turn was stopped.
 */
function spawnTurn(run, opts, onFinish) {
  const key = opts.stage?.id || 'main';
  const map = procsOf(run);
  if (map.has(key)) throw httpError(409, 'That agent is still working');
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', cliPermission(opts.permissionMode),
    '--exclude-dynamic-system-prompt-sections']; // same cacheable system prompt for agents in different worktrees
  const tk = settings.get().tokens || {};
  const econ = tokens.economyFor(opts.stage?.agent, tk);
  const model = opts.model || econ.model || run.model;
  if (opts.stage) { opts.stage.model = model || 'default'; opts.stage.effort = econ.effort || ''; opts.stage.permission = opts.permissionMode; } // shown in the agent details
  if (model) args.push('--model', model); // validated against MODEL_RE before reaching here
  const effort = opts.effort || econ.effort;
  if (opts.stage && opts.effort) opts.stage.effort = opts.effort;
  if (effort) args.push('--effort', effort); // validated (agent-config EFFORTS / economy settings)
  if (Number.isInteger(opts.maxTurns) && opts.maxTurns > 0) args.push('--max-turns', String(opts.maxTurns));
  if (opts.appendText) {
    // Extra system text for this turn (e.g. the context run's repo map), in a server-controlled file next to the run log,
    // together with the token-optimizer rules (the CLI takes one --append-system-prompt-file).
    let rules = '';
    if (tk.optimizer !== false) { try { rules = fs.readFileSync(tokens.RULES_FILE, 'utf8'); } catch { /* no rules file */ } }
    const file = path.join(RUNS_DIR, `${run.id}-${opts.stage?.id || 'main'}.system.md`);
    fs.writeFileSync(file, [rules.trim(), opts.appendText].filter(Boolean).join('\n\n'));
    const arg = tokens.cliFileArg(file);
    if (arg) args.push('--append-system-prompt-file', arg);
  } else if (tk.optimizer !== false) args.push(...tokens.rulesArgs()); // always-on token-optimizer rules (server-controlled file)
  // Testing agents with a screenshots folder may also run the marking tool (rules are fixed server strings, quoted for cmd.exe on Windows).
  const markRule = opts.stage?.shotsDir ? screenshots.annotateRule() : null;
  // Read-only commands every agent may run without a prompt (read-only planners run in "ask first" mode, where a
  // background run refuses all shell commands): git inspection.
  const READ_ONLY_GIT = ['git status', 'git log', 'git diff', 'git show', 'git ls-files', 'git rev-parse'].map((c) => `Bash(${c}:*)`);
  const allow = [markRule, ...READ_ONLY_GIT, ...CHECK_ALLOW, ...(opts.allowed || [])].filter(Boolean);
  if (opts.permissionMode === 'turbo-readonly') opts.disallowed = [...(opts.disallowed || []), ...READ_ONLY_DENY];
  if (allow.length) args.push('--allowedTools', ...allow.map((r) => (process.platform === 'win32' ? `"${r}"` : r)));
  if (opts.disallowed?.length) args.push('--disallowedTools', ...opts.disallowed.map((r) => (process.platform === 'win32' ? `"${r}"` : r)));
  if (opts.sessionId) args.push('--resume', opts.sessionId);

  const stage = opts.stage;
  const cwd = opts.cwd || run.repoPath;
  run.turnSeq = (run.turnSeq || 0) + 1;
  const turn = `t${run.turnSeq}`;
  const tag = stage ? { stage: stage.id, turn } : { turn };
  const ctx = {
    turn, stage, cwd, before: null, touched: new Set(), beforeContents: new Map(), edits: [], usedShell: false,
    askTool: null, denials: [], shared: false, finished: false, stopped: false, spawned: false, capture: null, entry: null,
  };
  const slot = { placeholder: true, ctx }; // holds the agent's place while the before-snapshot is taken
  map.set(key, slot);
  if (opts.display) emit(run, { kind: 'user_input', text: opts.display, permissionMode: opts.permissionMode, ...tag });
  resolveInput(run, stage, turn);
  if (!run.turnStartedAt) run.turnStartedAt = Date.now();
  ctx.entry = { turn, stage: stage?.id || null, agent: stage?.agent || null, name: stage?.name || 'Claude', icon: stage?.icon || '', label: stage?.label || '',
    startedAt: Date.now(), endedAt: null, mode: null, files: [], totals: ZERO() };
  (run.turnLog ||= []).push(ctx.entry);
  claimCwd(ctx);
  if (stage) { stage.status = 'running'; stage.activity = 'starting…'; }
  setStatus(run, 'running');
  emit(run, { kind: 'turn_start', ...tag, ...(stage ? { agent: stage.agent } : {}), cwd });

  (async () => {
    ctx.before = await withTimeout(snapshots.snap(cwd), SNAPSHOT_TIMEOUT);
    if (map.get(key) !== slot) { releaseCwd(ctx); return; } // stopped while waiting: never start Claude
    if (ctx.before && !run.baseTree && cwdKey(cwd) === cwdKey(run.repoPath)) { run.baseTree = ctx.before.tree; saveMeta(run); }
    if (kdStack.isTester(stage)) {
      // The tester tests the running app: start KDBE + KDFE (aligned: the FE calls this BE, the BE uses the sandbox DB).
      if (stage) stage.activity = 'starting KDBE + KDFE…';
      const st = await kdStack.ensure(run, stage, cwd, { ...process.env, ...localDb.forRepo(run.repoPath).env });
      if (map.get(key) !== slot) { kdStack.release(run); releaseCwd(ctx); return; } // stopped while the stack started
      if (st?.note) emit(run, { kind: 'flow_note', level: 'info', ...tag, text: st.note });
      if (st?.error) emit(run, { kind: 'flow_note', level: 'gate', ...tag, text: `⚠ KDBE + KDFE could not start: ${st.error}` });
      ctx.stackEnv = st?.env || {};
      if (stage) stage.activity = 'starting…';
    }
    launch();
  })().catch((e) => {
    emit(run, { kind: 'stderr', text: `Could not start the turn: ${e.message}`, ...tag });
    if (map.get(key) === slot) { map.delete(key); releaseCwd(ctx); if (stage) stage.activity = ''; Promise.resolve(onFinish({ ok: false, resultText: '', needsInput: null })).catch(() => refreshStatus(run)); }
  });

  function launch() {
    let proc;
    // The prompt goes on stdin so story text never touches a shell. shell:true only resolves claude.cmd on Windows;
    // every arg is a fixed token, a whitelisted mode, a validated model name, Claude's own session UUID, or a quoted server file path.
    try {
      // ONE sandbox database for checking (KD.DbReader) and testing (KDBE): project.config.json "database", else the
      // workspace's config/local-db.json (the repo root, not a worktree: that file is git-ignored, so worktrees lack it).
      const db = localDb.forRepo(run.repoPath);
      if (db.error) emit(run, { kind: 'stderr', text: `Sandbox database not set for agents: ${db.error}. KDBE would fall back to appsettings.json, so DB work must stop.`, ...tag });
      else if (!run.dbNoted && db.summary) {
        run.dbNoted = true;
        emit(run, { kind: 'flow_note', level: 'info', text: `🗄 Agents use the sandbox database ${db.summary} (${db.source}): the same connection for checking (KD.DbReader) and testing (KDBE).${db.liveName ? ' Its name contains "Live": the project marked it as a local, non-production copy.' : ''}` });
        if (db.warning) emit(run, { kind: 'flow_note', level: 'gate', text: `⚠ ${db.warning}` });
      } else if (!run.dbNoted && db.missing && localDb.needsDb(run.repoPath)) {
        run.dbNoted = true;
        emit(run, { kind: 'flow_note', level: 'gate', text: '⚠ No sandbox database is set: add "database" to server-new/project.config.json (see project.config.example.json). Until then agents cannot check data or start KDBE + KDFE, and the playwright-tester stops with BLOCKED.' });
      }
      // Test login (Edit project → Test login): KD_TEST_USER / KD_TEST_PASSWORD; the running stack: KD_APP_URL / KD_API_URL.
      proc = spawn(CLAUDE_BIN, args, { cwd, shell: process.platform === 'win32', env: { ...process.env, ...db.env, ...localDb.testLoginEnv(), ...(ctx.stackEnv || {}) }, windowsHide: true });
    } catch (e) {
      emit(run, { kind: 'stderr', text: `${NOT_FOUND_HINT} (${e.message})`, ...tag });
      map.delete(key); releaseCwd(ctx);
      if (stage) stage.activity = '';
      Promise.resolve(onFinish({ ok: false, resultText: '', needsInput: null })).catch(() => refreshStatus(run));
      return;
    }
    proc.ctx = ctx;
    ctx.spawned = true;
    map.set(key, proc);
    recordCommand(run, ctx, args, cwd, opts);
    proc.stdin.on('error', () => {});
    proc.stdin.end(opts.prompt);

    let resultText = '', isError = false, buf = '', dropping = false, sawStdout = false, errText = '';
    const decoder = new StringDecoder('utf8');
    const handleLine = (line) => {
      if (!line) return;
      let msg;
      try { msg = JSON.parse(line); } catch { emit(run, { kind: 'stdout', text: line.slice(0, 20000), ...tag }); return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.session_id) {
        if (stage && !stage.sessionId) { stage.sessionId = msg.session_id; saveMeta(run); }
        if (!stage && !run.sessionId) { run.sessionId = msg.session_id; saveMeta(run); }
      }
      if (msg.type === 'assistant') {
        const blocks = Array.isArray(msg.message?.content) ? msg.message.content : [];
        trackTools(ctx, blocks);
        if (stage && !msg.parent_tool_use_id) trackSubagents(run, stage, blocks);
        for (const b of blocks) if (b?.type === 'tool_use' && b.name) { ctx.toolCounts ||= {}; ctx.toolCounts[String(b.name).slice(0, 60)] = (ctx.toolCounts[String(b.name).slice(0, 60)] || 0) + 1; }
        // Which skill files were opened, and by whom: the agent itself ('self') or the sub-agent whose Task call this
        // message belongs to (Claude Code tags sub-agent messages with parent_tool_use_id = that Task call's id).
        // Checked against the agent's and each sub-agent's skill files when the agent finishes (checkSkills).
        if (stage) {
          const reader = msg.parent_tool_use_id ? String(msg.parent_tool_use_id).slice(0, 100) : 'self';
          if (reader !== 'self' && !(stage.subagentSeen ||= []).includes(reader) && stage.subagentSeen.length < 100) stage.subagentSeen.push(reader);
          for (const b of blocks) {
            if (b?.type !== 'tool_use' || b.name !== 'Read') continue;
            const folder = agentSkills.skillFolderOf(b.input?.file_path);
            if (!folder) continue;
            const by = ((stage.skillReadsBy ||= {})[reader] ||= []);
            if (!by.includes(folder) && by.length < 50 && Object.keys(stage.skillReadsBy).length < 100) by.push(folder);
          }
        }
        if (stage) {
          const tool = blocks.filter((b) => b.type === 'tool_use').at(-1);
          stage.activity = tool ? activityOf(tool) : blocks.some((b) => b.type === 'text') ? 'writing…' : stage.activity;
          broadcastList(run, true);
        }
      }
      if (msg.type === 'rate_limit_event') claudeLimits.note(msg.rate_limit_info); // plan limits for the Usage page
      if (msg.type === 'user' && stage && !msg.parent_tool_use_id) finishSubagents(run, stage, msg);
      if (msg.type === 'system' && stage) subagentNotice(run, stage, msg);
      if (msg.type === 'user') trimToolResults(msg);
      if (msg.type === 'result') {
        resultText = msg.result || '';
        isError = Boolean(msg.is_error);
        ctx.denials = Array.isArray(msg.permission_denials) ? msg.permission_denials : [];
        run.costUsd = (run.costUsd || 0) + (msg.total_cost_usd || 0);
        run.turns = (run.turns || 0) + 1;
        addUsage(run.usage, msg.usage);
        if (stage) { addUsage(stage.usage, msg.usage); stage.costUsd += msg.total_cost_usd || 0; }
        ctx.tele = { usage: msg.usage, costUsd: msg.total_cost_usd || 0, ms: msg.duration_ms || 0, apiMs: msg.duration_api_ms || 0, turns: msg.num_turns || 1, ok: !msg.is_error, error: msg.is_error ? msg.subtype || 'error' : '' };
        saveMeta(run);
        broadcastList(run);
      }
      emit(run, { kind: 'claude', msg, ...tag });
    };
    proc.stdout.on('data', (chunk) => {
      sawStdout = true;
      buf += decoder.write(chunk);
      if (dropping) {
        const nl = buf.indexOf('\n');
        if (nl < 0) { buf = ''; return; }
        buf = buf.slice(nl + 1); dropping = false;
      }
      const dropped = () => emit(run, { kind: 'stderr', text: `Dropped one oversized output line from claude (over ${MAX_LINE / 1048576} MB).`, ...tag });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.length > MAX_LINE) dropped(); else handleLine(line.trim());
      }
      if (buf.length > MAX_LINE) { buf = ''; dropping = true; dropped(); } // a line still growing: skip it up to its newline
    });
    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (errText.length < 4000) errText += text;
      emit(run, { kind: 'stderr', text, ...tag });
    });

    const finish = async (ok) => {
      if (ctx.finished) return;
      ctx.finished = true;
      if (map.get(key) !== proc) return; // stopped: stop() records the changes
      proc.exited = true;
      if (stage) { stage.activity = 'collecting changes…'; broadcastList(run, true); }
      await captureTurn(run, ctx);
      if (map.get(key) !== proc) return; // stopped while the changes were collected
      const needsInput = detectNeedsInput(ctx, resultText, { heuristic: !stage && ok });
      if (needsInput?.source) emit(run, { kind: 'needs_input', ...tag, source: needsInput.source, questions: needsInput.questions, text: needsInput.text });
      if (needsInput?.denials.length) emit(run, { kind: 'permission_request', ...tag, denials: needsInput.denials });
      map.delete(key);
      if (stage) stage.activity = '';
      if (!stage) run.pendingInput = needsInput;
      if (!stage && ok && resultText) {
        run.lastResult = resultText.slice(0, 20000); // for the chat report
        run.confidence = confidence.ofChat(resultText) || run.confidence || null;
      }
      // This stage still says "running" until onFinish runs, so leave it out when deciding whether anything is still busy.
      const othersBusy = procsOf(run).size > 0 || Boolean(run.flow?.busy) ||
        Boolean(run.flow?.stages.some((s) => s.status === 'running' && s !== stage));
      if (!othersBusy && run.turnStartedAt) { run.activeMs = (run.activeMs || 0) + (Date.now() - run.turnStartedAt); run.turnStartedAt = null; }
      Promise.resolve(onFinish({ ok, resultText, needsInput })).catch((e) => {
        emit(run, { kind: 'flow_note', level: 'err', text: `Internal error: ${e.message}` });
        refreshStatus(run);
      });
    };
    proc.on('error', (err) => {
      const missing = err.code === 'ENOENT';
      emit(run, { kind: 'stderr', text: missing ? NOT_FOUND_HINT : `Failed to start claude: ${err.message}`, ...tag });
      if (missing) emit(run, { kind: 'flow_note', level: 'err', ...tag, text: NOT_FOUND_HINT });
      finish(false);
    });
    proc.on('close', (code) => {
      if (map.get(key) !== proc) return;
      const rest = (buf + decoder.end()).trim();
      buf = '';
      if (rest && !dropping) handleLine(rest); // last line without a trailing newline
      if (code !== 0) {
        emit(run, { kind: 'exit', code, ...tag });
        // With shell:true a missing command is not a spawn error: cmd/sh print "not recognized" / "not found".
        if (!sawStdout && (code === 9009 || code === 127 || /is not recognized|command not found|cannot find the path/i.test(errText))) {
          emit(run, { kind: 'flow_note', level: 'err', ...tag, text: NOT_FOUND_HINT });
        }
      }
      finish(code === 0 && !isError);
    });
  }
}

// ---------- single-session chats ----------
/** The project's knowledge notes, read fresh for every new prompt (so edits apply to the next agent/chat). */
const projectNotes = (run) => {
  const p = settings.getProject(run.projectId);
  if (!p) return '';
  const base = p.git?.baseBranch;
  const gitBlock = base ? [
    '## Git of this project',
    `Base branch: ${base}. Every work item gets its own feature branch created from origin/${base} (git fetch origin, then git switch -c <branch> origin/${base}, or reuse the branch this chat already runs on when it was created from ${base}).`,
    `Never create a feature branch from another feature branch and never target one, even when earlier work items are not merged yet: every pull request goes into ${base}. If that is impossible without mixing in other work items, stop and report it as a blocker instead of stacking branches.`,
  ].join(String.fromCharCode(10)) : '';
  const NL = String.fromCharCode(10);
  const wsBlock = run.workspace ? ['## Your workspace', `You work in this ticket's own folder ${run.workspace.dir} on branch ${run.workspace.branch} (created from origin/${run.workspace.base}). Other tickets work in other folders. Stay on this branch.${run.workspace.sparse ? ' It is a partial checkout: if you need a folder that is missing, run git sparse-checkout add <folder>.' : ''}`].join(NL) : '';
  return [p.notes || '', gitBlock, wsBlock].filter(Boolean).join(String.fromCharCode(10, 10));
};

/** Summary of the project's real context files (ai-instructions/project-context/*.md), '' when there are none. */
const contextSummary = (run) => { try { return projectContext.summary(run.repoPath); } catch { return ''; } };

function buildChatPrompt(run, text) {
  // Workflow mode runs a framework skill that loads the context files per phase itself: no summary there.
  const ctx = run.mode === 'workflow' ? '' : contextSummary(run);
  const prompt = actions.chatPrompt({ action: run.action, mode: run.mode, story: text, notes: projectNotes(run) });
  return ctx ? `${ctx}\n\n${prompt}` : prompt;
}

/** Start a pending chat (any mode). With optimizePrompt, the story is optimized first (in the background; Stop cancels it). */
async function start(run) {
  if (optimizers.has(run.id)) throw httpError(409, 'The prompt is being optimized; the chat starts right after');
  if (run.optimizePending && run.mode !== 'setup' && !run.sessionId && !run.flow?.stages.length) {
    optimizeAtStart(run).then((go) => (go ? startNow(run) : null)).catch((e) => {
      if (runs.has(run.id) && run.status !== 'stopped') markFailed(run, `Could not start: ${e.message}`);
    });
    return;
  }
  return startNow(run);
}

async function startNow(run) {
  await prepareWorkspace(run);
  if (run.mode !== 'setup' && run.permissionMode !== 'plan' && !run.git?.branch && !run.workspace) await prepareGitBranch(run);
  if (run.mode === 'setup') {
    if (run.flow.stages.length) throw httpError(409, 'This setup has already started');
    const scan = setupScanSpec(run);
    if (scan.items.length) return runPhase(run, scan);
    setStatus(run, 'running');
    const write = await setupWriteSpec(run); // no installer and no scouts: the writers discover from the code
    if (write) return runPhase(run, write);
    run.flow.done = true; // the context is already current: nothing to run
    emit(run, { kind: 'flow_note', level: 'ok', text: '✔ Project setup complete: nothing to do.' });
    saveSetupOnProject(run, { completed: true });
    return refreshStatus(run);
  }
  if (run.mode === 'flow') {
    if (run.flow.stages.length) throw httpError(409, 'This flow has already started');
    run.flow.git = await wt.isGitRepo(run.repoPath);
    if (run.flow.parallel > 1 && !run.flow.git) {
      emit(run, { kind: 'flow_note', level: 'gate', text: '⚠ This folder is not a git repository with a commit, so developers cannot get isolated worktrees: one developer will do all the work. Run "git init" and commit to enable parallel developers.' });
    }
    if (run.flow.workflow) return startWorkflow(run);
    const first = run.flow.agents.includes('planner') ? planSpec(run) : developSpec(run, null);
    return runPhase(run, first);
  }
  if (run.sessionId) throw httpError(409, 'This run has already started; send a reply instead');
  countStoryUse(run);
  spawnTurn(run, { prompt: buildChatPrompt(run, run.story), display: run.story, permissionMode: run.permissionMode }, chatTurnDone(run));
}
/** End of a single-chat turn: wait for the user (Turbo answers a question by itself). */
const chatTurnDone = (run) => ({ ok }) => {
  setStatus(run, ok ? 'waiting' : 'failed');
  if (ok && run.pendingInput?.source) turboAnswer(run, null);
};

/** User reply: resumes the chat's session, or in a flow, the chosen agent's session. */
function reply(run, text, permissionMode, stageId, auto = false) {
  if (!run.flow) {
    if (!run.sessionId) throw httpError(409, 'No Claude session to resume yet: start the run first');
    if (permissionMode) run.permissionMode = permissionMode;
    if (!auto) run.turboAnswers = 0; // the user answered: Turbo may answer again later
    return spawnTurn(run, { prompt: text, display: text, sessionId: run.sessionId, permissionMode: run.permissionMode }, chatTurnDone(run));
  }
  // A worktree agent can take replies while it waits for input (its worktree is kept until it is finally done).
  const candidates = run.flow.stages.filter((s) => s.sessionId && (!s.worktree || s.status === 'input') && !s.supersededBy);
  const stage = stageId ? candidates.find((s) => s.id === stageId) : (candidates.find((s) => s.status === 'input') || candidates.at(-1));
  if (!stage) throw httpError(409, stageId ? 'That agent cannot take replies (it worked in a temporary worktree)' : 'No agent session to reply to yet');
  const wasInput = stage.status === 'input';
  if (!auto) stage.turboAnswers = 0;
  if (wasInput && stage.worktree && !fs.existsSync(stage.cwd)) throw httpError(409, 'That agent\'s worktree no longer exists: use "Retry" to run it again');
  const agent = agents.resolve(run, stage.agent) || { readOnly: true };
  // Read-only agents never get edit rights; Turbo or Full access (e.g. "Allow & retry") lets them run commands without prompts.
  const asked = permissionMode || run.permissionMode;
  const perm = agent.readOnly ? (['turbo', 'bypassPermissions'].includes(asked) ? 'turbo-readonly' : 'default') : asked;
  const cwd = stage.cwd && fs.existsSync(stage.cwd) ? stage.cwd : run.repoPath;
  spawnTurn(run, { prompt: text, display: `[to ${stage.name}${stage.label ? ` · ${stage.label}` : ''}] ${text}`, sessionId: stage.sessionId, permissionMode: perm, stage, cwd },
    (r) => {
      // The answer to a question: finish the stage like its first turn (patch capture, worktree removal, phase check → the flow continues).
      if (wasInput) return onStageDone(run, stage, r);
      const { ok, resultText, needsInput } = r;
      if (ok && resultText) { stage.result = mergedResult(stage.result, resultText); stage.verdict = agents.verdictOf(stage.agent, stage.result) || stage.verdict; }
      if (ok && needsInput) {
        stage.status = 'input';
        stage.needsInput = stageInput(needsInput);
        return refreshStatus(run);
      }
      stage.status = ok ? 'done' : stage.status === 'done' ? 'done' : 'failed';
      refreshStatus(run);
    });
}

const stageInput = (ni) => ({ kind: ni.kind, turn: ni.turn, source: ni.source, questions: ni.questions, denials: ni.denials, text: ni.text });

const ANSWER_ID = /^[\w.-]{1,40}$/;
/** Turn the answers from the question card into a clear reply for Claude. */
function formatAnswer(pending, answers, note, permissionMode) {
  const questions = pending?.questions || [];
  const lines = [];
  if (answers && typeof answers === 'object' && !Array.isArray(answers)) {
    for (const [id, raw] of Object.entries(answers).slice(0, 20)) {
      if (!ANSWER_ID.test(id)) throw httpError(400, 'Invalid question id');
      const vals = (Array.isArray(raw) ? raw : [raw]).filter((v) => typeof v === 'string' && v.trim()).slice(0, 20).map((v) => v.trim().slice(0, 4000));
      if (!vals.length) continue;
      const q = questions.find((x) => x.id === id);
      const label = q ? `${q.header ? `${q.header}: ` : ''}${q.question}` : id;
      lines.push(`- ${label}\n  Answer: ${vals.join(', ')}`);
    }
  } else if (answers !== undefined && answers !== null) throw httpError(400, '"answers" must be an object of question id → answer');
  const parts = [];
  if (lines.length) parts.push(`Answers to your questions:\n${lines.join('\n')}`);
  const n = String(note || '').trim().slice(0, 20000);
  if (n) parts.push(lines.length ? `Note: ${n}` : n);
  if (!lines.length && pending?.denials?.length && permissionMode) {
    parts.push(`Permission granted for: ${pending.denials.map((d) => d.summary).join('; ')}. Please retry.`);
  }
  if (parts.length && lines.length) parts.push('Please continue with these answers.');
  return parts.join('\n\n');
}

/** POST /answer: answer the pending question(s) of the chat or of one agent, and resume that session. */
function answer(run, { stageId, answers, note, permissionMode } = {}) {
  let stage = null, pending;
  if (run.flow) {
    stage = stageId ? run.flow.stages.find((s) => s.id === stageId) : inputStages(run)[0];
    if (!stage) throw httpError(409, stageId ? 'Unknown agent' : 'No agent is waiting for your input');
    pending = stage.needsInput;
  } else pending = run.pendingInput;
  const text = formatAnswer(pending, answers, note, permissionMode);
  if (!text) throw httpError(400, 'Give at least one answer or a note');
  return reply(run, text, permissionMode || null, stage?.id || null);
}

// ---------- multi-agent flow: phase specs ----------
const item = (agent, extra = {}) => ({ agent, slot: agent, label: '', worktree: false, ...extra });

function planSpec(run) {
  return { kind: 'plan', label: 'Plan', items: [item('planner', { maxParallel: run.flow.git ? run.flow.parallel : 1 })] };
}

function developSpec(run, tasks) {
  const f = run.flow;
  if (f.parallel > 1 && f.git && tasks && tasks.length > 1) {
    return {
      kind: 'develop', label: `Develop ×${tasks.length} in parallel`, parallel: true,
      items: tasks.map((t) => item('developer', {
        slot: `dev-${t.id}`, label: t.title, task: t, taskCount: tasks.length, worktree: true,
        otherTasks: tasks.filter((o) => o !== t).map((o) => `${o.id}: ${o.title}`),
      })),
    };
  }
  return { kind: 'develop', label: 'Develop', items: [item('developer', { slot: 'dev' })] };
}

function verifySpec(run) {
  const list = run.flow.agents.filter((a) => agents.VERIFIERS.includes(a));
  if (!list.length) return null;
  return { kind: 'verify', label: list.length > 1 ? `Verify ×${list.length} in parallel` : 'Verify', items: list.map((a) => item(a)) };
}

function setupScanSpec(run) {
  const o = run.flow.setup || setupFlow.DEFAULTS;
  const items = [...(o.installer ? [item('installer')] : []), ...o.scouts.map((a) => item(a))];
  const what = [o.installer ? 'Install' : '', o.scouts.length ? 'scan' : ''].filter(Boolean).join(' + ');
  return { kind: 'setup-scan', label: items.length > 1 ? `${what} ×${items.length} in parallel` : what, items };
}

// Changed paths inside the project folder, relative to it (a project can be a sub-folder of a bigger repository).
const gitPaths = async (repo) => {
  const r = await snapshots.git(repo, ['-c', 'status.relativePaths=true', 'status', '--short', '--untracked-files=all', '--', '.'], { timeout: 30000 });
  return new Set(r.ok ? r.out.split('\n').filter(Boolean).map((l) => l.slice(3).replace(/^"|"$/g, '').split(' -> ').pop()) : []);
};

/** Product files (not AI tooling) changed in the project folder between two commits; null when git cannot tell. */
async function productChangesSince(repo, commit) {
  const r = await snapshots.git(repo, ['diff', '--name-only', '--relative', commit, 'HEAD', '--', '.'], { timeout: 30000 });
  if (!r.ok) return null;
  return r.out.split('\n').map((l) => l.trim()).filter((p) => p && !setupFlow.isAiPath(p));
}

/**
 * /ai-context-update in chunks: records the commit the run audits against (the skill's Step 1.5, done ONCE so every
 * writer and the checker use the same one) and what git already shows as changed, then one writer per chunk.
 */
async function setupWriteSpec(run) {
  const o = run.flow.setup || setupFlow.DEFAULTS;
  const head = await snapshots.git(run.repoPath, ['rev-parse', '--short', 'HEAD'], { timeout: 15000 });
  const groups = setupFlow.contextGroups(o.chunks);
  const before = await gitPaths(run.repoPath);
  const solo = setupFlow.isSolo(o);
  run.flow.context = { commit: head.ok ? head.out.trim() : 'none', mode: o.contextMode, groups, before: [...before], solo };
  // Nothing changed since the last audit: no Claude session at all.
  if (o.skipUnchanged && o.contextMode !== 'full' && head.ok) {
    const last = setupFlow.baselineCommit(run.repoPath);
    const commit = run.flow.context.commit;
    // Same commit, or later commits that only touched other folders / AI tooling: the product code is what was audited.
    let sameCommit = Boolean(last) && (last.startsWith(commit) || commit.startsWith(last.slice(0, 7)));
    if (last && !sameCommit) sameCommit = (await productChangesSince(run.repoPath, last))?.length === 0;
    const pending = [...before].filter((p) => !setupFlow.isAiPath(p));
    if (sameCommit && !pending.length && !setupFlow.validateContext(run.repoPath, setupFlow.CONTEXT_FILES).length) {
      emit(run, { kind: 'flow_note', level: 'ok', text: `⏭ Project context is already current: last audited at commit ${last.slice(0, 10)}, no product code changes since, all ${setupFlow.CONTEXT_FILES.length} files pass the checks. /ai-context-update skipped.` });
      run.flow.context.skipped = true;
      return null;
    }
    if (sameCommit && pending.length) emit(run, { kind: 'flow_note', level: 'info', text: `Uncommitted changes (${pending.length} file(s)) are not audited by the skill until they are committed.` });
  }
  if (solo) {
    emit(run, { kind: 'flow_note', level: 'info', text: `📝 Running the framework's own command: ${o.contextMode === 'full' ? '/ai-context-update --full' : '/ai-context-update'} (one session${o.contextModel ? `, model ${o.contextModel}` : ''}, at commit ${run.flow.context.commit}).` });
    return { kind: 'setup-write', label: o.contextMode === 'full' ? '/ai-context-update --full' : '/ai-context-update', items: [item('writer', { slot: 'writer1', label: 'all files', files: setupFlow.CONTEXT_FILES.slice() })] };
  }
  emit(run, { kind: 'flow_note', level: 'info', text: `📝 /ai-context-update (${o.contextMode === 'auto' ? 'mode chosen by the skill' : 'Full Audit'}) in ${groups.length} chunk${groups.length > 1 ? 's' : ''}, audited at commit ${run.flow.context.commit}.` });
  return {
    kind: 'setup-write', label: groups.length > 1 ? `/ai-context-update ×${groups.length} chunks in parallel` : '/ai-context-update',
    items: groups.map((files, i) => item('writer', { slot: `writer${i + 1}`, label: files.map((x) => x.replace('.md', '')).join(' + '), files })),
  };
}

function setupCheckSpec() {
  return { kind: 'setup-check', label: 'Check context + baseline', items: [item('ctx_checker')] };
}

/** Strict server checks of a setup agent's output (empty = passed). */
function setupProblems(run, stage) {
  if (stage.agent === 'writer' && run.flow.context?.solo) {
    // The single run executes the whole skill, so it also writes the baseline (Step 5).
    return [...setupFlow.validateContext(run.repoPath, setupFlow.CONTEXT_FILES), ...setupFlow.validateBaseline(run.repoPath, run.flow.context?.commit)];
  }
  if (stage.agent === 'writer') return setupFlow.validateContext(run.repoPath, stage.spec.files || []);
  if (stage.agent === 'ctx_checker') {
    return [...setupFlow.validateContext(run.repoPath, setupFlow.CONTEXT_FILES), ...setupFlow.validateBaseline(run.repoPath, run.flow.context?.commit)];
  }
  return [];
}

/** The run's confidence, from its agents' own scores, capped by what the server knows went wrong. */
function rateRun(run) {
  const f = run.flow;
  if (!f) return;
  // Rated: the agents that do the task (scouts and server steps such as the Installer or a Deploy do not score themselves).
  const list = f.stages.filter((s) => !s.supersededBy && !agents.resolve(run, s.agent)?.native && !agents.SCOUTS.includes(s.agent));
  const caps = [...(f.confidenceCaps || [])];
  run.confidence = confidence.combine(list.map((s) => ({ name: s.label ? `${s.name} (${s.label})` : s.name, confidence: s.confidence, verdict: s.verdict, status: s.status })), {
    openProblems: f.note || '', failed: list.filter((s) => ['failed', 'stopped', 'interrupted'].includes(s.status)).length, caps,
  });
  if (run.mode === 'setup' && f.setup?.finalCheck) {
    // Setup: the Context Checker judges the whole context; its score is the readiness of the project for tasks.
    const chk = list.find((s) => s.agent === 'ctx_checker' && s.confidence);
    if (chk && run.confidence) run.confidence.score = Math.min(run.confidence.score, chk.confidence.score);
  }
  if (run.confidence) {
    run.confidence.level = confidence.level(run.confidence.score);
    emit(run, { kind: 'flow_note', level: run.confidence.level === 'low' ? 'gate' : 'ok',
      text: `🎯 Confidence ${run.confidence.score}% (${run.confidence.level})${run.confidence.reasons[0] ? `: ${run.confidence.reasons[0]}` : ''}${run.confidence.unverified.length ? ` · not verified: ${run.confidence.unverified.slice(0, 3).join('; ')}` : ''}` });
  }
}

const toRelPath = (p) => p.split(path.sep).join('/');

/** Agent-instruction files a project may have of its own (not installed by the framework). */
const OWN_INSTRUCTION_FILES = ['CLAUDE.md', 'CLAUDE.local.md', '.cursorrules', '.windsurfrules', '.clinerules', '.cursor/rules',
  'CONTRIBUTING.md', 'CONVENTIONS.md', 'docs/CONVENTIONS.md', '.github/pull_request_template.md'];

/**
 * What the project had before this setup, for the Context Writers to prefill the project context with:
 * the old agent instructions (own files + backups of framework files this setup replaced), the earlier tasks
 * of the project, and the lessons its agents learned (agent memory). Masked for secrets and personal data.
 */
function setupPrevious(run) {
  const repo = run.repoPath;
  const install = run.flow.install || {};
  const ownFiles = OWN_INSTRUCTION_FILES.filter((f) => { try { return fs.existsSync(path.join(repo, f)); } catch { return false; } });
  const replaced = (install.replacedFiles || []).filter((f) => !f.startsWith('.telemetry/') && !f.startsWith('.token-usage/'));
  const tasks = [...runs.values()]
    .filter((r) => r.projectId && r.projectId === run.projectId && r.mode !== 'setup' && r.id !== run.id)
    .sort((a, b) => b.createdAt - a.createdAt).slice(0, 30)
    .map((r) => {
      const story = memory.redact(String(r.originalStory || r.story || '').replace(/\s+/g, ' ').trim()).slice(0, 220);
      return `- ${new Date(r.createdAt).toISOString().slice(0, 10)} [${r.action || 'develop'}, ${r.status}] ${memory.redact(r.title || '')}${story && story !== r.title ? `: ${story}` : ''}`;
    });
  const lessons = [];
  if (run.projectId) {
    try {
      for (const [key, list] of Object.entries(memory.view(run.projectId).agents)) {
        for (const n of list.slice(0, 8)) lessons.push(`- (${key}) ${n.text}${n.pinned ? ' [pinned]' : ''}`);
      }
    } catch { /* no memory yet */ }
  }
  return {
    ownFiles, replaced, backupDir: install.backupDir || '',
    existingContext: (() => { try { return fs.readdirSync(path.join(repo, 'ai-instructions', 'project-context')).filter((f) => f.endsWith('.md')); } catch { return []; } })(),
    tasks, lessons: lessons.slice(0, 60),
  };
}

/** Saves what setup learned on the project, so the Projects page can show it without opening the run. */
function saveSetupOnProject(run, patch) {
  if (!run.projectId || !settings.getProject(run.projectId)) return;
  settings.setProjectSetup(run.projectId, { runId: run.id, at: Date.now(), ...patch });
}

function fixSpec(run, feedback) {
  return { kind: 'develop', label: `Fix loop ${run.flow.loops}`, items: [item('developer', { slot: `fix${run.flow.loops}`, label: `fix ${run.flow.loops}`, feedback })] };
}

// ---------- multi-agent flow: engine ----------
function runPhase(run, spec) {
  if (!spec.synced && run.workspace && spec.items.some((i) => /(^|-)(git-pilot|pr-teams-notify)$/.test(i.agent))) { syncBeforePr(run, spec); return; }
  return launchPhase(run, spec);
}

function launchPhase(run, spec) {
  const f = run.flow;
  f.awaiting = null;
  f.phases.push({ kind: spec.kind, label: spec.label, parallel: spec.items.length > 1,
    ...(spec.step !== undefined ? { step: spec.step, part: spec.part || 0, parts: spec.parts || 1 } : {}) });
  const phase = f.phases.length - 1;
  emit(run, { kind: 'phase_start', phase, label: spec.label, agents: spec.items.map((i) => i.agent) });
  if (run.source?.type === 'ticket' && run.mode !== 'setup') {
    if (phase === 0) ticketEvent(run, 'started', `### ▶ Work started\nThe AGENTOVIX agent team picked up this ticket${f.workflow ? ` (workflow *${f.workflow.name}*)` : ''}.${run.workspace ? `\n\n**Branch:** \`${run.workspace.branch}\` (from \`${run.workspace.base}\`)` : ''}`).catch(() => {});
    else if (spec.kind !== 'fix' && spec.items.some((i) => agents.isCheck(run, i.agent))) {
      const names = spec.items.map((i) => agents.resolve(run, i.agent)?.name || i.agent).join(', ');
      ticketEvent(run, 'testing', `### 🧪 Review and testing started${f.loops ? ` (after fix loop ${f.loops})` : ''}\n**Agents:** ${names}`).catch(() => {});
    }
  }
  if (spec.parallel) {
    wt.isDirty(run.repoPath).then((dirty) => {
      if (dirty) emit(run, { kind: 'flow_note', level: 'gate', text: '⚠ The working tree has uncommitted changes. Parallel developers start from the last commit (HEAD) and will not see them; their patches are applied on top afterwards.' });
    });
  }
  setStatus(run, 'running'); // immediately, even while worktrees are still being created
  for (const it of spec.items) launchStage(run, phase, it);
}

async function launchStage(run, phase, spec, attempt = 1) {
  const agent = agents.resolve(run, spec.agent);
  if (!agent) { emit(run, { kind: 'flow_note', level: 'err', text: `Unknown agent "${spec.agent}"` }); return; }
  const stage = {
    id: `s${run.flow.stages.length + 1}`, agent: spec.agent, name: agent.name, icon: agent.icon, phase,
    label: spec.label || '', slot: spec.slot, attempt, status: 'running', verdict: null, sessionId: null,
    result: '', spec, worktree: Boolean(spec.worktree), cwd: run.repoPath, activity: 'starting…',
    usage: emptyUsage(), costUsd: 0, startedAt: Date.now(), endedAt: null, supersededBy: null, files: [],
    ...(spec.nodeId ? { nodeId: spec.nodeId } : {}),
  };
  if (spec.agent === 'deployer') {
    const d = run.flow.workflow?.deploys?.[spec.target] || {};
    stage.name = `Deploy: ${d.name || 'deleted deployment'}`;
    stage.icon = deploy.TYPES[d.type]?.icon || '🚀';
    stage.target = spec.target;
  }
  run.flow.stages.push(stage);
  emit(run, { kind: 'stage_start', stage: stage.id, phase, agent: stage.agent, name: stage.name, icon: stage.icon,
    label: stage.label, attempt, worktree: stage.worktree, reason: spec.feedback ? `Fixing verifier feedback (loop ${run.flow.loops}/${run.flow.maxLoops})` : '' });
  if (agent.native) return runNativeStage(run, stage);
  try {
    if (spec.existingCwd && fs.existsSync(spec.existingCwd)) {
      stage.cwd = spec.existingCwd; // the Integrator works inside the integration worktree
      emit(run, { kind: 'flow_note', level: 'info', stage: stage.id, text: `Working in the integration worktree: ${stage.cwd}` });
    } else if (stage.worktree) {
      stage.activity = 'creating worktree…';
      broadcastList(run);
      stage.cwd = await wt.create(run.repoPath, run.id, `${spec.slot}-a${attempt}`);
      // "Stop" may have been pressed while the worktree was being created: never start an agent after that.
      if (stage.status !== 'running') {
        await wt.remove(run.repoPath, stage.cwd);
        return;
      }
      emit(run, { kind: 'flow_note', level: 'info', stage: stage.id, text: `Isolated worktree: ${stage.cwd}` });
    }
    countStoryUse(run);
    const extra = { knowledge: actions.knowledgeBlock(projectNotes(run)), previous: agent.id === 'writer' ? setupPrevious(run) : null, taskNote: actions.ACTIONS[actions.pick(run.action)].flowNote, memory: memoryFor(run, stage, agent), screenshots: shotsFor(run, stage),
      projectContext: agent.setup ? '' : contextSummary(run),
      agentSkills: agent.run && (agent.run.skills?.length || agent.run.subagents?.length) ? agentSkills.promptBlock(agent.run, agentSkills.catalog(settings, settings.getProject(run.projectId))) : '' };
    const turn = { prompt: agents.buildPrompt(run, stage, extra), permissionMode: agents.permissionFor(agent, run.permissionMode), stage, cwd: stage.cwd };
    if (agent.model) turn.model = agent.model; // the model chosen for this agent when it was created
    if (agent.disallowed?.length) turn.disallowed = agent.disallowed; // e.g. GitPilot: no merge / approve / close / force-push
    // Run options set in the agent dialog (lib/agent-config.js): extra allowed tools, effort, max turns.
    if (agent.allowed?.length) turn.allowed = agent.allowed;
    if (agent.run?.limits?.effort) turn.effort = agent.run.limits.effort;
    if (agent.run?.limits?.maxTurns) turn.maxTurns = agent.run.limits.maxTurns;
    if (agent.decision) { turn.permissionMode = isTurbo(run) ? 'turbo-readonly' : 'plan'; turn.model = agent.model || 'haiku'; } // a fresh, read-only decision session
    agentStatusEvent(run, agent, 'statusOnStart');
    if (run.mode === 'setup' && agent.id === 'writer' && run.flow.context?.solo) {
      // The single context run: prompt = the skill's own command; repo map (collected once, without Claude) and notes as system text.
      const ctx = run.flow.context;
      if (!ctx.repoMap) {
        try { ctx.repoMap = repoMap.build(run.repoPath); } catch (e) { ctx.repoMap = ''; emit(run, { kind: 'flow_note', level: 'info', stage: stage.id, text: `Repo map not available: ${e.message}` }); }
      }
      turn.appendText = agents.soloSystemText(run, stage, { ...extra, repoMap: ctx.repoMap });
      turn.disallowed = repoMap.DENY_READ;
      if (run.flow.setup?.contextModel) turn.model = run.flow.setup.contextModel;
      turn.display = turn.prompt;
    }
    spawnTurn(run, turn, (r) => onStageDone(run, stage, r));
  } catch (e) {
    stage.status = 'failed'; stage.endedAt = Date.now(); stage.activity = '';
    emit(run, { kind: 'flow_note', level: 'err', stage: stage.id, text: `${stage.name} could not start: ${e.message}` });
    await checkPhase(run, phase);
  }
}

/** A stage done by the server itself instead of Claude (the framework Installer). It shows in the tree like any agent. */
async function runNativeStage(run, stage) {
  if (stage.agent === 'deployer') return runDeployStage(run, stage);
  stage.activity = 'copying framework files…';
  setStatus(run, 'running');
  await new Promise((r) => setImmediate(r)); // let the parallel Claude agents of this phase start first
  let ok = true, text = '';
  try {
    const log = (t, level = 'info') => emit(run, { kind: 'flow_note', level, stage: stage.id, text: t });
    // The framework folder is copied as it is (only the framework's files; nothing of the server's own is added).
    // Skipped when this framework version is already installed. Files edited in the project, or with uncommitted
    // changes, are kept; files an earlier install wrote and nobody changed are updated (see framework.js).
    const backupDir = path.join(run.repoPath, framework.BACKUP_ROOT, `setup-${run.id}`);
    const dirty = await gitPaths(run.repoPath);
    const res = framework.install(run.repoPath, { force: Boolean(run.flow.setup?.force), backupDir, dirty, log });
    // AGENTOVIX .NET: the kit brings ready-made workflows (.claude/workflows): load them so webhooks can run them now
    if (run.projectId) { try { settings.reloadWorkflows(run.projectId); } catch (e) { log(`Workflows could not be loaded: ${e.message}`, 'err'); } }
    run.flow.install = {
      added: res.added, updated: res.updated, kept: res.kept, same: res.same, removed: res.removed, skipped: res.skipped,
      version: res.version, keptFiles: res.keptFiles, replacedFiles: res.replacedFiles, removedFiles: res.removedFiles,
      backupDir: res.backupDir, frameworkSkills: res.frameworkSkills, projectSkills: res.projectSkills, notes: res.notes,
    };
    text = framework.report(res);
    saveSetupOnProject(run, { install: run.flow.install });
  } catch (e) {
    ok = false;
    emit(run, { kind: 'flow_note', level: 'err', stage: stage.id, text: `Installer failed: ${e.message}` });
  }
  stage.activity = '';
  return onStageDone(run, stage, { ok, resultText: text });
}

/** The Tester's screenshot request (when this chat takes screenshots); prepares the folder it saves them into. */
function shotsFor(run, stage) {
  const cfg = agents.resolve(run, stage.agent)?.run;
  const shooter = cfg?.screenshots === 'on' || (cfg?.screenshots !== 'off' && (stage.agent === 'tester' || /^fw_agent-(quality-scout|auto-sentinel)$/.test(stage.agent)));
  if (!shooter || (!run.flow?.shots?.on && cfg?.screenshots !== 'on')) return '';
  if (!run.flow.shots?.on) run.flow.shots = { ...(run.flow.shots || {}), on: true, why: 'switched on for this agent in the workflow editor' };
  try {
    stage.shotsDir = screenshots.prepare(stage.cwd || run.repoPath, run.id, stage.id);
    emit(run, { kind: 'flow_note', level: 'info', stage: stage.id, text: `📸 ${stage.name} will take screenshots: ${run.flow.shots.why}.` });
    return screenshots.promptBlock(stage.shotsDir, run.flow.shots);
  } catch (e) {
    emit(run, { kind: 'flow_note', level: 'info', stage: stage.id, text: `Screenshots are not possible here: ${e.message}` });
    return '';
  }
}

/** Move the Tester's screenshots out of the repo and show them in the chat. */
function collectShots(run, stage) {
  if (!stage.shotsDir) return;
  try {
    stage.screenshots = screenshots.collect(stage.cwd || run.repoPath, run.id, stage.id, stage.result);
    emit(run, { kind: 'flow_note', level: 'info', stage: stage.id, text: stage.screenshots.length
      ? `📸 ${stage.name} took ${stage.screenshots.length} screenshot${stage.screenshots.length > 1 ? 's' : ''}: see the Overview and Report tabs.`
      : `📸 ${stage.name} saved no screenshots (its report says why).` });
  } catch (e) { emit(run, { kind: 'flow_note', level: 'info', stage: stage.id, text: `Could not collect screenshots: ${e.message}` }); }
  delete stage.shotsDir;
}

/**
 * A check (Tester, Reviewer, Security, a PASS/FAIL agent) sent work back: teach the agents that wrote the code why,
 * in their memory for this project. Uses the checker's "Developer lesson:" lines, else its first failure reasons.
 */
function learnFromFailure(run, stage) {
  if (!run.projectId || !agents.isCheck(run, stage.agent) || !agents.isFailingVerdict(stage.verdict)) return;
  let lessons = report.developerLessons(stage.result);
  if (!lessons.length) lessons = report.failReasons(stage.result, 2).map((r) => `${stage.name} sent work back because: ${r}`);
  if (!lessons.length) return;
  const writers = [...new Set(run.flow.stages.filter((s) => s.agent !== 'integrator' && agents.isEditor(run, s.agent) && s.status === 'done').map((s) => s.agent))]
    .filter((k) => memory.KEY_RE.test(k));
  for (const key of writers) {
    try {
      const r = memory.learn(run.projectId, key, lessons, run.id, { source: 'check', from: `${stage.name}'s failed check` });
      if (r.added || r.confirmed) {
        const who = agents.resolve(run, key)?.name || key;
        emit(run, { kind: 'flow_note', level: 'info', stage: stage.id, text: `📒 ${who} learned from ${stage.name}'s failed check: ${lessons[0]}${lessons.length > 1 ? ` (+${lessons.length - 1} more)` : ''}` });
      }
    } catch (e) { emit(run, { kind: 'flow_note', level: 'info', stage: stage.id, text: `Could not save the lesson: ${e.message}` }); }
  }
}

/** Whether this agent keeps a memory: every Claude agent of a workflow in a project (not setup scouts, not the server's own steps). */
const hasMemory = (run, agent) => Boolean(run.projectId && agent && !agent.setup && !agent.native && !agent.decision && agent.run?.memory !== false && memory.KEY_RE.test(agent.id));

/** The agent's "## Your memory" prompt block: its best lessons for this project, read fresh for every stage. */
function memoryFor(run, stage, agent) {
  if (!hasMemory(run, agent)) return '';
  try {
    const notes = memory.recall(run.projectId, agent.id);
    stage.memoryUsed = notes.length;
    if (notes.length) emit(run, { kind: 'flow_note', level: 'info', stage: stage.id, text: `📒 ${stage.name} remembers ${notes.length} lesson${notes.length > 1 ? 's' : ''} from earlier chats of this project.` });
    return memory.promptBlock(notes, agent.name);
  } catch (e) {
    emit(run, { kind: 'flow_note', level: 'info', stage: stage.id, text: `Agent memory not available: ${e.message}` });
    return '';
  }
}

/** After a stage: store the lessons it wrote (```memory block) and show which skills it applied. */
function afterStage(run, stage) {
  const agent = agents.resolve(run, stage.agent);
  if (!agent || !stage.result) return;
  if (hasMemory(run, agent)) {
    try {
      const lessons = memory.parseLessons(stage.result);
      const r = memory.learn(run.projectId, agent.id, lessons, run.id);
      stage.memoryLearned = r.added;
      if (r.added || r.confirmed) {
        emit(run, { kind: 'flow_note', level: 'info', stage: stage.id, text: `📒 ${stage.name} ${[r.added ? `learned ${r.added} new lesson${r.added > 1 ? 's' : ''}` : '', r.confirmed ? `confirmed ${r.confirmed} it already had` : ''].filter(Boolean).join(' and ')} (see Memory).` });
      }
    } catch (e) { emit(run, { kind: 'flow_note', level: 'info', stage: stage.id, text: `Could not save ${stage.name}'s lessons: ${e.message}` }); }
  }
  const names = run.flow?.custom?.[stage.agent]?.skillNames || (agent.setup || agent.native ? [] : (run.flow?.globalSkills || []).map((k) => k.name));
  if (names.length) {
    const line = skillsLib.appliedLine(stage.result);
    stage.skillsApplied = line;
    emit(run, { kind: 'flow_note', level: line ? 'info' : 'gate', stage: stage.id,
      text: line ? `🧠 ${stage.name}: skills applied: ${line}` : `🧠 ${stage.name} did not report how it applied its skills (${names.join(', ')}).` });
  }
  learnFromFailure(run, stage);
}

/** A final message the server can act on: a Handoff section, a PIPELINE_STATUS stop, or a VERDICT. */
const isCompleteResult = (t) => /^#{1,6}\s*Handoff\b/im.test(t) || Boolean(haltOf(t)) || /VERDICT:\s*(APPROVED|CHANGES_REQUESTED)\b/i.test(t);
/**
 * The stage's result after one more turn. A follow-up turn (an answer, "Allow & retry") often ends with only
 * "my handoff above stands": replacing the result with that lost the Handoff JSON and the PIPELINE_STATUS stop, and the
 * flow ran on after an agent had reported BLOCKED. Such a turn is appended to the earlier result instead.
 */
function mergedResult(prev, text) {
  const t = String(text || '');
  if (!t || !prev || isCompleteResult(t) || !isCompleteResult(prev)) return t;
  return `${prev}\n\n---\n\n${t}`;
}

async function onStageDone(run, stage, { ok, resultText, needsInput }) {
  if (kdStack.isTester(stage)) kdStack.release(run); // the ticket's test is over: stop KDBE + KDFE
  resultText = mergedResult(stage.result, resultText);
  if (ok && needsInput) {
    // The agent asks the user: it waits in "input" (keeping its worktree) and blocks its phase until it is answered.
    stage.result = resultText;
    stage.status = 'input';
    stage.activity = '';
    stage.verdict = agents.verdictOf(stage.agent, resultText);
    stage.needsInput = stageInput(needsInput);
    emit(run, { kind: 'stage_end', stage: stage.id, agent: stage.agent, name: stage.name, label: stage.label, status: 'input',
      verdict: stage.verdict, usage: stage.usage, costUsd: stage.costUsd, files: stage.files, needsInput: stage.needsInput.kind });
    if (stage.needsInput.source && stage.sessionId) turboAnswer(run, stage);
    return checkPhase(run, stage.phase);
  }
  delete stage.needsInput;
  if (ok && run.mode === 'setup' && (stage.agent === 'writer' || stage.agent === 'ctx_checker')) {
    // Strict: a setup agent passes only when its files meet the schema (and the baseline is written). Retry re-runs it with the problems.
    const problems = setupProblems(run, stage);
    if (problems.length) {
      ok = false;
      stage.spec.problems = problems.slice(0, 30);
      emit(run, { kind: 'flow_note', level: 'err', stage: stage.id, text: `✗ ${stage.name}${stage.label ? ` (${stage.label})` : ''} failed the server's checks (${problems.length}): ${problems.slice(0, 6).join(' · ')}${problems.length > 6 ? ' …' : ''}. Click Retry: it gets this list.` });
    } else if (stage.spec.problems) delete stage.spec.problems;
  }
  stage.endedAt = Date.now();
  stage.result = resultText;
  stage.confidence = ok ? confidence.parse(resultText) : null;
  stage.status = ok ? 'done' : 'failed';
  stage.verdict = ok ? agents.verdictOf(stage.agent, resultText) : null;
  // A read-only agent (e.g. a reviewer running tests in Turbo) must not change files: say so when it did anyway.
  if (agents.resolve(run, stage.agent)?.readOnly) {
    const touched = [...new Set((run.turnLog || []).filter((e) => e.stage === stage.id)
      .flatMap((e) => (e.files || []).map((x) => (typeof x === 'string' ? x : x.path || x.file || x.name || ''))))].filter(Boolean);
    if (touched.length) emit(run, { kind: 'flow_note', level: 'gate', stage: stage.id, text: `⚠ ${stage.name} is read-only but files changed during its turn: ${touched.slice(0, 8).join(', ')}${touched.length > 8 ? ' …' : ''}. Test runs can write coverage or snapshot files; check the Changes tab.` });
  }
  collectShots(run, stage);
  if (stage.screenshots?.length) { await stampShots(run, stage); await attachShotsToTicket(run, stage); }
  if (ok) afterStage(run, stage);
  const def = agents.resolve(run, stage.agent);
  if (ok && def?.run?.handoff?.fields?.length) {
    const missing = agentConfig.missingFields(def.run, pullRequests.handoffJson ? pullRequests.handoffJson(resultText) : null);
    if (missing.length) emit(run, { kind: 'flow_note', level: 'gate', stage: stage.id, text: `⚠ ${stage.name}'s handoff is missing required field(s): ${missing.join(', ')} (set in the workflow editor).` });
  }
  if (ok) agentStatusEvent(run, def, 'statusOnDone');
  if (ok) recordEffort(run, stage);
  if (ok && def?.run && (def.run.skills?.length || def.run.subagents?.length)) checkSkills(run, stage, def);
  if (ok && (def?.run?.subagents?.length || stage.subagentCalls?.length)) checkSubagents(run, stage, def);
  if (ok && def?.decision) recordDecision(run, stage, def);
  if (ok && def?.run?.ticket?.comment !== false && COMMENT_RE.test(resultText || '')) await postTicketComment(run, stage);
  if (ok && /(^|-)(git-pilot|pr-teams-notify)$/.test(stage.agent)) await openPrAfterGitPilot(run, stage, resultText);
  if (ok && /(^|-)task-architect$|^planner$/.test(stage.agent) && run.workspace?.sparse) await addPlannedFolders(run, stage, resultText);
  if (ok && /^(developer|fw_agent-dev-orchestrator|fw_agent-code-developer)$/.test(stage.agent)) {
    await ticketEvent(run, 'devComplete', `### 🛠 ${run.flow?.loops ? `Fixes done (loop ${run.flow.loops})` : 'Development complete'}\n${stage.files?.length ? `**Files changed:** ${stage.files.length}\n\n` : ''}${pullRequests.ticketSummary(resultText) || shortReport(resultText)}`);
  }
  if (stage.worktree) {
    try {
      const patch = ok ? await wt.capturePatch(stage.cwd) : '';
      if (ok) {
        fs.mkdirSync(PATCH_DIR, { recursive: true });
        stage.patchFile = path.join(PATCH_DIR, `${run.id}-${stage.id}.patch`);
        fs.writeFileSync(stage.patchFile, patch);
        stage.files = wt.changedFiles(patch);
      }
    } catch (e) {
      stage.status = 'failed';
      emit(run, { kind: 'flow_note', level: 'err', stage: stage.id, text: `Could not capture ${stage.name}'s changes: ${e.message}` });
    }
    // A failed Integrator keeps its worktree so "Retry" can continue the merge there.
    const keep = !ok && stage.spec.existingCwd;
    if (!keep && !(await wt.remove(run.repoPath, stage.cwd))) {
      emit(run, { kind: 'flow_note', level: 'info', stage: stage.id, text: `Worktree folder is still locked; it will be removed when the chat finishes.` });
    }
  }
  emit(run, { kind: 'stage_end', stage: stage.id, agent: stage.agent, name: stage.name, label: stage.label, status: stage.status,
    verdict: stage.verdict, usage: stage.usage, costUsd: stage.costUsd, files: stage.files });
  await checkPhase(run, stage.phase);
}

const activeStages = (run, phase) => run.flow.stages.filter((s) => s.phase === phase && !s.supersededBy);

async function checkPhase(run, phase) {
  const f = run.flow;
  if (phase !== f.phases.length - 1) return refreshStatus(run);
  const list = activeStages(run, phase);
  if (list.some((s) => s.status === 'running')) return refreshStatus(run);
  if (list.some((s) => s.status === 'input')) return refreshStatus(run); // an agent waits for the user: the phase waits too
  if (list.some((s) => s.status !== 'done')) {
    const failed = list.filter((s) => s.status === 'failed');
    if (isTurbo(run) && failed.length && failed.length === list.filter((s) => s.status !== 'done').length && !f.phases[phase].turboRetried && run.status !== 'stopped') {
      f.phases[phase].turboRetried = true;
      emit(run, { kind: 'flow_note', level: 'info', text: `⚡ Turbo: ${failed.map((s) => s.name).join(', ')} failed; retrying once automatically.` });
      setImmediate(() => retry(run).catch((e) => { emit(run, { kind: 'flow_note', level: 'err', text: `⚡ Turbo retry failed: ${e.message}` }); refreshStatus(run); }));
      return refreshStatus(run);
    }
    emit(run, { kind: 'flow_note', level: 'err', text: `${f.phases[phase].label}: ${list.filter((s) => s.status !== 'done').map((s) => s.name + (s.label ? ` (${s.label})` : '')).join(', ')} did not finish. Use "Retry", or reply to an agent.` });
    return refreshStatus(run);
  }
  // Parallel agents can finish at the same moment: advance each phase exactly once.
  if (f.phases[phase].advanced) return refreshStatus(run);
  f.phases[phase].advanced = true;
  let next;
  try {
    f.error = '';
    next = await decideNext(run, phase);
    // Stopped while deciding (e.g. during the merge): do not launch the next phase. "Retry" decides again.
    if (run.status === 'stopped') { f.phases[phase].advanced = false; return refreshStatus(run); }
  } catch (e) {
    f.busy = '';
    f.error = e.message;
    f.phases[phase].advanced = false; // "Retry" decides again
    emit(run, { kind: 'flow_note', level: 'err', text: `✗ ${e.message}` });
    return refreshStatus(run);
  }
  if (!next) {
    f.done = true;
    rateRun(run);
    if (run.mode === 'setup') {
      // Tech stack and profile come from the scouts: without scouts, keep what an earlier setup found.
      const scanned = f.setup?.scouts?.length ? { tech: f.tech, profile: f.profile || null } : {};
      saveSetupOnProject(run, { ...scanned, install: f.install, completed: true, confidence: run.confidence || null });
      const did = [f.install ? (f.install.skipped ? 'framework already up to date' : 'framework skills installed') : '',
        f.context?.skipped ? 'project context already current' : f.setup?.writeContext ? 'project context written' : '',
        f.setup?.scouts?.length ? `${f.tech?.length || 0} technologies identified` : ''].filter(Boolean).join(', ');
      emit(run, { kind: 'flow_note', level: 'ok', text: `✔ Project setup complete: ${did || 'nothing to do'}.` });
      return refreshStatus(run);
    }
    sweepWorktrees(run); // sweep any worktree folder that was locked earlier (keeps those of agents waiting for input)
    if (!f.note) setImmediate(() => autoDeploy(run));
    finishWorkspace(run).catch(() => {});
    if (!f.note && !f.halt) ticketEvent(run, 'finished', `### ✅ Agent team finished\n${resultsTable(run)}${f.pr?.url ? `\n\n**Pull request:** ${f.pr.url}` : ''}`).catch(() => {});
    if (f.halt) emit(run, { kind: 'flow_note', level: 'gate', text: `⏸ Pipeline stopped: ${f.halt.agent} reported ${f.halt.status}.${f.halt.status === 'NEEDS_CLARIFICATION' && run.source?.via === 'polling' ? ' Ticket polling starts it again when the ticket gets a new comment.' : ' Reply to the agent to continue.'}` });
    else emit(run, f.note
      ? { kind: 'flow_note', level: 'gate', text: `⚠ Flow finished with open problems: ${f.note}. Reply to an agent, or click "One more fix loop".` }
      : { kind: 'flow_note', level: 'ok', text: '✔ Flow complete. You can still reply to any agent.' });
    emit(run, { kind: 'flow_note', level: 'info', text: '📄 The report of this chat is ready: open the Report tab (download it as Markdown).' });
    return refreshStatus(run);
  }
  if ((f.gate || next.gate) && isTurbo(run) && !next.approval) {
    emit(run, { kind: 'flow_note', level: 'info', text: `⚡ Turbo: no pause before ${next.label}.` });
  } else if (f.gate || next.gate) {
    f.awaiting = next;
    emit(run, { kind: 'flow_note', level: 'gate', text: next.approval
      ? `⏸ Ready to ${next.approval}. Click "Continue" to deploy, or reply to an agent first.`
      : `⏸ Next: ${next.label} (${next.items.map((i) => agents.resolve(run, i.agent)?.name || i.agent).join(', ')}). Click "Continue", or reply to an agent first.` });
    return refreshStatus(run);
  }
  runPhase(run, next);
}

async function decideNext(run, phase) {
  const f = run.flow;
  if (f.workflow) return decideNextWorkflow(run, phase);
  const kind = f.phases[phase].kind;
  const list = activeStages(run, phase);
  if (kind === 'setup-scan') {
    if (f.setup?.scouts?.length) {
      f.tech = agents.parseTech(list.filter((s) => agents.SCOUTS.includes(s.agent)).map((s) => s.result));
      f.profile = agents.parseProfile(list.filter((s) => s.agent === 'scout_arch').map((s) => s.result));
      saveSetupOnProject(run, { tech: f.tech, profile: f.profile, install: f.install });
      if (f.profile?.summary) emit(run, { kind: 'flow_note', level: 'ok', text: `🧭 What it is: ${f.profile.summary}` });
      emit(run, { kind: 'flow_note', level: 'ok', text: `🧾 Tech stack: ${f.tech.length} technologies found${f.tech.length ? `: ${f.tech.slice(0, 12).map((t) => t.name).join(', ')}${f.tech.length > 12 ? ' …' : ''}` : ''}. See the Tech stack tab.` });
    }
    if (!f.setup?.writeContext) return null;
    const write = await setupWriteSpec(run);
    if (write && f.setup.approveBeforeWrite) write.gate = true; // the user reviews the scan (tech stack, profile) before anything is written
    return write; // null: the context is already current
  }
  if (kind === 'setup-write') {
    // Strict: the writers may only change the project context (and telemetry / backups).
    const outside = setupFlow.outsideChanges(new Set(f.context?.before || []), await gitPaths(run.repoPath));
    if (outside.length) {
      (f.confidenceCaps ||= []).push({ cap: 60, reason: `Writers changed files outside the project context: ${outside.slice(0, 5).join(', ')}` });
      emit(run, { kind: 'flow_note', level: 'err', text: `✗ The context writers changed files outside ${setupFlow.CONTEXT_DIR}/: ${outside.slice(0, 10).join(', ')}${outside.length > 10 ? ' …' : ''}. Review them with git (nothing was reverted).` });
    }
    return f.setup?.finalCheck ? setupCheckSpec() : null;
  }
  if (kind === 'setup-check') return null;
  if (kind === 'plan') {
    const tasks = agents.parseTasks(list[0].result, f.git ? f.parallel : 1);
    if (tasks?.length > 1) emit(run, { kind: 'flow_note', level: 'info', text: `Planner split the story into ${tasks.length} parallel sub-tasks: ${tasks.map((t) => t.title).join(' · ')}` });
    return developSpec(run, tasks);
  }
  if (kind === 'develop') {
    if (f.phases[phase].parallel) {
      const integration = await integrate(run, list, phase);
      if (integration.needsAgent) {
        return { kind: 'integrate', label: 'Integrate', items: [item('integrator', { integration: integration.text, worktree: true, existingCwd: integration.dir })] };
      }
    }
    return verifySpec(run);
  }
  if (kind === 'integrate') {
    const s = list[0];
    await applyToMain(run, s.patchFile && fs.existsSync(s.patchFile) ? fs.readFileSync(s.patchFile, 'utf8') : '', 'integrated changes');
    return verifySpec(run);
  }
  if (kind === 'verify') {
    const failing = list.filter((s) => agents.isFailingVerdict(s.verdict));
    if (!failing.length) return null;
    const feedback = agents.feedbackText(failing);
    if (f.loops < f.maxLoops) { f.loops++; return fixSpec(run, feedback); }
    f.note = `${failing.map((s) => s.name).join(' and ')} still report problems after ${f.maxLoops} fix loop(s)`;
    return null;
  }
  return null;
}

// ---------- n8n-style workflows (lib/workflows.js compiles the graph into steps) ----------
/** The phase for workflow step idx (skipping Approval steps, which set .gate on the returned spec). null = the end. */
function workflowSpec(run, idx, part = 0) {
  const f = run.flow;
  const steps = f.workflow.steps;
  let gate = false;
  for (;;) {
    while (idx < steps.length && steps[idx].gate) { if (steps[idx].nodeIds?.some((id) => !isSkipped(run, id))) gate = true; idx++; }
    if (idx >= steps.length) return null;
    if (steps[idx].items.some((n) => !isSkipped(run, n.nodeId))) break;
    emit(run, { kind: 'flow_note', level: 'info', text: `↷ Skipped: ${steps[idx].label} (on a branch the decision did not take).` });
    idx++;
  }
  const step = { ...steps[idx], items: steps[idx].items.filter((n) => !isSkipped(run, n.nodeId)) };
  if (step.items.length < steps[idx].items.length) step.label = step.items.map((n) => agents.resolve(run, n.agent)?.name || n.agent).join(' + ');
  const nextStep = steps.slice(idx + 1).find((x) => !x.gate);
  const items = step.items.map((n) => item(n.agent, { slot: `${n.agent}-${n.nodeId}`, note: n.note || '', nodeId: n.nodeId, ...(n.target ? { target: n.target, label: f.workflow.deploys?.[n.target]?.name || '' } : {}) }));
  // Deployments marked "ask before deploying" pause for the user's OK even without an Approval node.
  const needOk = items.filter((i) => i.agent === 'deployer' && f.workflow.deploys?.[i.target]?.approval !== false);
  let approval = '';
  // (set even after an Approval node, so Turbo, which skips plain approvals, still asks before these deployments)
  if (needOk.length && part === 0) { gate = true; approval =`Deploy to ${needOk.map((i) => f.workflow.deploys[i.target].name).join(' + ')}`; }
  let spec;
  const onlyDev = step.items.length === 1 && step.items[0].agent === 'developer';
  if (onlyDev && f.tasks?.length > 1 && f.git && f.parallel > 1) {
    // The Planner split the work: one developer per sub-task, each in its own worktree (merged afterwards).
    spec = developSpec(run, f.tasks);
    for (const it of spec.items) { it.note = step.items[0].note || ''; it.nodeId = step.items[0].nodeId; }
  } else {
    for (const it of items) {
      // A Planner followed by a single Developer may split the work for parallel developers.
      if (it.agent === 'planner') it.maxParallel = nextStep && nextStep.items.length === 1 && nextStep.items[0].agent === 'developer' && f.git ? f.parallel : 1;
    }
    const editors = items.filter((i) => !agents.resolve(run, i.agent)?.readOnly);
    let use = items, parts = 1;
    if (editors.length > 1 && f.git) {
      for (const e of editors) e.worktree = true; // parallel editors work in isolated worktrees, merged after the step
    } else if (editors.length > 1) {
      // No git: editors in the same folder would overwrite each other, so they take turns (read-only agents join the first turn).
      parts = editors.length;
      use = part === 0 ? items.filter((i) => !editors.includes(i) || i === editors[0]) : [editors[part]];
    }
    spec = { kind: items.some((i) => i.agent === 'planner') && items.length === 1 ? 'plan' : 'wf', label: step.label, items: use, parallel: use.filter((i) => i.worktree).length > 1, parts, part };
    if (parts > 1) spec.label = `${step.label} (${part + 1}/${parts})`;
  }
  return Object.assign(spec, { step: idx, part: spec.part || 0, parts: spec.parts || 1, gate, approval });
}

function startWorkflow(run) {
  const next = workflowSpec(run, 0);
  if (!next) throw httpError(400, 'This workflow has no agent steps');
  if (next.gate && isTurbo(run) && !next.approval) emit(run, { kind: 'flow_note', level: 'info', text: `⚡ Turbo: no pause before ${next.label}.` });
  else if (next.gate) {
    run.flow.awaiting = next;
    emit(run, { kind: 'flow_note', level: 'gate', text: next.approval ? `⏸ Ready to ${next.approval}. Click "Continue" to deploy.` : `⏸ Next: ${next.label}. Click "Continue" to start.` });
    return refreshStatus(run);
  }
  return runPhase(run, next);
}

// ---------- decisions + per-agent ticket status ----------
/** A node is skipped when every connector into it comes from a skipped node or is a branch a decision did not take. */
function isSkipped(run, nodeId) {
  const g = run.flow?.workflow?.graph;
  if (!nodeId || !g) return false;
  const memo = (run.flow.skipMemo ||= {});
  const key = `${nodeId}|${(run.flow.offEdges || []).length}`;
  if (memo[key] !== undefined) return memo[key];
  const ins = g.incoming[nodeId] || [];
  const off = new Set(run.flow.offEdges || []);
  const res = g.types[nodeId] !== 'trigger' && ins.length > 0 && ins.every((from) => off.has(`${from}>${nodeId}`) || isSkipped(run, from));
  memo[key] = res;
  return res;
}

/** A decision session finished: switch off the branches it did not take. */
function recordDecision(run, stage, def) {
  const d = def.decision;
  let picked = wfLib.parseDecision(stage.result, d.outputs.length);
  if (picked === null) {
    // No clear answer: take the "otherwise" branch, else every branch (nothing is silently dropped).
    const other = d.outputs.findIndex((o) => !o.condition);
    picked = other >= 0 ? [other + 1] : d.outputs.map((_, i) => i + 1);
    emit(run, { kind: 'flow_note', level: 'gate', stage: stage.id, text: `⚠ ${def.name} gave no clear DECISION line: taking ${other >= 0 ? 'the "otherwise" branch' : 'every branch'}.` });
  }
  if (d.mode === 'first' && picked.length > 1) picked = [Math.min(...picked)];
  if (!picked.length) { const other = d.outputs.findIndex((o) => !o.condition); if (other >= 0) picked = [other + 1]; }
  const take = new Set(picked);
  run.flow.offEdges = [...new Set([...(run.flow.offEdges || []), ...d.outputs.filter((_, i) => !take.has(i + 1)).map((o) => `${d.nodeId}>${o.to}`)])];
  run.flow.skipMemo = {};
  stage.decision = d.outputs.map((o, i) => ({ to: o.to, label: o.label, condition: o.condition, taken: take.has(i + 1) }));
  emit(run, { kind: 'flow_note', level: 'ok', stage: stage.id, text: `🔀 ${def.name}: ${stage.decision.filter((o) => o.taken).map((o) => `→ ${o.label}`).join(', ') || 'no branch taken'}${stage.decision.some((o) => !o.taken) ? ` (skipped: ${stage.decision.filter((o) => !o.taken).map((o) => o.label).join(', ')})` : ''}.` });
  saveMeta(run);
}

/**
 * Skill FILES (SKILL.md in the repo) the agent and each of its sub-agents were given, and what happened to each:
 * → [{ skill, path, by: 'you' | sub-agent name, handedOver: true|false|null, read: 'yes'|'no'|'unknown'|'not started' }]
 * - The agent's own files: read in its own session (Read calls without parent_tool_use_id).
 * - A sub-agent's files: its Task prompt must name the file (handedOver), and the sub-agent must have read it. Claude
 *   Code does not stream a sub-agent's tool calls, so its reads come from its transcript on disk (subagent-transcripts.js),
 *   or from the stream when a Claude Code version does stream them. When neither shows the sub-agent's work: 'unknown',
 *   never a false warning. A sub-agent that was not started is reported by checkSubagents.
 * transcripts: Map(callId → Set(folders)) | null (injectable for tests; read from disk by default).
 */
function skillFileCheck(stage, def, cat, transcripts) {
  const readsBy = stage.skillReadsBy || {};
  const seen = new Set(stage.subagentSeen || []);
  const calls = stage.subagentCalls || [];
  if (transcripts === undefined) {
    transcripts = null;
    if (calls.length && def.run?.subagents?.length) { try { transcripts = require('./subagent-transcripts').skillReadsByCall(stage.sessionId, calls.map((c) => c.id)); } catch { /* unknown layout */ } }
  }
  const tx = transcripts || new Map();
  const has = (reader, folder) => (readsBy[reader] || []).includes(String(folder).toLowerCase()) || Boolean(tx.get(reader)?.has(String(folder).toLowerCase()));
  const visible = (id) => seen.has(id) || tx.has(id); // we can see what this sub-agent did
  const named = (prompt, s) => { const p = String(prompt || '').replace(/\\/g, '/').toLowerCase(); return p.includes(`skills/${String(s.folder).toLowerCase()}/skill.md`); };
  const out = [];
  for (const s of agentSkills.fileSkills({ skills: def.run?.skills }, cat)) {
    out.push({ skill: s.name, path: s.path, by: 'you', handedOver: null, read: has('self', s.folder) ? 'yes' : 'no' });
  }
  for (const sub of def.run?.subagents || []) {
    const mine = calls.filter((c) => subagentMatches(sub, c));
    for (const s of agentSkills.fileSkills({ subagents: [sub] }, cat)) {
      if (!mine.length) { out.push({ skill: s.name, path: s.path, by: sub.name, handedOver: null, read: 'not started' }); continue; }
      const handedOver = mine.some((c) => named(c.prompt, s));
      const read = mine.some((c) => has(c.id, s.folder)) ? 'yes' : mine.some((c) => visible(c.id)) ? 'no' : 'unknown';
      out.push({ skill: s.name, path: s.path, by: sub.name, handedOver, read });
    }
  }
  return out;
}

/** The agent's skill report vs. the skills it (and its sub-agents) had to apply: scores in the chat, chat confidence capped. */
function checkSkills(run, stage, def) {
  const cat = agentSkills.catalog(settings, settings.getProject(run.projectId));
  const v = agentSkills.validate(def.run, cat, stage.result);
  if (!v) return;
  const files = skillFileCheck(stage, def, cat);
  const problems = files.filter((f) => f.read === 'no' || (f.handedOver === false && f.read !== 'yes'));
  stage.skillCheck = { score: v.score, min: v.min, missing: v.missing, low: v.low, report: v.report, files };
  const parts = v.report.map((r) => `${r.skill}${r.by && r.by !== 'you' ? ` (${r.by})` : ''} ${r.applied === 'not relevant' ? 'n/a' : `${r.confidence}%`}`);
  const fileText = files.map((f) => {
    const who = f.by === 'you' ? stage.name : f.by;
    if (f.handedOver === false && f.read !== 'yes') return `⚠ ${who} was started without its skill file ${f.skill}${f.read === 'no' ? ' and never opened it' : ''}`;
    if (f.read === 'yes') return `${f.skill}: read by ${who} ✓`;
    if (f.read === 'unknown') return `${f.skill}: can't verify ${who} read it (its transcript was not found)`;
    if (f.read === 'not started') return '';
    return `⚠ ${f.skill}: not opened by ${who}`;
  }).filter(Boolean);
  emit(run, { kind: 'flow_note', level: v.ok && !problems.length ? 'ok' : 'gate', stage: stage.id,
    text: `🧠 ${stage.name} skill check: ${v.ok ? 'all applied' : 'needs a look'} (score ${v.score}%). ${parts.join(' · ') || 'no skill report'}${v.missing.length ? ` · missing: ${v.missing.join(', ')}` : ''}${v.low.length ? ` · below ${v.min}%: ${v.low.map((x) => x.skill).join(', ')}` : ''}${fileText.length ? ` · ${fileText.join(' · ')}` : ''}` });
  if (!v.ok) (run.flow.confidenceCaps ||= []).push({ cap: Math.max(30, v.score), reason: `${stage.name}: skills ${[...v.missing, ...v.low.map((x) => x.skill)].join(', ')} not applied with enough confidence` });
  saveMeta(run);
}

/** Move the ticket to the status set on this agent (workflow editor → agent → Ticket), when the project allows status moves. */
function agentStatusEvent(run, agent, which) {
  const status = agent?.run?.ticket?.[which];
  if (!status || run.source?.type !== 'ticket' || run.mode === 'setup') return;
  const cfg = settings.polling(run.projectId);
  if (!cfg.updateStatus) return;
  moveTicket(run, status).catch(() => {});
}

const HALT_RE = /^\s*PIPELINE_STATUS:\s*(NEEDS_CLARIFICATION|BLOCKED|NO_ACTION)\b/m;
// Agents often decorate the status line ("**PIPELINE_STATUS: BLOCKED**", "- `PIPELINE_STATUS: NO_ACTION`", "> …") or put it
// in the Handoff JSON ("PIPELINE_STATUS": "NO_ACTION"). Missing those let the pipeline run on after an agent stopped it.
// MANUAL_TEST (older agent instructions) stops the flow like BLOCKED: there is no pause for a manual test any more.
const HALT_LINE_RE = /^[\s>*_`-]*PIPELINE_STATUS[*_`]*\s*:\s*[*_`]*\s*(NEEDS_CLARIFICATION|BLOCKED|NO_ACTION|MANUAL_TEST)\b/im;
const HALT_JSON_RE = /"pipeline_status"\s*:\s*"(NEEDS_CLARIFICATION|BLOCKED|NO_ACTION|MANUAL_TEST)"/i;
/** The PIPELINE_STATUS an agent reported (plain or decorated line, or its Handoff JSON), or null. */
function haltOf(text) {
  const t = String(text || '');
  const m = HALT_RE.exec(t) || HALT_LINE_RE.exec(t) || HALT_JSON_RE.exec(t);
  return m ? m[1].toUpperCase() : null;
}
const COMMENT_RE = /<ticket-comment>([\s\S]*?)<\/ticket-comment>/i;

/**
 * An agent asked to post a comment on the work item (<ticket-comment>…</ticket-comment>, e.g. TaskPilot's clarification
 * question). Posted only for chats that came from a ticket, and only when Settings → Ticket polling → "Post comments on
 * tickets" is on; otherwise the text is shown in the chat so a person can post it.
 */
async function postTicketComment(run, stage) {
  const m = COMMENT_RE.exec(stage.result || '');
  const text = m?.[1]?.trim().slice(0, 5000);
  const src = run.source || {};
  if (!text || src.type !== 'ticket' || !src.id) return;
  if (!settings.polling(run.projectId).postComments) {
    stage.ticketComment = { posted: false, text };
    emit(run, { kind: 'flow_note', level: 'gate', stage: stage.id, text: `💬 ${stage.name} wants to comment on ${src.key || src.id} (not posted: "Post comments on tickets" is off in Settings → Ticket polling):
${text}` });
    return;
  }
  const project = settings.getProject(run.projectId);
  const t = project && settings.trackerOf(project);
  if (!t || t.conn.provider !== src.provider) return;
  try {
    await trackers.addComment(t.conn, t.scope, src.id, `${text}\n\n_— ${stage.name} (AGENTOVIX agent)_`);
    stage.ticketComment = { posted: true, text };
    run.flow.postedComments = (run.flow.postedComments || 0) + 1;
    emit(run, { kind: 'flow_note', level: 'ok', stage: stage.id, text: `💬 ${stage.name} commented on ${src.key || src.id}:
${text}` });
  } catch (e) {
    stage.ticketComment = { posted: false, text, error: e.message };
    emit(run, { kind: 'flow_note', level: 'err', stage: stage.id, text: `💬 Could not post ${stage.name}'s comment on ${src.key || src.id}: ${e.message}` });
  }
  saveMeta(run);
}

/**
 * A pipeline step reached for a chat that came from a ticket: move the ticket to the mapped status (Settings → Ticket
 * polling → "Update the ticket status") and add the comment ("Post comments on tickets"). Once per step and fix loop.
 * event: started | devComplete | testing | prOpened | finished
 */
/** Move this chat's ticket to a status (by name) through the tracker's transitions. */
async function moveTicket(run, status) {
  const src = run.source || {};
  const project = settings.getProject(run.projectId);
  const t = project && settings.trackerOf(project);
  if (!t || t.conn.provider !== src.provider || !src.id) return;
  try {
    const r = await trackers.transition(t.conn, t.scope, src.id, status);
    emit(run, { kind: 'flow_note', level: 'ok', text: r.changed ? `🔁 ${src.key || src.id}: ${r.from} → ${r.to}` : `🔁 ${src.key || src.id} is already "${r.to}"` });
  } catch (e) { emit(run, { kind: 'flow_note', level: 'gate', text: `🔁 Could not move ${src.key || src.id} to "${status}": ${e.message}` }); }
}

async function ticketEvent(run, event, comment) {
  const src = run.source || {};
  if (src.type !== 'ticket' || !src.id || run.mode === 'setup') return;
  const key = `${event}#${run.flow?.loops || 0}`;
  run.ticketEvents ||= {};
  if (run.ticketEvents[key]) return;
  run.ticketEvents[key] = Date.now();
  const cfg = settings.polling(run.projectId);
  const project = settings.getProject(run.projectId);
  const t = project && settings.trackerOf(project);
  if (!t || t.conn.provider !== src.provider) return;
  const status = cfg.updateStatus ? cfg.statusMap?.[event] : '';
  if (status) {
    try {
      const r = await trackers.transition(t.conn, t.scope, src.id, status);
      emit(run, { kind: 'flow_note', level: 'ok', text: r.changed ? `🔁 ${src.key || src.id}: ${r.from} → ${r.to}` : `🔁 ${src.key || src.id} is already "${r.to}"` });
    } catch (e) {
      emit(run, { kind: 'flow_note', level: 'gate', text: `🔁 Could not move ${src.key || src.id} to "${status}": ${e.message}` });
    }
  }
  if (comment && cfg.postComments) {
    try { await trackers.addComment(t.conn, t.scope, src.id, `${comment}${status ? `\n\n**Status:** ${status}` : ''}\n\n_— AGENTOVIX agent team_`); }
    catch (e) { emit(run, { kind: 'flow_note', level: 'err', text: `💬 Could not comment on ${src.key || src.id}: ${e.message}` }); }
  }
  saveMeta(run);
}
/** An agent's report without its handoff JSON and confidence lines, shortened for a ticket comment. */
function shortReport(text, max = 900) {
  // Only the report itself: no handoff JSON, confidence, "skills applied" or "Developer lesson" lines, no headings.
  const s = String(text || '').split(/^##\s*Handoff/m)[0]
    .replace(/^\s*(CONFIDENCE:|Not verified:|🧠? ?Skills applied:|Developer lesson:|VERDICT:|PIPELINE_STATUS:).*$/gim, '')
    .replace(/<ticket-comment>[\s\S]*?<\/ticket-comment>/gi, '')
    .replace(/^#{1,6}\s+.*$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  // Keep whole lines (bullets, sentences) up to the limit: never cut in the middle of a sentence.
  const out = [];
  let len = 0;
  for (const raw of s.split('\n')) {
    const line = raw.length > 300 ? `${raw.slice(0, raw.lastIndexOf(' ', 297) > 200 ? raw.lastIndexOf(' ', 297) : 297)} …` : raw;
    if (len + line.length > max) { out.push('', '_… (full report in the AGENTOVIX chat)_'); break; }
    out.push(line);
    len += line.length + 1;
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ---------- ticket workspaces ----------

/** A ticket gets its own workspace (git worktree) on its own branch from the latest origin/<base>. */
async function prepareWorkspace(run) {
  if (run.workspace || run.mode === 'setup') return;
  const project = settings.getProject(run.projectId);
  if (!workspaces.wanted(run, project)) return;
  try {
    const w = await workspaces.create(run, project);
    run.workspace = { dir: w.dir, branch: w.branch, base: w.base, sparse: w.sparse, projectRepo: run.repoPath };
    run.repoPath = w.dir;
    run.git = { ...(run.git || {}), branch: w.branch, base: w.base };
    for (const n of w.notes) emit(run, { kind: 'flow_note', level: 'info', text: `🗂 ${n}` });
    emit(run, { kind: 'flow_note', level: 'info', text: `🗂 Workspace: ${w.dir}` });
    saveMeta(run); broadcastList(run);
  } catch (e) {
    emit(run, { kind: 'flow_note', level: 'gate', text: `⚠ No separate workspace (${e.message}): this chat works in the project folder.` });
  }
}

/** Folders TaskArchitect / the Planner plan to touch → added to a partial checkout. */
async function addPlannedFolders(run, stage, text) {
  const found = new Set();
  for (const m of String(text || '').matchAll(/(?:^|[\s`"'(\[,])((?:src|app|lib|packages|modules|apps|services|tests?|KDBE|KDFE|KDMobile|Frontier|DB)\/[\w.@\/-]{2,200})/g)) {
    const p = m[1].replace(/[.,:;)\]]+$/, '');
    found.add(/\.[a-z0-9-]{1,12}$/i.test(path.basename(p)) ? path.posix.dirname(p) : p);
  }
  const added = await workspaces.addFolders(run.repoPath, [...found]);
  if (added.length) emit(run, { kind: 'flow_note', level: 'info', stage: stage.id, text: `🗂 Added the planned folders to the workspace: ${added.slice(0, 8).join(', ')}${added.length > 8 ? ' …' : ''}` });
}

/** The step before the current one that has an agent able to fix (for merge conflicts). */
function sendBackToFix(run, spec, feedback, why) {
  const f = run.flow;
  if (f.loops >= f.maxLoops) {
    f.note = `${why} (no fix loops left)`;
    emit(run, { kind: 'flow_note', level: 'err', text: `✗ ${why}. No fix loops left: ${f.maxLoops}.` });
    f.done = true; rateRun(run); return refreshStatus(run);
  }
  f.loops++;
  const step = spec.step ?? 0;
  const fixer = f.workflow ? fixAgentFor(run, step) : { agent: 'developer', nodeId: null };
  emit(run, { kind: 'flow_note', level: 'gate', text: `↩ ${why}: back to ${agents.resolve(run, fixer.agent)?.name || 'the developer'} (fix loop ${f.loops}/${f.maxLoops}).` });
  return launchPhase(run, { kind: 'fix', label: `Fix loop ${f.loops}`, step, items: [item(fixer.agent, { slot: `fix${f.loops}`, label: `fix ${f.loops}`, feedback, ...(fixer.nodeId ? { nodeId: fixer.nodeId } : {}) })] });
}

/** Before GitPilot: bring the latest main in again (another ticket may have been merged meanwhile). */
async function syncBeforePr(run, spec) {
  const base = run.workspace.base;
  const s = await workspaces.syncWithBase(run.repoPath, base);
  if (s.status === 'merged') emit(run, { kind: 'flow_note', level: 'info', text: `🔄 Before the pull request: ${s.note}.` });
  if (s.status === 'conflict') {
    // Fix, then test again (the step with the testing agents), then GitPilot.
    const steps = run.flow.workflow?.steps || [];
    let testStep = spec.step ?? 0;
    for (let i = (spec.step ?? 0) - 1; i >= 0; i--) if ((steps[i].items || []).some((n) => agents.isCheck(run, n.agent))) { testStep = i; break; }
    return sendBackToFix(run, { ...spec, step: testStep }, `Before the pull request, the latest origin/${base} was merged into this branch and conflicts with this ticket in: ${s.files.join(', ')}. Resolve every conflict marker keeping both changes' intent and run the tests; do not commit.`, `main moved and conflicts with this ticket before the PR (${s.files.slice(0, 3).join(', ')})`);
  }
  spec.synced = true;
  launchPhase(run, spec);
}

/** End of the pipeline: workspace removed once the branch is pushed (kept when the pipeline stopped early). */
async function finishWorkspace(run) {
  if (!run.workspace) return;
  const project = settings.getProject(run.projectId);
  const pushed = (run.flow?.stages || []).some((s) => /(^|-)(git-pilot|pr-teams-notify)$/.test(s.agent) && s.status === 'done' && (s.pr?.url || /push_status"?\s*:\s*"?success/i.test(s.result || '')));
  if (!pushed || run.flow?.halt || run.flow?.note || workspaces.optionsOf(project).keepDays > 0) {
    emit(run, { kind: 'flow_note', level: 'info', text: `🗂 Workspace kept: ${run.workspace.dir}${pushed ? '' : ' (the branch is not pushed yet; the next run of this ticket continues here)'}.` });
    return;
  }
  const ok = await workspaces.remove(project, run.workspace.dir);
  emit(run, { kind: 'flow_note', level: ok ? 'ok' : 'gate', text: ok ? `🧹 Workspace removed (branch ${run.workspace.branch} stays on GitHub and in git).` : `🗂 Could not remove the workspace ${run.workspace.dir}; remove it later with git worktree remove.` });
  if (ok) { run.workspace.removed = true; saveMeta(run); }
}

/** Ticket comment helper (Jira) for server-side notes such as the PR link; honours "Post comments on tickets". */
async function ticketNote(run, text) {
  const src = run.source || {};
  if (src.type !== 'ticket' || !src.id || !settings.polling(run.projectId).postComments) return false;
  const project = settings.getProject(run.projectId);
  const t = project && settings.trackerOf(project);
  if (!t || t.conn.provider !== src.provider) return false;
  await trackers.addComment(t.conn, t.scope, src.id, text);
  return true;
}

/** The checks of this chat as a Markdown table (converted to each ticket system's format). */
function resultsTable(run) {
  const latest = new Map();
  for (const s of run.flow?.stages || []) if (!s.supersededBy && agents.isCheck(run, s.agent) && s.status === 'done') latest.set(s.name, s.verdict || 'done');
  if (!latest.size) return '';
  const ok = (v) => v === 'APPROVED' || v === 'PASS';
  return ['| Check | Result |', '|---|---|', ...[...latest].map(([n, v]) => `| ${n} | ${ok(v) ? '✅' : '❌'} ${String(v).replace('_', ' ')} |`)].join('\n') + (run.flow?.loops ? `\n\n**Fix loops:** ${run.flow.loops}` : '');
}

/** Latest verdict of each check agent in this chat, for the PR description. */
function testSummary(run) {
  const latest = new Map();
  for (const s of run.flow?.stages || []) if (!s.supersededBy && agents.isCheck(run, s.agent) && s.status === 'done') latest.set(s.name, s.verdict || 'done');
  return [...latest].map(([name, v]) => `- ${name}: ${v === 'APPROVED' || v === 'PASS' ? '✅ ' : v ? '❌ ' : ''}${v}`);
}

/**
 * GitPilot pushed the feature branch: open (or reuse) the pull request with the project's GitHub / GitLab connection.
 * The agent itself has no gh CLI and no API token; the server never merges.
 */
async function openPrAfterGitPilot(run, stage, resultText) {
  const h = pullRequests.fromHandoff(resultText);
  if (!h || !h.head) {
    emit(run, { kind: 'flow_note', level: 'gate', stage: stage.id, text: '🔀 No pull request: GitPilot\'s handoff has no feature_branch (nothing pushed, or the JSON is missing). Reply to GitPilot, or open the PR from its panel once the branch is pushed.' });
    return;
  }
  if (h.existingUrl) { stage.pr = { url: h.existingUrl, created: false }; return; }
  const project = settings.getProject(run.projectId);
  const g = project?.git || {};
  const conn = g.prConnectionId ? settings.get().connections.find((c) => c.id === g.prConnectionId) : null;
  if (!conn) {
    emit(run, { kind: 'flow_note', level: 'gate', stage: stage.id, text: `🔀 ${h.head} is pushed, but no pull request was opened: pick a GitHub / GitLab connection under Edit project → Git → "Open pull requests with" (the connection needs a token with Pull requests: write).` });
    return;
  }
  const remote = g.remoteUrl || (await snapshots.git(run.repoPath, ['remote', 'get-url', 'origin'], { timeout: 15000 })).out.trim();
  const src = run.source || {};
  const shots = (run.flow?.stages || []).reduce((n, s) => n + (s.screenshots?.length || 0), 0);
  const body = [
    h.body || '## Summary\n' + String(run.story || '').split('\n')[0],
    src.key ? `\n## Work item\n${src.url ? `[${src.key}](${src.url})` : src.key}` : '',
    testSummary(run).length ? `\n## Review and testing (agent team)\n${testSummary(run).join('\n')}` : '',
    shots ? `\n## Evidence\n${shots} screenshot(s)${settings.polling(run.projectId).attachScreenshots ? ' attached to the work item' : ' in the chat report'}.` : '',
    '\n---\nOpened by AGENTOVIX (GitPilot). Not merged: review and merge it yourself.',
  ].filter(Boolean).join('\n');
  const title = h.title || `${src.key ? `[${src.key}] ` : ''}${String(run.title || h.head).replace(/^\S+-\d+\s+/, '')}`.slice(0, 200);
  // The PR always goes into the project's base branch; GitPilot's suggestion only counts when none is configured.
  const prBase = g.baseBranch || h.base || 'main';
  if (h.base && h.base !== prBase) emit(run, { kind: 'flow_note', level: 'gate', stage: stage.id, text: `🔀 GitPilot suggested the base ${h.base}; the pull request goes into the project's base branch ${prBase}.` });
  // A feature branch built on another feature branch brings that work into the PR as well: say so.
  const extra = await snapshots.git(run.repoPath, ['log', '--format=%s', `origin/${prBase}..${h.head}`], { timeout: 15000 });
  const subjects = extra.ok ? extra.out.split('\n').filter(Boolean) : [];
  const foreign = src.key ? subjects.filter((s) => !s.includes(src.key)) : [];
  if (foreign.length) emit(run, { kind: 'flow_note', level: 'gate', stage: stage.id, text: `⚠ ${h.head} also contains ${foreign.length} commit(s) of other work items (${foreign.slice(0, 3).join(' · ')}${foreign.length > 3 ? ' …' : ''}): it was created from another feature branch, so the PR into ${prBase} shows them too.` });
  try {
    const pr = await pullRequests.openPullRequest({ conn, remoteUrl: remote, head: h.head, base: prBase, title, body, draft: h.draft });
    stage.pr = pr;
    run.flow.pr = pr;
    prWatch.track(run, pr, { connId: conn.id, remote, head: h.head, base: prBase }); // the project's PR watcher follows it from now on
    emit(run, { kind: 'flow_note', level: 'ok', stage: stage.id, text: `🔀 Pull request ${pr.created ? 'opened' : 'already open'}: ${pr.url}` });
    await ticketEvent(run, 'prOpened', `### 🔀 Pull request ${pr.created ? 'opened' : 'is open'}\n[#${pr.number} ${title}](${pr.url})\n\n**Branch:** \`${h.head}\` → \`${prBase}\`\n_Not merged: review and merge it yourself._`).catch(() => {});
  } catch (e) {
    stage.pr = { error: e.message };
    emit(run, { kind: 'flow_note', level: 'err', stage: stage.id, text: `🔀 Could not open the pull request for ${h.head}: ${e.message}` });
  }
  saveMeta(run);
}

/** Attach a testing agent's screenshots (originals and marked copies) to the work item, with a short comment. */
async function attachShotsToTicket(run, stage) {
  const src = run.source || {};
  if (src.type !== 'ticket' || !src.id || !settings.polling(run.projectId).attachScreenshots) return;
  const project = settings.getProject(run.projectId);
  const t = project && settings.trackerOf(project);
  if (!t || t.conn.provider !== src.provider) return;
  const stems = new Set(stage.screenshots.map((s) => s.file.replace(/\.[a-z]+$/i, '')));
  const files = stage.screenshots
    .filter((s) => !stems.has(`${s.file.replace(/\.[a-z]+$/i, '')}-marked`)) // the marked copy carries everything
    .map((s) => ({ s, p: screenshots.fileOf(run.id, s.evidence || s.file) })).filter((x) => x.p);
  if (!files.length) return;
  try {
    const names = files.map(({ s }) => `${src.key || src.id}_${s.file.replace(/^s\d+-/, '').replace(/\.[a-z]+$/i, '')}.png`);
    await trackers.addAttachments(t.conn, t.scope, src.id, files.map(({ s, p }, i) => ({ name: names[i], data: fs.readFileSync(p), type: s.evidence || s.file.endsWith('.png') ? 'image/png' : s.file.endsWith('.jpg') ? 'image/jpeg' : 'image/webp' })));
    const verdict = stage.verdict ? ` (${stage.verdict.replace('_', ' ')})` : '';
    const lines = files.map(({ s }, i) => `- **${s.result || 'EVIDENCE'}**${s.testCase ? ` ${s.testCase}` : ''}: ${s.caption} (\`${names[i]}\`)`);
    await trackers.addComment(t.conn, t.scope, src.id, `### 📸 ${stage.name}${verdict}\n${files.length} screenshot(s) attached:\n${lines.join('\n')}\n\n_— ${stage.name} (AGENTOVIX agent)_`);
    stage.shotsAttached = files.length;
    emit(run, { kind: 'flow_note', level: 'ok', stage: stage.id, text: `📎 Attached ${files.length} screenshot(s) of ${stage.name} to ${src.key || src.id}.` });
  } catch (e) {
    emit(run, { kind: 'flow_note', level: 'err', stage: stage.id, text: `📎 Could not attach the screenshots to ${src.key || src.id}: ${e.message}` });
  }
}

/**
 * Evidence images: every screenshot of a testing agent gets a header (work item, test case, PASSED / FAILED, caption,
 * agent, time, org) drawn above it, saved next to it as <name>-evidence.png. Captions and results come from the
 * agent's handoff JSON ("screenshots": [{ file, test_case, result, caption }]), else from its report, cleaned.
 */
async function stampShots(run, stage) {
  const meta = evidence.metaFromReport(stage.result);
  const key = run.source?.key || run.source?.id || '';
  const when = new Date().toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const items = [];
  for (const s of stage.screenshots) {
    const p = screenshots.fileOf(run.id, s.file);
    if (!p || /-evidence\./.test(s.file)) continue;
    const stem = s.file.replace(/\.[a-z]+$/i, '').replace(/^s\d+-/, '').toLowerCase();
    const m = meta.get(stem) || meta.get(stem.replace(/-marked$/, '')) || {};
    const marked = /-marked$/.test(stem);
    s.caption = evidence.cleanCaption(m.caption || s.caption, s.file);
    s.testCase = m.testCase || (/\b(TC-[\w-]+)/i.exec(s.caption) || [])[1] || '';
    s.result = evidence.statusOf(m.result || (marked && agents.isFailingVerdict(stage.verdict) ? 'FAILED' : stage.verdict === 'APPROVED' ? 'PASSED' : stage.verdict));
    const dst = p.replace(/\.[a-z]+$/i, '-evidence.png');
    items.push({ s, src: p, dst, status: s.result, caption: s.caption.replace(/^TC-[\w-]+\s*:\s*/i, ''),
      title: [key, s.testCase, String(run.title || '').replace(/^\S+-\d+\s+/, '').slice(0, 60)].filter(Boolean).join('  ·  '),
      footer: [stage.name, when, 'AGENTOVIX'].filter(Boolean).join('  ·  ') });
  }
  const done = new Set(await evidence.stampAll(items));
  for (const it of items) if (done.has(it.dst)) it.s.evidence = path.basename(it.dst);
  if (done.size) { emit(run, { kind: 'flow_note', level: 'info', stage: stage.id, text: `🖼 ${done.size} evidence image(s) made: header with ${key || 'the work item'}, result and caption.` }); saveMeta(run); }
}

/** Buttons in a chat: open the PR for a GitPilot step, or attach a tester's screenshots, after the fact. */
async function stageAction(run, stageId, what) {
  const stage = run.flow?.stages.find((s) => s.id === stageId);
  if (!stage || stage.status !== 'done') throw httpError(400, 'Pick a finished agent');
  if (what === 'open-pr') {
    if (!/(^|-)(git-pilot|pr-teams-notify)$/.test(stage.agent)) throw httpError(400, 'Only GitPilot / pr-teams-notify steps open pull requests');
    delete stage.pr;
    await openPrAfterGitPilot(run, stage, stage.result);
    if (!stage.pr?.url) throw httpError(400, stage.pr?.error || 'No pull request opened: see the chat log');
    return stage.pr;
  }
  if (what === 'attach-shots') {
    if (!stage.screenshots?.length) throw httpError(400, 'This agent has no screenshots');
    const before = stage.shotsAttached || 0;
    const was = settings.polling(run.projectId).attachScreenshots;
    if (!was) throw httpError(400, 'Switch on "Attach screenshots to tickets" in Settings → Ticket polling first');
    if (!stage.screenshots.some((s) => s.evidence)) await stampShots(run, stage);
    await attachShotsToTicket(run, stage);
    if ((stage.shotsAttached || 0) === before && !stage.shotsAttached) throw httpError(400, 'Nothing attached: see the chat log');
    saveMeta(run);
    return { attached: stage.shotsAttached };
  }
  throw httpError(400, 'Unknown action');
}

/** The agent that fixes problems found by a check at step idx: the last agent before it that can edit files. */
function fixAgentFor(run, idx, failing = []) {
  const steps = run.flow.workflow.steps;
  // A check agent can name the agent that fixes its findings (workflow editor → agent → "Send fixes to").
  const want = failing.map((s) => agents.resolve(run, s.agent)?.run?.check?.fixAgent).find(Boolean);
  if (want) {
    for (let i = idx; i >= 0; i--) { const n = (steps[i].items || []).find((x) => x.agent === `fw_agent-${want}`); if (n) return n; }
  }
  const editorIn = (st) => (st.items || []).filter((n) => !agents.resolve(run, n.agent)?.readOnly && !agents.isCheck(run, n.agent)).at(-1);
  for (let i = idx - 1; i >= 0; i--) { const e = editorIn(steps[i]); if (e) return e; }
  return editorIn(steps[idx]) || { agent: 'developer', nodeId: null };
}

async function decideNextWorkflow(run, phase) {
  const f = run.flow;
  const ph = f.phases[phase];
  const list = activeStages(run, phase);
  const step = ph.step;
  if (ph.kind === 'integrate') {
    const s = list[0];
    await applyToMain(run, s.patchFile && fs.existsSync(s.patchFile) ? fs.readFileSync(s.patchFile, 'utf8') : '', 'integrated changes');
  } else if (list.filter((s) => s.worktree).length > 0 && ph.parallel) {
    const integration = await integrate(run, list.filter((s) => s.worktree), phase);
    if (integration.needsAgent) {
      return { kind: 'integrate', label: 'Integrate', step, part: ph.part, parts: ph.parts, items: [item('integrator', { integration: integration.text, worktree: true, existingCwd: integration.dir })] };
    }
  }
  const planner = list.find((s) => s.agent === 'planner');
  if (planner) {
    f.tasks = agents.parseTasks(planner.result, f.git ? f.parallel : 1);
    if (f.tasks?.length > 1) emit(run, { kind: 'flow_note', level: 'info', text: `Planner split the story into ${f.tasks.length} parallel sub-tasks: ${f.tasks.map((t) => t.title).join(' · ')}` });
  }
  // An agent of the team (TaskPilot / TaskArchitect) can stop the pipeline to wait for an answer on the ticket.
  const halt = list.map((s) => ({ s, status: haltOf(s.result) })).find((x) => x.status);
  if (halt) {
    f.halt = { status: halt.status, agent: halt.s.name, at: Date.now() };
    f.note = `${halt.s.name} reported ${halt.status}`;
    return null;
  }
  if (ph.kind === 'fix') return workflowSpec(run, step); // re-run the step whose checks failed
  if (ph.part + 1 < ph.parts) return workflowSpec(run, step, ph.part + 1);
  // Checks of this step (all its turns since the last fix) decide whether work goes back for a fix.
  const lastFix = f.phases.findLastIndex((p, i) => i < phase && p.step === step && p.kind === 'fix');
  const stepStages = f.stages.filter((s) => !s.supersededBy && s.phase > lastFix && f.phases[s.phase]?.step === step && !['fix', 'integrate'].includes(f.phases[s.phase].kind));
  const failing = stepStages.filter((s) => agents.isCheck(run, s.agent) && agents.isFailingVerdict(s.verdict));
  if (failing.length) {
    if (f.loops < f.maxLoops) {
      f.loops++;
      return { kind: 'fix', label: `Fix loop ${f.loops}`, step, items: [(({ agent, nodeId }) => item(agent, { slot: `fix${f.loops}`, label: `fix ${f.loops}`, feedback: agents.feedbackText(failing), ...(nodeId ? { nodeId } : {}) }))(fixAgentFor(run, step, failing))] };
    }
    f.note = `${failing.map((s) => s.name).join(' and ')} still report problems after ${f.maxLoops} fix loop(s)`;
    return null;
  }
  return workflowSpec(run, step + 1);
}

// ---------- deployments (lib/deploy.js) ----------
/**
 * Run one deployment for this chat. Lines go to the chat log under logId (a stage id, or the deploy id for the
 * Deploy button), so the canvas node's log panel can show them. Resolves with the deploy record.
 */
async function executeDeploy(run, target, { logId = null, stageId = null } = {}) {
  run.deploys ||= [];
  const rec = {
    id: `d${run.deploys.length + 1}`, targetId: target.id, name: target.name, type: target.type, icon: deploy.TYPES[target.type]?.icon || '🚀',
    status: 'running', startedAt: Date.now(), endedAt: null, url: '', summary: '', error: '', stage: stageId,
  };
  run.deploys.push(rec);
  const lid = logId || rec.id;
  const ctl = new AbortController();
  if (!deploying.has(run.id)) deploying.set(run.id, new Map());
  deploying.get(run.id).set(rec.id, ctl);
  const pub = () => ({ ...rec });
  emit(run, { kind: 'deploy', deploy: pub() });
  emit(run, { kind: 'flow_note', level: 'info', stage: lid, deploy: rec.id, text: `🚀 Deploying to ${target.name} (${deploy.TYPES[target.type]?.label || target.type}) from ${run.repoPath}` });
  broadcastList(run);
  const res = await deploy.run(target, {
    cwd: run.repoPath, signal: ctl.signal,
    log: (text, level) => emit(run, { kind: 'flow_note', level: level === 'ok' ? 'ok' : level === 'warn' ? 'gate' : 'info', dlevel: level, stage: lid, deploy: rec.id, text: String(text).slice(0, 2000) }),
    onUrl: (u) => { rec.url = u; emit(run, { kind: 'deploy', deploy: pub() }); },
  });
  deploying.get(run.id)?.delete(rec.id);
  Object.assign(rec, { status: res.ok ? 'done' : ctl.signal.aborted ? 'stopped' : 'failed', endedAt: Date.now(), url: res.url || rec.url, summary: res.summary || '', error: res.error || '' });
  emit(run, { kind: 'flow_note', level: res.ok ? 'ok' : 'err', stage: lid, deploy: rec.id, text: res.ok ? `✔ ${rec.summary}${rec.url ? ` · ${rec.url}` : ''}` : `✗ Deploy to ${target.name} failed: ${rec.error}` });
  emit(run, { kind: 'deploy', deploy: pub() });
  settings.recordDeploy(target.id, { at: rec.endedAt, ok: res.ok, runId: run.id, summary: res.ok ? rec.summary : rec.error, url: rec.url });
  saveMeta(run);
  broadcastList(run);
  return rec;
}

async function runDeployStage(run, stage) {
  stage.activity = 'deploying…';
  setStatus(run, 'running');
  const target = settings.getDeployTarget(stage.target);
  if (!target) {
    emit(run, { kind: 'flow_note', level: 'err', stage: stage.id, text: 'This deployment was deleted on the Deployments page. Create it again, or edit the workflow.' });
    stage.activity = '';
    return onStageDone(run, stage, { ok: false, resultText: '' });
  }
  const rec = await executeDeploy(run, target, { logId: stage.id, stageId: stage.id });
  stage.activity = '';
  stage.deployId = rec.id;
  if (stage.status !== 'running') return refreshStatus(run); // stopped meanwhile
  return onStageDone(run, stage, { ok: rec.status === 'done', resultText: rec.status === 'done' ? `Deployed to ${target.name}: ${rec.summary}${rec.url ? ` (${rec.url})` : ''}` : `Deploy to ${target.name} failed: ${rec.error}` });
}

/**
 * Project setting "deploy automatically": a team / workflow chat that finished with no open problems goes to the
 * project's default deployment. Skipped when the workflow already deployed (it has its own Deploy step).
 */
function autoDeploy(run) {
  const p = run.projectId ? settings.getProject(run.projectId) : null;
  if (!p?.deploy?.auto || !p.deploy.targetId || run.autoDeployed) return;
  if (run.flow?.stages?.some((s) => s.agent === 'deployer')) return;
  const target = settings.getDeployTarget(p.deploy.targetId);
  if (!target) return;
  run.autoDeployed = true;
  const missing = deploy.missingSecrets(target);
  if (missing.length) { emit(run, { kind: 'flow_note', level: 'err', text: `✗ Auto-deploy skipped: ${target.name} is missing ${missing.join(', ')}` }); return; }
  if (deploying.get(run.id)?.size) return;
  emit(run, { kind: 'flow_note', level: 'info', text: `🚀 Auto-deploy to ${target.name} (project ${p.name}: deploy automatically when a chat finishes)` });
  executeDeploy(run, target).catch((e) => emit(run, { kind: 'flow_note', level: 'err', text: `✗ Auto-deploy failed: ${e.message}` }));
}

/** The chat's "Deploy" button: deploy what the agents made, outside the workflow steps. */
function deployNow(run, targetId) {
  const target = settings.getDeployTarget(targetId);
  if (!target) throw httpError(400, 'Pick a deployment (Deployments page)');
  const missing = deploy.missingSecrets(target);
  if (missing.length) throw httpError(400, `${target.name} is missing: ${missing.join(', ')}. Complete it on the Deployments page.`);
  if (deploying.get(run.id)?.size) throw httpError(409, 'A deployment of this chat is already running');
  if (isBusy(run)) throw httpError(409, 'Agents are still working on this chat: wait until they finish, then deploy');
  executeDeploy(run, target).catch((e) => emit(run, { kind: 'flow_note', level: 'err', text: `✗ Deploy failed: ${e.message}` }));
}

function stopDeploy(run) {
  const m = deploying.get(run.id);
  if (!m?.size) throw httpError(409, 'No deployment is running');
  for (const c of m.values()) c.abort();
}

const APPLY_TEXT = { empty: 'no changes', applied: 'applied cleanly', 'applied-3way': 'merged with a 3-way merge',
  conflict: 'CONFLICT: conflict markers left in files', failed: 'FAILED to apply' };

/**
 * Merge every parallel developer's patch inside a fresh integration worktree.
 * Clean → the combined patch goes straight to the user's working tree. Conflicts → the Integrator agent resolves them there.
 */
async function integrate(run, devStages, phase) {
  const f = run.flow;
  f.busy = 'integrating';
  setStatus(run, 'running');
  try {
    const dir = await wt.create(run.repoPath, run.id, `integration-p${phase}`);
    const lines = [];
    let needsAgent = false;
    for (const s of devStages) {
      const patch = s.patchFile && fs.existsSync(s.patchFile) ? fs.readFileSync(s.patchFile, 'utf8') : '';
      const r = await wt.applyPatch(dir, patch, { index: true });
      s.applyResult = r.result;
      const label = s.label || s.id;
      emit(run, { kind: 'flow_note', level: ['conflict', 'failed'].includes(r.result) ? 'err' : 'info', stage: s.id,
        text: `🔗 Merging ${label}: ${APPLY_TEXT[r.result]}${s.files.length ? ` (${s.files.length} file(s))` : ''}` });
      lines.push(`- ${label}: ${APPLY_TEXT[r.result]}${s.files.length ? `. Files: ${s.files.join(', ')}` : ''}`);
      if (r.result === 'conflict') { needsAgent = true; lines.push(`  Conflict markers were left in: ${s.files.join(', ')}. Resolve them, keeping both sides' intent.`); }
      if (r.result === 'failed') { needsAgent = true; lines.push(`  Error: ${r.error}`, '  Patch to apply by hand:', '```diff', patch.slice(0, 30000), '```'); }
    }
    if (needsAgent) {
      emit(run, { kind: 'flow_note', level: 'gate', text: '🔗 Some parallel changes overlap: the Integrator will resolve them in the integration worktree.' });
      return { needsAgent, text: lines.join('\n'), dir };
    }
    const combined = await wt.capturePatch(dir);
    await wt.remove(run.repoPath, dir);
    await applyToMain(run, combined, 'all parallel changes');
    return { needsAgent: false };
  } finally {
    f.busy = '';
  }
}

/** Apply a combined patch to the user's working tree (uncommitted changes; the index is not touched). */
async function applyToMain(run, patch, what) {
  const r = await wt.applyPatch(run.repoPath, patch, { index: false });
  if (r.result === 'empty') return emit(run, { kind: 'flow_note', level: 'info', text: `🔗 No file changes in ${what}.` });
  if (r.result === 'applied' || r.result === 'applied-3way') {
    return emit(run, { kind: 'flow_note', level: 'ok', text: `🔗 Applied ${what} to your working tree (${wt.changedFiles(patch).length} file(s), uncommitted).` });
  }
  fs.mkdirSync(PATCH_DIR, { recursive: true });
  const file = path.join(PATCH_DIR, `${run.id}-combined.patch`);
  fs.writeFileSync(file, patch);
  throw new Error(`Could not apply ${what} to your working tree (${r.error}). Files you changed meanwhile may overlap. The combined patch is saved at ${file}: apply it with "git apply --3way", then click Retry.`);
}

function refreshStatus(run) {
  const f = run.flow;
  let status;
  if (isBusy(run)) status = 'running';
  else if (!f) status = run.status;
  else if (f.error) status = 'failed';
  else if (f.awaiting) status = 'waiting';
  else if (inputStages(run).length) status = 'waiting'; // nothing runs and an agent waits for the user
  else if (f.done) status = 'completed';
  else if (run.status === 'stopped') status = 'stopped';
  else {
    const last = f.phases.length - 1;
    status = activeStages(run, last).some((s) => ['failed', 'interrupted', 'stopped'].includes(s.status)) ? 'failed' : 'waiting';
  }
  setStatus(run, status);
}

/** Gate approval: start the phase the flow is waiting on. */
function continueFlow(run) {
  if (!run.flow || !run.flow.awaiting) throw httpError(409, 'This flow is not waiting for approval');
  if (isBusy(run)) throw httpError(409, 'Agents are still working on this run');
  run.flow.error = '';
  runPhase(run, run.flow.awaiting);
}

/** Re-run failed/stopped agents of the current phase; or, after a flow ended with problems, run one more fix loop. */
async function retry(run) {
  if (!run.flow) throw httpError(400, 'Retry is only for multi-agent flows and project setup');
  if (isBusy(run)) throw httpError(409, 'Agents are still working on this run');
  const f = run.flow;
  if (!f.phases.length) return start(run);
  f.error = '';
  if (run.status === 'stopped') run.status = 'waiting';
  const last = f.phases.length - 1;
  const broken = activeStages(run, last).filter((s) => ['failed', 'stopped', 'interrupted'].includes(s.status));
  if (broken.length) {
    setStatus(run, 'running');
    for (const s of broken) {
      const nextId = `s${f.stages.length + 1}`;
      s.supersededBy = nextId;
      launchStage(run, last, s.spec, s.attempt + 1);
    }
    return;
  }
  if (f.done && f.note) {
    f.done = false; f.note = ''; f.maxLoops += 1;
    const next = await decideNext(run, last);
    if (next) return runPhase(run, next);
    return checkPhase(run, last);
  }
  f.phases[last].advanced = false; // e.g. interrupted while integrating: decide the next step again
  return checkPhase(run, last);
}

// ---------- stop / delete ----------
function killProc(proc) {
  if (!proc || proc.placeholder || proc.exited || !proc.pid) return; // not started yet / already exited
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true });
  else proc.kill('SIGTERM');
}

/** Remove this chat's worktrees, except those of agents waiting for the user's answer. */
async function sweepWorktrees(run) {
  const keep = new Set(inputStages(run).filter((s) => s.worktree && s.cwd).map((s) => cwdKey(s.cwd)));
  if (!keep.size) return wt.removeAll(run.repoPath, run.id);
  let slots = [];
  try { slots = fs.readdirSync(path.join(WT_ROOT, run.id)); } catch { return; }
  for (const slot of slots) {
    const dir = path.join(WT_ROOT, run.id, slot);
    if (!keep.has(cwdKey(dir))) await wt.remove(run.repoPath, dir);
  }
}

/** Stop every working agent. Agents waiting for input keep their question (and worktree): they can still be answered. */
function stop(run) {
  const map = procsOf(run);
  const opt = optimizers.get(run.id);
  for (const c of deploying.get(run.id)?.values() || []) c.abort();
  if (!map.size && !opt && !run.flow?.stages.some((s) => s.status === 'running')) return; // (a stage may still be creating its worktree)
  if (opt) { opt.cancelled = true; optimizers.delete(run.id); opt.proc?.cancel(); } // the optimizer's process tree; no agent starts after it
  const ctxs = [];
  for (const p of map.values()) { if (p.ctx) ctxs.push(p.ctx); killProc(p); }
  map.clear();
  if (run.turnStartedAt) { run.activeMs = (run.activeMs || 0) + (Date.now() - run.turnStartedAt); run.turnStartedAt = null; }
  for (const s of run.flow?.stages || []) if (s.status === 'running') { s.status = 'stopped'; s.endedAt = Date.now(); s.activity = ''; }
  for (const ctx of ctxs) {
    ctx.stopped = true;
    if (ctx.spawned && !ctx.capture) setTimeout(() => captureTurn(run, ctx), 1200); // what it changed before the stop (after the kill settles)
    else if (!ctx.spawned) { releaseCwd(ctx); Object.assign(ctx.entry, { endedAt: Date.now(), stopped: true }); }
  }
  emit(run, { kind: 'stopped' });
  setStatus(run, 'stopped');
  if (run.flow) sweepWorktrees(run);
}

function remove(run) {
  stop(run);
  for (const res of run.clients) res.end();
  runs.delete(run.id);
  procs.delete(run.id);
  for (const p of [metaPath(run.id), logPath(run.id)]) fs.rmSync(p, { force: true });
  fs.rmSync(turnsDir(run.id), { recursive: true, force: true });
  for (const s of run.flow?.stages || []) if (s.patchFile) fs.rmSync(s.patchFile, { force: true });
  screenshots.removeRun(run.id);
  if (run.flow) wt.removeAll(run.repoPath, run.id);
  const line = `data: ${JSON.stringify({ type: 'deleted', id: run.id })}\n\n`;
  for (const res of listeners) res.write(line);
}

function stopAll() { for (const r of runs.values()) stop(r); kdStack.stopAll(); }

const findActiveSetup = (projectId) =>
  [...runs.values()].find((r) => r.mode === 'setup' && r.projectId === projectId && ['pending', 'running'].includes(r.status));

/**
 * Ticket IDs are per project (space / repo / project key), so a duplicate is the same ID in the same project.
 * "assembla" sources are chats created before generic ticket connections existed.
 */
const findActiveForTicket = (projectId, id) =>
  [...runs.values()].find((r) => ['ticket', 'assembla', 'webhook'].includes(r.source?.type) &&
    (r.source.id ?? r.source.number) !== undefined && String(r.source.id ?? r.source.number).toUpperCase() === String(id).replace(/^#/, '').toUpperCase() &&
    (r.projectId || null) === (projectId || null) &&
    ['pending', 'running'].includes(r.status));

// ---------- turns & changes views ----------
/** GET /turns: every Claude turn of the chat with what it changed. */
const turnList = (run) => (run.turnLog || []).map((t) => ({ ...t }));

/** GET /turns/:turn/diff */
function turnDiff(run, turn) {
  if (!/^t\d{1,7}$/.test(String(turn))) throw httpError(400, 'Invalid turn id');
  const t = (run.turnLog || []).find((x) => x.turn === turn);
  if (!t) throw httpError(404, 'Turn not found');
  let patch = '';
  try { patch = fs.readFileSync(path.join(turnsDir(run.id), `${turn}.patch`), 'utf8'); } catch { /* no changes in that turn */ }
  return { turn, stage: t.stage, mode: t.mode, patch: snapshots.capPatch(patch) };
}

/** GET /changes?scope=chat: everything this chat changed (first before-snapshot of the main folder → now). */
async function chatChanges(run) {
  if (run.baseTree) {
    const now = await snapshots.snap(run.repoPath);
    const d = now && await snapshots.diffTrees(now.top, run.baseTree, now.tree);
    if (d) {
      return { scope: 'chat', isRepo: true, mode: 'git', files: d.files, totals: d.totals, patch: snapshots.capPatch(d.patch),
        note: 'Everything that changed in this folder since the chat started, including edits made outside the chat.' };
    }
  }
  const inside = await snapshots.git(run.repoPath, ['rev-parse', '--is-inside-work-tree'], { timeout: 15000 });
  const byPath = new Map(), parts = [];
  for (const t of run.turnLog || []) {
    try { parts.push(fs.readFileSync(path.join(turnsDir(run.id), `${t.turn}.patch`), 'utf8')); } catch { /* no changes */ }
    for (const f of t.files || []) {
      const cur = byPath.get(f.path);
      if (!cur) byPath.set(f.path, { ...f });
      else { cur.add += f.add || 0; cur.del += f.del || 0; if (f.status === 'D') cur.status = cur.status === 'A' ? 'A' : 'D'; if (f.binary) cur.binary = true; }
    }
  }
  const files = [...byPath.values()];
  return {
    scope: 'chat', isRepo: inside.ok && inside.out.trim() === 'true', mode: 'tools', files, totals: snapshots.totalsOf(files),
    patch: snapshots.capPatch(parts.join('')),
    note: (run.turnLog || []).length ? 'Rebuilt turn by turn from the files Claude changed (one diff per turn, in order).' : 'Claude has not run in this chat yet.',
  };
}

/**
 * Project git option "new branch per chat": switch the repo to the chat's own branch before Claude starts.
 * Never while another chat is working in the same folder (switching would change files under it).
 */
async function prepareGitBranch(run) {
  const project = settings.getProject(run.projectId);
  if (project?.git?.branchMode !== 'per-chat') return;
  const norm = (p) => path.resolve(p || '').toLowerCase();
  const busy = [...runs.values()].find((r) => r !== run && norm(r.repoPath) === norm(run.repoPath) && (isBusy(r) || r.status === 'running'));
  if (busy) {
    emit(run, { kind: 'flow_note', level: 'gate', text: `⚠ Branch per chat skipped: another chat ("${busy.title.slice(0, 60)}") is working in this folder, so this chat works on the current branch.` });
    return;
  }
  const g = await gitops.prepareRun(run, project).catch((e) => ({ level: 'warn', note: `Git: ${e.message}` }));
  if (g?.note) emit(run, { kind: 'flow_note', level: g.level === 'warn' ? 'gate' : 'info', text: `${g.level === 'warn' ? '⚠ ' : '🌿 '}${g.note}` });
  if (g) { saveMeta(run); broadcastList(run); }
}

/** GET /api/usage/savings: what prompt optimization saved (estimated). */
function savings(projectId) {
  let count = 0, saved = 0, cost = 0;
  for (const r of runs.values()) {
    if (!r.promptOpt || (projectId && r.projectId !== projectId)) continue;
    count++;
    saved += r.tokenSavings?.promptTokensSaved || 0;
    cost += r.promptOpt.costUsd || 0;
  }
  return { runs: count, promptTokensSaved: saved, optimizerCostUsd: Math.round(cost * 1e6) / 1e6 };
}

const reportOf = (run) => report.build(run);

/** Developer view of a chat: the exact Claude command of every turn, and every sub-agent call with its prompt and result. */
function devInfo(run) {
  return {
    claudeBin: CLAUDE_BIN,
    turns: (run.turnLog || []).filter((t) => t.command).map((t) => ({ turn: t.turn, stage: t.stage, name: t.name, startedAt: t.startedAt, endedAt: t.endedAt, command: t.command })),
    stages: (run.flow?.stages || []).map((st) => ({ id: st.id, name: st.name, model: st.model, effort: st.effort, permission: st.permission, commands: st.commands || [], subagentCalls: st.subagentCalls || [], subagentCheck: st.subagentCheck || null, skillCheck: st.skillCheck || null })),
  };
}
/** The prompt a turn sent to Claude on stdin (developer view). */
function turnPrompt(run, turn) {
  if (!/^t\d{1,6}$/.test(String(turn))) return null;
  try { return fs.readFileSync(path.join(turnsDir(run.id), `${turn}.prompt.md`), 'utf8'); } catch { return null; }
}

/** Show a note in a chat from outside (e.g. the PR watcher). */
function emitTo(runId, event) { const r = runs.get(runId); if (r) emit(r, event); }

module.exports = {
  emitTo, devInfo, turnPrompt, skillFileCheck,
  reportOf,
  saveMeta, savings, optimizerModel,
  deployNow, stopDeploy,
  stampShots, attachShotsToTicket, READ_ONLY_DENY, CHECK_ALLOW, stageAction, runs, listeners, load, summary, create, start, onStatus, markFailed, reply, answer, continueFlow, retry, stop, stopAll, remove, findActiveForTicket, findActiveSetup,
  turnList, turnDiff, chatChanges,
  list: () => [...runs.values()].sort((a, b) => b.createdAt - a.createdAt).map(summary),
};
