// Usage telemetry: one record per Claude turn (and per suggestion / decision / optimizer call), kept LOCALLY in
// data/telemetry/<YYYY-MM>.jsonl (owner-only folder, never in a project repo, no prompts or code, only numbers and names).
// The Usage page reports it per user, project, chat, agent, model, workflow, source, tool and day, with every
// parameter: turns, input / output / cache tokens, cache hit rate, cost, agent time, tool calls, files changed, errors.
//
// "User": who started the chat. Chats started in this app are the server's Windows user; chats from ticket polling or
// a webhook are "polling" / "webhook" (the ticket key is recorded, not the people on the ticket).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DIR = path.join(__dirname, '..', 'data', 'telemetry');
const LOCAL_USER = (() => { try { return os.userInfo().username || 'local'; } catch { return 'local'; } })();
let ready = false;

function ensure() {
  if (ready) return;
  fs.mkdirSync(DIR, { recursive: true });
  try { require('./secure-store').restrictDir(DIR); } catch { /* best effort */ }
  ready = true;
}
const fileFor = (t) => path.join(DIR, `${new Date(t).toISOString().slice(0, 7)}.jsonl`);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** Who a chat belongs to (see the header). */
function userOf(run) {
  const via = run?.source?.via || run?.source?.type;
  if (via === 'polling') return 'polling';
  if (via === 'webhook') return 'webhook';
  if (via === 'batch') return `${LOCAL_USER} (batch)`;
  return run?.startedBy || LOCAL_USER;
}

/** Append one record. Never throws. */
function record(e) {
  try {
    ensure();
    const u = e.usage || {};
    const rec = {
      at: e.at || Date.now(), kind: e.kind || 'turn', user: e.user || LOCAL_USER, projectId: e.projectId || null, project: e.project || '',
      chatId: e.chatId || null, chat: String(e.chat || '').slice(0, 120), ticket: e.ticket || '', source: e.source || '',
      workflowId: e.workflowId || '', workflow: e.workflow || '', stage: e.stage || '', agent: e.agent || '', agentName: e.agentName || '',
      model: e.model || 'default', effort: e.effort || '', permission: e.permission || '', mode: e.mode || '', action: e.action || '',
      input: num(u.input), output: num(u.output), cacheRead: num(u.cacheRead), cacheWrite: num(u.cacheWrite),
      costUsd: num(e.costUsd), ms: num(e.ms), apiMs: num(e.apiMs), turns: e.kind === 'estimate' ? 0 : num(e.turns) || 1,
      humanHours: e.humanHours === undefined ? undefined : num(e.humanHours), basis: e.basis ? String(e.basis).slice(0, 300) : undefined, aiMs: e.aiMs === undefined ? undefined : num(e.aiMs),
      tools: e.tools && typeof e.tools === 'object' ? e.tools : {}, files: num(e.files), add: num(e.add), del: num(e.del),
      ok: e.ok !== false, error: e.ok === false ? String(e.error || '').slice(0, 200) : '', verdict: e.verdict || '', loop: num(e.loop), attempt: num(e.attempt) || 1,
    };
    fs.appendFileSync(fileFor(rec.at), `${JSON.stringify(rec)}\n`);
  } catch { /* telemetry must never break a chat */ }
}

/** Records between from and to (ms), filtered. */
function read({ from = 0, to = Date.now(), projectId = '', user = '', chatId = '' } = {}) {
  ensure();
  const out = [];
  let files = [];
  try { files = fs.readdirSync(DIR).filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort(); } catch { return out; }
  const fromMonth = new Date(from || 0).toISOString().slice(0, 7);
  for (const f of files) {
    if (f.slice(0, 7) < fromMonth) continue;
    for (const line of fs.readFileSync(path.join(DIR, f), 'utf8').split('\n')) {
      if (!line) continue;
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (r.at < from || r.at > to) continue;
      if (projectId && r.projectId !== projectId) continue;
      if (user && r.user !== user) continue;
      if (chatId && r.chatId !== chatId) continue;
      out.push(r);
    }
  }
  return out;
}

const blank = () => ({ humanHours: 0, estAiMs: 0, estimates: 0, records: 0, turns: 0, chats: new Set(), input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, ms: 0, apiMs: 0, toolCalls: 0, files: 0, add: 0, del: 0, errors: 0, fixLoops: 0, first: null, last: null, models: {} });
function add(g, r) {
  if (r.kind === 'estimate') { g.humanHours += num(r.humanHours); g.estAiMs += num(r.aiMs); g.estimates++; if (r.chatId) g.chats.add(r.chatId); return; }
  g.records++; g.turns += r.turns ?? 1; if (r.chatId) g.chats.add(r.chatId);
  g.input += r.input; g.output += r.output; g.cacheRead += r.cacheRead; g.cacheWrite += r.cacheWrite; g.costUsd += r.costUsd;
  g.ms += r.ms; g.apiMs += r.apiMs || 0; g.files += r.files; g.add += r.add; g.del += r.del; if (!r.ok) g.errors++;
  g.toolCalls += Object.values(r.tools || {}).reduce((n, v) => n + num(v), 0);
  if (r.loop) g.fixLoops = Math.max(g.fixLoops, r.loop);
  g.first = g.first === null ? r.at : Math.min(g.first, r.at); g.last = g.last === null ? r.at : Math.max(g.last, r.at);
  g.models[r.model] = (g.models[r.model] || 0) + r.costUsd;
}
function done(key, g, label) {
  const tokens = g.input + g.output + g.cacheRead + g.cacheWrite;
  const read = g.input + g.cacheRead + g.cacheWrite;
  return { key, label: label || key, records: g.records, turns: g.turns, chats: g.chats.size, input: g.input, output: g.output, cacheRead: g.cacheRead, cacheWrite: g.cacheWrite,
    tokens, cacheHitPct: read ? Math.round((g.cacheRead / read) * 100) : 0, costUsd: Math.round(g.costUsd * 10000) / 10000,
    avgCostPerChat: g.chats.size ? Math.round((g.costUsd / g.chats.size) * 10000) / 10000 : 0, minutes: Math.round((g.ms / 60000) * 10) / 10,
    toolCalls: g.toolCalls, files: g.files, add: g.add, del: g.del, errors: g.errors, fixLoops: g.fixLoops, first: g.first, last: g.last,
    humanHours: Math.round(g.humanHours * 100) / 100, aiMinutesEstimated: Math.round((g.estAiMs / 60000) * 10) / 10, estimates: g.estimates,
    topModel: Object.entries(g.models).sort((a, b) => b[1] - a[1])[0]?.[0] || '' };
}

/** The full report: totals and every breakdown. */
function report(filter = {}) {
  const rows = read(filter);
  const total = blank();
  const by = { user: new Map(), project: new Map(), chat: new Map(), agent: new Map(), model: new Map(), workflow: new Map(), source: new Map(), kind: new Map(), day: new Map() };
  const labels = { project: {}, chat: {}, agent: {}, workflow: {} };
  const tools = {};
  const put = (m, k, r) => { if (!m.has(k)) m.set(k, blank()); add(m.get(k), r); };
  for (const r of rows) {
    add(total, r);
    put(by.user, r.user || '?', r);
    put(by.project, r.projectId || '(none)', r); labels.project[r.projectId || '(none)'] = r.project || '(no project)';
    if (r.chatId) { put(by.chat, r.chatId, r); labels.chat[r.chatId] = `${r.ticket ? `${r.ticket} · ` : ''}${r.chat || r.chatId}`; }
    put(by.agent, r.agent || 'claude', r); labels.agent[r.agent || 'claude'] = r.agentName || r.agent || 'Claude';
    put(by.model, r.model || 'default', r);
    if (r.workflowId) { put(by.workflow, r.workflowId, r); labels.workflow[r.workflowId] = r.workflow || r.workflowId; }
    put(by.source, r.source || 'ui', r);
    put(by.kind, r.kind || 'turn', r);
    put(by.day, new Date(r.at).toISOString().slice(0, 10), r);
    for (const [t, n] of Object.entries(r.tools || {})) tools[t] = (tools[t] || 0) + num(n);
  }
  const list = (m, lab = {}) => [...m.entries()].map(([k, g]) => done(k, g, lab[k])).sort((a, b) => b.costUsd - a.costUsd);
  return {
    filter: { ...filter }, records: rows.length, total: done('total', total, 'Total'),
    byUser: list(by.user), byProject: list(by.project, labels.project), byChat: list(by.chat, labels.chat).slice(0, 200), byAgent: list(by.agent, labels.agent),
    byModel: list(by.model), byWorkflow: list(by.workflow, labels.workflow), bySource: list(by.source), byKind: list(by.kind),
    byDay: list(by.day).sort((a, b) => a.key.localeCompare(b.key)),
    byTool: Object.entries(tools).map(([tool, calls]) => ({ tool, calls })).sort((a, b) => b.calls - a.calls),
    users: [...by.user.keys()].sort(),
  };
}

/** CSV of the raw records (for spreadsheets). */
function csv(filter = {}) {
  const cols = ['at', 'kind', 'user', 'project', 'chatId', 'chat', 'ticket', 'source', 'workflow', 'stage', 'agentName', 'model', 'effort', 'permission', 'input', 'output', 'cacheRead', 'cacheWrite', 'costUsd', 'ms', 'turns', 'toolCalls', 'files', 'add', 'del', 'ok', 'verdict', 'loop', 'attempt', 'error'];
  const q = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const lines = [cols.join(',')];
  for (const r of read(filter)) {
    const row = { ...r, at: new Date(r.at).toISOString(), toolCalls: Object.values(r.tools || {}).reduce((n, v) => n + num(v), 0) };
    lines.push(cols.map((c) => q(row[c])).join(','));
  }
  return lines.join('\n');
}

/** First start with telemetry: import what the saved chats already know (one record per agent step). */
function backfill(runs) {
  ensure();
  try { if (fs.readdirSync(DIR).some((f) => f.endsWith('.jsonl'))) return 0; } catch { return 0; }
  let n = 0;
  for (const run of runs) {
    const base = { kind: 'import', user: userOf(run), projectId: run.projectId, project: run.projectName || '', chatId: run.id, chat: run.title, ticket: run.source?.key || '', source: run.source?.via || run.source?.type || 'ui',
      workflowId: run.flow?.workflow?.id || '', workflow: run.flow?.workflow?.name || '', mode: run.mode, action: run.action };
    const stages = run.flow?.stages || [];
    if (stages.length) {
      for (const s of stages) {
        record({ ...base, at: s.endedAt || s.startedAt || run.createdAt, stage: s.id, agent: s.agent, agentName: s.name, model: s.model || run.model || 'default', usage: s.usage, costUsd: s.costUsd,
          ms: s.endedAt && s.startedAt ? s.endedAt - s.startedAt : 0, files: (s.files || []).length, ok: s.status !== 'failed', verdict: s.verdict || '', attempt: s.attempt });
        n++;
      }
    } else if (run.costUsd || run.usage?.input) {
      record({ ...base, at: run.updatedAt || run.createdAt, model: run.model || 'default', usage: run.usage, costUsd: run.costUsd, ms: run.activeMs || 0, turns: run.turns || 1 });
      n++;
    }
  }
  return n;
}

module.exports = { record, read, report, csv, backfill, userOf, LOCAL_USER, DIR };
