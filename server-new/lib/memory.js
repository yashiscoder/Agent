// Agent memory: lessons each agent learns per project, so it gets better with every chat.
//
// Stored in data/memory/<projectId>.json as { version: 1, agents: { <agentKey>: [note] } }.
// agentKey = a built-in agent (planner, developer, integrator, tester, reviewer, security) or a custom agent id (ca_…).
// note = { id, text, source: 'agent' | 'user' | 'check', from?, pinned, seen, uses, runId, createdAt, updatedAt, usedAt }
// source 'check': written when a Tester/Reviewer sent work back, into the memory of the agents that wrote the code.
//
// How an agent learns: its prompt asks it to end with a ```memory block of 1-3 short, general lessons. When the
// stage finishes, the lessons are cleaned (secrets and personal data masked), merged with similar lessons it already
// has ("seen" goes up: a confirmed lesson), and the weakest unpinned lessons are dropped when the list is full.
// How it remembers: the best lessons (pinned first, then confirmed, then recent) go into its next prompt.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const secure = require('./secure-store');

const DIR = path.join(secure.DATA_DIR, 'memory');
const LIMITS = { text: 300, perAgent: 60, perStage: 3, inPrompt: 20, promptChars: 4000 };
const BUILTIN = ['planner', 'developer', 'integrator', 'tester', 'reviewer', 'security'];
// Built-in agents, the user's own agents (ca_…) and the agent team from the framework (fw_agent-<name>).
const KEY_RE = /^(planner|developer|integrator|tester|reviewer|security|ca_[a-f0-9]{6,16}|fw_agent-[a-z0-9][a-z0-9-]{0,60})$/;
const PROJECT_RE = /^[\w-]{1,64}$/;
const NOTE_RE = /^m_[a-f0-9]{8,16}$/;
const httpError = (status, message) => Object.assign(new Error(message), { status });

const cache = new Map(); // projectId → data

const fileOf = (projectId) => {
  if (!PROJECT_RE.test(String(projectId))) throw httpError(400, 'Bad project id');
  return path.join(DIR, `${projectId}.json`);
};
function load(projectId) {
  if (cache.has(projectId)) return cache.get(projectId);
  let data = { version: 1, agents: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(fileOf(projectId), 'utf8'));
    if (raw && typeof raw.agents === 'object') data = { version: 1, agents: {} , ...raw };
  } catch (e) {
    if (e.code !== 'ENOENT' && e.status !== 400) console.error(`Agent memory of project ${projectId} could not be read: ${e.message}`);
  }
  for (const k of Object.keys(data.agents)) if (!KEY_RE.test(k) || !Array.isArray(data.agents[k])) delete data.agents[k];
  cache.set(projectId, data);
  return data;
}
function save(projectId) {
  fs.mkdirSync(DIR, { recursive: true });
  secure.writeFileAtomic(fileOf(projectId), JSON.stringify(cache.get(projectId), null, 2));
}

/** Mask what must never be remembered: emails, phone numbers, tokens/keys, "password=…" values. */
function redact(text) {
  return String(text)
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]')
    .replace(/\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)(\s*[:=]\s*)\S+/gi, '$1$2[secret]')
    .replace(/\b(sk-[\w-]{10,}|gh[pousr]_[\w]{10,}|xox[abprs]-[\w-]{6,}|AKIA[0-9A-Z]{12,}|ATATT[\w-]{10,}|eyJ[\w-]{10,}\.[\w-]{5,}\.[\w-]{5,})/g, '[secret]')
    .replace(/(?<![\w/.\\-])[A-Za-z0-9+=_-]{32,}(?![\w/.\\-])/g, '[secret]')
    .replace(/(?<!\d)\+?\d{1,3}[\s.-]?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?!\d)/g, '[phone]');
}
const clean = (text) => redact(String(text ?? '').replace(/\s+/g, ' ').trim()).slice(0, LIMITS.text).trim();

const words = (t) => new Set(String(t).toLowerCase().match(/[a-z0-9]{3,}/g) || []);
function similar(a, b) {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return a.toLowerCase() === b.toLowerCase();
  let both = 0;
  for (const w of A) if (B.has(w)) both++;
  return both / (A.size + B.size - both) >= 0.6;
}
const newId = () => `m_${crypto.randomBytes(5).toString('hex')}`;

function checkKey(key) { if (!KEY_RE.test(String(key))) throw httpError(400, 'Unknown agent'); }
const notesOf = (data, key) => (data.agents[key] ||= []);

/** Rank for the prompt and for eviction: pinned first, then confirmed (seen), then recently confirmed/used. */
const score = (n) => (n.pinned ? 1e15 : 0) + (n.seen || 1) * 1e12 + Math.max(n.updatedAt || 0, n.usedAt || 0);
function trim(list) {
  if (list.length <= LIMITS.perAgent) return;
  const drop = list.filter((n) => !n.pinned).sort((a, b) => score(a) - score(b)).slice(0, list.length - LIMITS.perAgent);
  for (const n of drop) list.splice(list.indexOf(n), 1);
}

/** Add a lesson (or confirm a similar one). Returns { note, added }. */
function addNote(projectId, key, text, { source = 'user', runId = null, from = '' } = {}) {
  checkKey(key);
  const t = clean(text);
  if (t.length < 8) throw httpError(400, 'Write the lesson (at least a few words)');
  const data = load(projectId);
  const list = notesOf(data, key);
  const now = Date.now();
  const same = list.find((n) => similar(n.text, t));
  if (same) {
    same.seen = (same.seen || 1) + 1;
    same.updatedAt = now;
    if (source === 'user' && same.source !== 'user') { same.text = t; same.source = 'user'; }
    return { note: same, added: false };
  }
  const note = { id: newId(), text: t, source, pinned: false, seen: 1, uses: 0, runId, createdAt: now, updatedAt: now, usedAt: 0, ...(from ? { from: String(from).slice(0, 60) } : {}) };
  list.push(note);
  trim(list);
  return { note, added: true };
}

// ---------- used by the flow engine ----------
/** The lessons an agent gets in its prompt (best first, within the size budget). Marks them as used. */
function recall(projectId, key) {
  if (!projectId || !KEY_RE.test(String(key))) return [];
  const data = load(projectId);
  const list = [...(data.agents[key] || [])].sort((a, b) => score(b) - score(a));
  const out = [];
  let chars = 0;
  for (const n of list) {
    if (out.length >= LIMITS.inPrompt || chars + n.text.length > LIMITS.promptChars) break;
    out.push(n);
    chars += n.text.length;
  }
  if (out.length) {
    const now = Date.now();
    for (const n of out) { n.uses = (n.uses || 0) + 1; n.usedAt = now; }
    save(projectId);
  }
  return out;
}

/** Store the lessons an agent wrote at the end of a stage. Returns { added, confirmed }. */
function learn(projectId, key, lessons, runId, { source = 'agent', from = '' } = {}) {
  if (!projectId || !KEY_RE.test(String(key)) || !lessons?.length) return { added: 0, confirmed: 0 };
  let added = 0, confirmed = 0;
  for (const l of lessons.slice(0, LIMITS.perStage)) {
    try {
      const r = addNote(projectId, key, l, { source, runId, from });
      if (r.added) added++; else confirmed++;
    } catch { /* too short: skip */ }
  }
  if (added || confirmed) save(projectId);
  return { added, confirmed };
}

/** The lessons in the agent's last ```memory block (one per line; list markers removed). */
function parseLessons(text) {
  const blocks = [...String(text || '').matchAll(/```memory[^\n]*\n([\s\S]*?)```/gi)];
  if (!blocks.length) return [];
  return blocks.at(-1)[1].split('\n')
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
    .filter((l) => l.length >= 8 && !/^(none|n\/a|nothing( new)?)\.?$/i.test(l))
    .slice(0, LIMITS.perStage);
}
const stripLessons = (text) => String(text || '').replace(/```memory[^\n]*\n[\s\S]*?```/gi, '').trim();

/** The "## Your memory" block of an agent's prompt, plus the rule for writing new lessons. */
function promptBlock(notes, agentName) {
  const have = notes?.length
    ? ['## Your memory for this project',
      `Lessons you (${agentName}) learned in earlier chats of THIS project. Apply them; they reflect what worked and what went wrong before. The user's story and the verifiers' feedback still win if they disagree.`,
      ...notes.map((n) => `- ${n.text}${n.pinned ? ' (pinned by the user)' : (n.seen || 1) > 1 ? ` (confirmed ${n.seen}×)` : ''}`)]
    : ['## Your memory for this project', 'You have no lessons for this project yet.'];
  return [...have, '',
    'Learning: if this task taught you something that will make you better at this kind of work in THIS project next time ' +
    '(a convention, a command that works, where something lives, a pitfall, how to apply one of your skills here, or what the verifiers sent back and how to avoid it), ' +
    'add a fenced ```memory block with 1 to 3 lessons, one per line, each under 200 characters and general (not about this one story). ' +
    'Never put secrets, credentials, customer data or personal data in it. Put it before your Handoff section (checkers: before the final verdict line). ' +
    'Leave it out when you learned nothing new or it would repeat a lesson above.'].join('\n');
}

// ---------- used by the API (the Memory page) ----------
function view(projectId) {
  const data = load(projectId);
  const agents = {};
  for (const [k, list] of Object.entries(data.agents)) if (list.length) agents[k] = [...list].sort((a, b) => score(b) - score(a));
  return { projectId, agents, limits: LIMITS };
}
function add(projectId, key, text) { const r = addNote(projectId, key, text, { source: 'user' }); save(projectId); return r.note; }
function update(projectId, key, noteId, body) {
  checkKey(key);
  if (!NOTE_RE.test(String(noteId))) throw httpError(400, 'Bad lesson id');
  const n = (load(projectId).agents[key] || []).find((x) => x.id === noteId);
  if (!n) throw httpError(404, 'Lesson not found');
  if (body?.text !== undefined) {
    const t = clean(body.text);
    if (t.length < 8) throw httpError(400, 'Write the lesson (at least a few words)');
    n.text = t; n.source = 'user';
  }
  if (body?.pinned !== undefined) n.pinned = body.pinned === true;
  n.updatedAt = Date.now();
  save(projectId);
  return n;
}
function remove(projectId, key, noteId) {
  checkKey(key);
  const data = load(projectId);
  const list = data.agents[key] || [];
  const i = list.findIndex((x) => x.id === noteId);
  if (i < 0) throw httpError(404, 'Lesson not found');
  list.splice(i, 1);
  save(projectId);
}
function clear(projectId, key) {
  checkKey(key);
  const data = load(projectId);
  delete data.agents[key];
  save(projectId);
}
/** A project was deleted: forget its memory. */
function dropProject(projectId) {
  cache.delete(projectId);
  try { fs.rmSync(fileOf(projectId), { force: true }); } catch { /* best effort */ }
}
/** A custom agent was deleted: forget its memory in every project. */
function dropAgent(key) {
  if (!KEY_RE.test(String(key))) return;
  let files = [];
  try { files = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')); } catch { return; }
  for (const f of files) {
    const pid = f.slice(0, -5);
    if (!PROJECT_RE.test(pid)) continue;
    const data = load(pid);
    if (data.agents[key]) { delete data.agents[key]; save(pid); }
  }
}
/** Lesson count per agent key, for one project (agent cards, the Memory page list). */
function counts(projectId) {
  const out = {};
  for (const [k, list] of Object.entries(load(projectId).agents)) if (list.length) out[k] = list.length;
  return out;
}

module.exports = { LIMITS, BUILTIN, KEY_RE, redact, recall, learn, parseLessons, stripLessons, promptBlock, view, add, update, remove, clear, dropProject, dropAgent, counts };
