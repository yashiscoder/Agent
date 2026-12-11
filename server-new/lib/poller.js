// Ticket polling, PER PROJECT: each project checks its own ticket source (e.g. Jira) every N seconds (default 30) and
// starts a chat for every new matching ticket, in parallel (at most the project's `maxParallel` working at once; the
// rest wait as pending chats and start as soon as one finishes). Configuration: Projects → <project> → Ticket settings.
//
// "Only new": the first poll after switching on (or after changing the filters) records the tickets that already
// match as seen without starting them, so only tickets that appear afterwards are worked on. A ticket is never
// started twice by polling, and never while it has an open chat.

const settings = require('./settings');
const trackers = require('./trackers');

const TICK_MS = 5000; // how often we look whether a poll is due (the interval itself is in the project's settings)

let deps = null; // { runs, createRun(project, tracker, ticket, action, opts) → pending run }
let timer = null;
const state = new Map(); // projectId → { polling, status }
const blank = () => ({ lastPollAt: null, lastError: '', lastFound: 0, lastStarted: 0, startedTotal: 0, lastQuery: '', note: '', baselineCount: null });
const st = (pid) => { if (!state.has(pid)) state.set(pid, { polling: false, status: blank() }); return state.get(pid); };

const isPollRun = (r, pid) => r.source?.via === 'polling' && (!pid || r.projectId === pid);
const pollRuns = (pid) => (deps ? [...deps.runs.runs.values()].filter((r) => isPollRun(r, pid)) : []);

/** One poll of one project now. reason: 'timer' | 'manual'. */
async function poll(projectId, reason = 'timer') {
  const project = settings.getProject(projectId) || (settings.projects().length === 1 ? settings.projects()[0] : null);
  if (!project) return { error: 'Pick a project' };
  const s = st(project.id);
  const status = s.status;
  const cfg = settings.polling(project.id);
  if (s.polling) return { skipped: 'a poll is already running' };
  if (!cfg.enabled && reason !== 'manual') return { skipped: 'polling is off' };
  s.polling = true;
  status.lastPollAt = Date.now();
  try {
    const t = settings.trackerOf(project);
    if (!t) throw new Error(`${project.name} has no ticket source: pick a Jira connection and project key in the project's settings`);
    const res = await trackers.pollTickets(t.conn, t.scope, cfg);
    // Only tickets in a status the connection allows ("Start work only for status", e.g. Under Process) count; the others
    // are not marked seen, so they start once they move to that status.
    res.items = res.items.filter((i) => !trackers.workBlocked(t.conn, i));
    status.lastQuery = res.query || '';
    status.note = res.note || '';
    status.lastFound = res.items.length;
    status.lastError = '';
    if (cfg.baseline && cfg.onlyNew) {
      // First look after switching on / changing filters: what is already there is not "new".
      settings.markPolled(project.id, res.items.map((i) => i.id), { baselineDone: true });
      status.baselineCount = res.items.length;
      status.lastStarted = 0;
      return { baseline: res.items.length };
    }
    if (cfg.baseline) settings.markPolled(project.id, [], { baselineDone: true });
    const now = settings.polling(project.id);
    // Skip tickets polling already started, and (only while "Only new" is on) the ones that existed when it began.
    const seen = new Set([...now.seen, ...(now.onlyNew ? now.baselineIds || [] : [])]);
    const fresh = res.items.filter((i) => !seen.has(String(i.id)) && !deps.runs.findActiveForTicket(project.id, i.id));
    // Pipelines that stopped for clarification start again once the ticket has a new comment (the answer).
    const waiting = now.waiting || {};
    const replied = res.items.filter((i) => waiting[String(i.id)] && typeof i.commentCount === 'number'
      && i.commentCount > waiting[String(i.id)].comments && !deps.runs.findActiveForTicket(project.id, i.id));
    const started = [];
    for (const [listed, resumed] of [...fresh.map((x) => [x, false]), ...replied.map((x) => [x, true])]) {
      try {
        // The list has no history: add the ticket's trail (e.g. KD GetResponseData) so the agents get the full context.
        const ticket = await trackers.withTrail(t.conn, t.scope, listed);
        deps.createRun(project, t, ticket, cfg.action, { resumed });
        started.push(ticket.id);
      } catch (e) {
        status.lastError = `${listed.key}: ${e.message}`;
      }
    }
    if (replied.length) settings.clearWaiting(project.id, replied.map((x) => x.id));
    settings.markPolled(project.id, started);
    status.lastStarted = started.length;
    status.startedTotal += started.length;
    if (started.length) console.log(`Polling ${project.name}: ${started.length} new ticket(s) from ${t.conn.name}: ${fresh.map((x) => x.key).join(', ')}`);
    pump(project.id);
    return { started: started.length, found: res.items.length };
  } catch (e) {
    status.lastError = e.message;
    return { error: e.message };
  } finally {
    s.polling = false;
  }
}

/** Start a project's queued (pending) polling chats while fewer than its maxParallel are working. */
const pumping = new Set(), again = new Set();
async function pump(projectId) {
  if (!deps) return;
  if (!projectId) { for (const p of settings.projects()) pump(p.id); return; }
  if (pumping.has(projectId)) { again.add(projectId); return; }
  pumping.add(projectId);
  try {
    do {
      again.delete(projectId);
      for (;;) {
        const max = settings.polling(projectId).maxParallel;
        const list = pollRuns(projectId);
        const working = list.filter((r) => r.status === 'running').length;
        const next = list.filter((r) => r.status === 'pending' && !r.pollStarting).sort((a, b) => a.createdAt - b.createdAt)[0];
        if (!next || working >= max) break;
        next.pollStarting = true;
        try { await deps.runs.start(next); } catch (e) { deps.runs.markFailed?.(next, `Could not start: ${e.message}`); } finally { delete next.pollStarting; }
      }
    } while (again.has(projectId));
  } finally { pumping.delete(projectId); }
}

/** Called by runs whenever a chat's status changes: a finished polling chat frees a slot. */
function onRunStatus(run) {
  if (!isPollRun(run) || run.status === 'running') return;
  // TaskPilot / TaskArchitect stopped the pipeline to ask on the ticket: wait for a new comment there.
  const h = run.flow?.halt;
  if (h?.status === 'NEEDS_CLARIFICATION' && !run.waitRecorded && typeof run.source?.commentCount === 'number' && settings.getProject(run.projectId)) {
    run.waitRecorded = true;
    settings.markWaiting(run.projectId, run.source.id, run.source.commentCount + (run.flow.postedComments || 0));
  }
  setImmediate(() => pump(run.projectId));
}

function tick() {
  for (const p of settings.projects()) {
    const cfg = settings.polling(p.id);
    if (!cfg.enabled) continue;
    const s = st(p.id).status;
    if (s.lastPollAt && Date.now() - s.lastPollAt < cfg.intervalSec * 1000) continue;
    poll(p.id, 'timer');
  }
}

/** Status of one project's polling for the UI. */
function view(projectId) {
  const p = settings.getProject(projectId) || settings.projects()[0];
  if (!p) return { ...blank(), enabled: false, polling: false, working: 0, queued: 0, waitingForReply: 0, chats: [] };
  const s = st(p.id);
  const cfg = settings.polling(p.id);
  const list = pollRuns(p.id);
  return {
    ...s.status, projectId: p.id,
    enabled: cfg.enabled, intervalSec: cfg.intervalSec,
    nextPollAt: cfg.enabled ? (s.status.lastPollAt || Date.now()) + cfg.intervalSec * 1000 : null,
    polling: s.polling,
    working: list.filter((r) => r.status === 'running').length,
    waitingForReply: (cfg.waiting && Object.keys(cfg.waiting).length) || 0,
    queued: list.filter((r) => r.status === 'pending').length,
    chats: list.sort((a, b) => b.createdAt - a.createdAt).slice(0, 15).map((r) => ({ id: r.id, title: r.title, status: r.status, key: r.source?.key || '' })),
  };
}

function start(d) {
  deps = d;
  clearInterval(timer);
  timer = setInterval(tick, TICK_MS);
  timer.unref?.();
  setImmediate(() => { pump(); tick(); }); // continue the queues after a restart, then poll
}

/** After a project's settings changed: poll it soon (a new baseline or new filters should apply right away). */
function kick(projectId) { if (projectId) st(projectId).status.lastPollAt = null; setImmediate(tick); }

module.exports = { start, poll, pump, onRunStatus, view, kick };
