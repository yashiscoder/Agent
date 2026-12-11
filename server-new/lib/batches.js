// Ticket batches: several tickets started together, one chat (agent / agent team) per ticket.
// A small queue keeps at most `maxParallel` of a batch's chats working at once; the next one starts when one finishes.
// Stored in data/batches.json (ids and settings only, no ticket content or secrets).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const FILE = path.join(__dirname, '..', 'data', 'batches.json');
const MAX_TICKETS = 20;
const MAX_PARALLEL = 5;
const KEEP = 50; // remember the last 50 batches

let batches = [];
const TRANSIENT = new Set(['pumping', 'again']); // queue flags, never saved or sent
let runs = null; // lib/runs, injected by init() to avoid a require cycle

function load() {
  try { batches = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (!Array.isArray(batches)) batches = []; } catch { batches = []; }
}
function save() {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(batches.slice(0, KEEP), (k, v) => (TRANSIENT.has(k) ? undefined : v), 2));
  fs.renameSync(tmp, FILE);
}

const get = (id) => batches.find((b) => b.id === id) || null;

function create({ id, projectId, title, maxParallel, runIds, action, mode }) {
  const b = {
    id: id || crypto.randomBytes(6).toString('hex'), projectId, title: String(title || 'Ticket batch').slice(0, 120),
    maxParallel: Math.min(MAX_PARALLEL, Math.max(1, Number(maxParallel) || 2)),
    runIds: runIds.slice(0, MAX_TICKETS), action, mode, paused: false, createdAt: Date.now(),
  };
  batches.unshift(b);
  save();
  return b;
}

/** Progress counts from the chats themselves. */
function view(b) {
  const list = b.runIds.map((id) => runs.runs.get(id)).filter(Boolean);
  const count = (st) => list.filter((r) => st.includes(r.status)).length;
  const { pumping, again, ...pub } = b;
  return {
    ...pub, total: b.runIds.length,
    running: count(['running']), queued: count(['pending']), done: count(['completed']),
    waiting: count(['waiting']), failed: count(['failed', 'interrupted', 'stopped']), deleted: b.runIds.length - list.length,
  };
}
const list = () => batches.map(view);

/** Start queued chats of a batch while it has free slots. */
async function pump(b) {
  if (!b || b.paused || !runs) return;
  if (b.pumping) { b.again = true; return; } // a start is in progress; look again when it ends
  b.pumping = true;
  try {
    do {
      b.again = false;
      for (;;) {
        const chats = b.runIds.map((id) => runs.runs.get(id)).filter(Boolean);
        const busy = chats.filter((r) => r.status === 'running').length;
        const next = chats.find((r) => r.status === 'pending' && !r.batchStarting);
        if (!next || busy >= b.maxParallel || b.paused) break;
        next.batchStarting = true;
        try { await runs.start(next); } catch (e) { runs.markFailed?.(next, `Could not start: ${e.message}`); } finally { delete next.batchStarting; }
      }
    } while (b.again);
  } finally { b.pumping = false; }
}

/** Called by runs whenever a chat's status changes. */
function onRunStatus(run) {
  const id = run.source?.batchId;
  if (!id || run.status === 'running') return;
  const b = get(id);
  if (b) setImmediate(() => pump(b));
}

function setPaused(id, paused) {
  const b = get(id);
  if (!b) return null;
  b.paused = paused;
  save();
  if (!paused) pump(b);
  return b;
}

/** Pause the batch and stop its working chats. Queued chats stay pending (start them later with Resume). */
function stop(id) {
  const b = setPaused(id, true);
  if (!b) return null;
  for (const rid of b.runIds) { const r = runs.runs.get(rid); if (r && r.status === 'running') runs.stop(r); }
  return b;
}

function init(runsModule) {
  runs = runsModule;
  load();
  for (const b of batches) pump(b); // continue queues after a restart
}

module.exports = { init, create, get, list, view, pump, onRunStatus, setPaused, stop, MAX_TICKETS, MAX_PARALLEL };
