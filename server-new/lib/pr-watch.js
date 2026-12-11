// Pull request watcher, PER PROJECT: every PR the agent team opened (GitPilot → server) is followed until it is merged
// or closed. Each project has its own listener (interval, ticket status on merge / close, comments), set in the project's
// settings. Changes show in the chat and, when switched on, on the ticket (comment + status, e.g. "Done" after merge).
// Read-only API calls through the project's GitHub / GitLab connection; the watcher never merges, approves or closes.
// State: data/pr-watch.json (local; PR numbers, URLs and last-seen status only).
const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, '..', 'data', 'pr-watch.json');
const STATUS_RE = /^[\p{L}\p{N} _.\-()/]{0,60}$/u;
const DEFAULTS = () => ({ enabled: true, intervalSec: 120, mergedStatus: 'Done', closedStatus: '', comment: true, stopAfterDays: 30 });

let deps = null; // { settings, runs, trackers, pullRequests, emitTo(runId, event) }
let timer = null;
let data = { prs: [] }; // [{ id, projectId, runId, ticket:{ id, key, provider }, url, number, provider, connId, remote, head, base, state, review, checks, lastChecked, createdAt, events:[] }]
const lastPoll = new Map(); // projectId → ms
const busy = new Set();

function load() { try { data = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (!Array.isArray(data.prs)) data = { prs: [] }; } catch { data = { prs: [] }; } }
function save() {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, FILE);
}

/** Validate a project's watcher settings (from the project dialog). */
function normalize(b, cur = DEFAULTS()) {
  const x = { ...DEFAULTS(), ...(cur || {}) };
  const v = b && typeof b === 'object' ? b : {};
  if (typeof v.enabled === 'boolean') x.enabled = v.enabled;
  if (typeof v.comment === 'boolean') x.comment = v.comment;
  if (v.intervalSec !== undefined) {
    const n = Math.round(Number(v.intervalSec));
    if (!Number.isFinite(n) || n < 30 || n > 3600) throw Object.assign(new Error('PR watcher: check every 30 to 3600 seconds'), { status: 400 });
    x.intervalSec = n;
  }
  if (v.stopAfterDays !== undefined) x.stopAfterDays = Math.max(1, Math.min(365, Math.round(Number(v.stopAfterDays) || 30)));
  for (const k of ['mergedStatus', 'closedStatus']) {
    if (v[k] === undefined) continue;
    const s = String(v[k] || '').trim();
    if (!STATUS_RE.test(s)) throw Object.assign(new Error(`PR watcher: status "${s.slice(0, 40)}" has characters that are not allowed`), { status: 400 });
    x[k] = s;
  }
  return x;
}

/** Start following a PR the server opened for a chat. */
function track(run, pr, { connId, remote, head, base }) {
  if (!pr?.number || !pr.url) return;
  const existing = data.prs.find((x) => x.url === pr.url);
  if (existing) { existing.runId = run.id; save(); return; }
  data.prs.push({
    id: `${run.projectId}:${pr.number}:${Date.now().toString(36)}`, projectId: run.projectId, runId: run.id,
    ticket: run.source?.type === 'ticket' ? { id: run.source.id, key: run.source.key || '', provider: run.source.provider } : null,
    url: pr.url, number: pr.number, provider: pr.provider, connId, remote, head, base, title: String(run.title || '').slice(0, 120),
    state: 'open', review: 'pending', checks: '', lastChecked: 0, createdAt: Date.now(), events: [],
  });
  save();
}

const say = (pr, text, level = 'info') => {
  pr.events.push({ at: Date.now(), text });
  if (pr.events.length > 30) pr.events.splice(0, pr.events.length - 30);
  try { deps.emitTo(pr.runId, { kind: 'flow_note', level, text }); } catch { /* chat gone */ }
};

/** Check one project's open PRs now. */
async function check(projectId) {
  if (!deps || busy.has(projectId)) return;
  const p = deps.settings.getProject(projectId);
  if (!p) return;
  const cfg = normalize({}, p.prWatch);
  busy.add(projectId);
  lastPoll.set(projectId, Date.now());
  try {
    for (const pr of data.prs.filter((x) => x.projectId === projectId && x.state === 'open')) {
      if (Date.now() - pr.createdAt > cfg.stopAfterDays * 86400000) { pr.state = 'expired'; say(pr, `👁 Stopped watching PR #${pr.number} after ${cfg.stopAfterDays} days.`); continue; }
      const conn = deps.settings.getConnection(pr.connId);
      if (!conn) { pr.lastError = 'the connection was deleted'; continue; }
      let s;
      try { s = await deps.pullRequests.prStatus({ conn, remoteUrl: pr.remote, number: pr.number }); pr.lastError = ''; }
      catch (e) { pr.lastError = String(e.message || e).slice(0, 200); continue; }
      pr.lastChecked = Date.now();
      const was = { state: pr.state, review: pr.review, checks: pr.checks };
      Object.assign(pr, { state: s.state, review: s.review, checks: s.checks, draft: s.draft });
      const changes = [];
      if (s.state !== was.state) changes.push(s.state === 'merged' ? `✅ PR #${pr.number} was merged into ${pr.base}` : s.state === 'closed' ? `⛔ PR #${pr.number} was closed without merging` : `PR #${pr.number} is ${s.state}`);
      if (s.review !== was.review && s.review !== 'pending') changes.push(s.review === 'approved' ? `👍 PR #${pr.number} was approved` : `✋ Changes were requested on PR #${pr.number}`);
      if (s.checks !== was.checks && s.checks && s.checks !== 'pending') changes.push(s.checks === 'passing' ? `🟢 Checks pass on PR #${pr.number}` : `🔴 Checks fail on PR #${pr.number}`);
      if (!changes.length) continue;
      for (const c of changes) say(pr, c, /closed|fail|Changes/.test(c) ? 'gate' : 'ok');
      await toTicket(p, pr, cfg, changes, s);
    }
  } finally {
    busy.delete(projectId);
    save();
  }
}

/** Comment on the ticket and move it (merged → e.g. Done), when the project's ticket settings allow it. */
async function toTicket(p, pr, cfg, changes, s) {
  if (!pr.ticket) return;
  const t = deps.settings.trackerOf(p);
  if (!t || t.conn.provider !== pr.ticket.provider) return;
  const ticketCfg = deps.settings.polling(p.id);
  const status = s.state === 'merged' ? cfg.mergedStatus : s.state === 'closed' ? cfg.closedStatus : '';
  if (status && ticketCfg.updateStatus) {
    try { const r = await deps.trackers.transition(t.conn, t.scope, pr.ticket.id, status); say(pr, r.changed ? `🔁 ${pr.ticket.key}: ${r.from} → ${r.to}` : `🔁 ${pr.ticket.key} is already "${r.to}"`, 'ok'); }
    catch (e) { say(pr, `🔁 Could not move ${pr.ticket.key} to "${status}": ${e.message}`, 'gate'); }
  }
  if (cfg.comment && ticketCfg.postComments) {
    const text = `### 🔀 Pull request update\n${changes.map((c) => `- ${c.replace(/^\S+\s/, '')}`).join('\n')}\n\n[#${pr.number}](${pr.url})${status && ticketCfg.updateStatus ? `\n\n**Status:** ${status}` : ''}\n\n_— AGENTOVIX PR watcher_`;
    try { await deps.trackers.addComment(t.conn, t.scope, pr.ticket.id, text); } catch (e) { say(pr, `💬 Could not comment on ${pr.ticket.key}: ${e.message}`, 'err'); }
  }
}

function tick() {
  if (!deps) return;
  for (const p of deps.settings.projects()) {
    const cfg = normalize({}, p.prWatch);
    if (!cfg.enabled || !data.prs.some((x) => x.projectId === p.id && x.state === 'open')) continue;
    if (Date.now() - (lastPoll.get(p.id) || 0) < cfg.intervalSec * 1000) continue;
    check(p.id).catch(() => {});
  }
}

/** For the UI: one project's watched PRs and its listener status. */
function view(projectId) {
  const p = deps?.settings.getProject(projectId);
  const cfg = normalize({}, p?.prWatch);
  return {
    projectId, ...cfg, lastPollAt: lastPoll.get(projectId) || null, nextPollAt: cfg.enabled ? (lastPoll.get(projectId) || Date.now()) + cfg.intervalSec * 1000 : null,
    prs: data.prs.filter((x) => x.projectId === projectId).sort((a, b) => b.createdAt - a.createdAt).slice(0, 50)
      .map(({ connId, remote, ...x }) => ({ ...x, events: x.events.slice(-5) })),
  };
}

function start(d) {
  deps = d;
  load();
  clearInterval(timer);
  timer = setInterval(tick, 10000);
  timer.unref?.();
}

const dropProject = (projectId) => { data.prs = data.prs.filter((x) => x.projectId !== projectId); save(); };

module.exports = { start, track, check, view, normalize, dropProject, DEFAULTS };
