// AGENTOVIX: front-end (no framework, no build step).
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

const PERM_HINTS = {
  plan: 'Claude only reads the code and proposes a plan. Nothing is changed.',
  default: 'Claude asks before risky actions. Chats run in the background and cannot ask, so those actions are refused.',
  acceptEdits: "Claude edits files without asking. Shell commands not allowed in the repo's .claude/settings.json are refused.",
  bypassPermissions: 'DANGER: Claude can run any command without asking. Use only in a sandbox or a throwaway branch.',
  turbo: 'DANGER: Full access plus autopilot. Approval pauses are skipped (deployments that ask first still wait), questions are answered with Claude\'s best choice, and a failed agent is retried once.',
};
/** Plain-words name of a permission mode (the value sent to the server stays Claude Code's name). */
const permLabel = (m, short = false) => state.cfg?.permissionInfo?.[m]?.[short ? 'short' : 'label'] || m || '';
const DANGER_MODES = ['bypassPermissions', 'turbo'];

// liveTurn: stageKey ('main' or stage id) -> Map(messageId -> usage) for turns still running
// Browser storage only remembers the selected project; it may be unavailable (private window), so never rely on it.
const LS = {
  get: (k) => { try { return localStorage.getItem(k) || ''; } catch { return ''; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
};
const state = { cfg: null, runs: [], currentId: null, es: null, liveTurn: new Map(), toolNames: new Map(),
  stageInfo: new Map(), stageFilter: null, statusFilter: '', tickets: [], ticketPage: 1, dialogTicket: null, timer: null,
  projectFilter: LS.get('cc.project'), editingProject: null, editingConn: null, scopeCache: {}, ticketCursors: [null], ticketNext: null,
  // v2 run view: last rendered event seq (dedupe on reconnect), unread lines per agent, turn -> stage, patch cache
  lastSeq: -1, unread: new Map(), turnStage: new Map(), patchCache: new Map(), openedAt: 0, replyPinned: false,
  changesScope: 'chat', diffCtrl: null };
// Session storage: per-run agent filter. May be unavailable, so every access is guarded.
const SS = {
  get: (k) => { try { return sessionStorage.getItem(k) || ''; } catch { return ''; } },
  set: (k, v) => { try { if (v) sessionStorage.setItem(k, v); else sessionStorage.removeItem(k); } catch { /* ignore */ } },
};

// ---------- utils ----------
async function api(url, opts = {}) {
  let res;
  try { res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts }); }
  catch { throw Object.assign(new Error('Cannot reach the AGENTOVIX server. Is it still running?'), { status: 0 }); }
  const text = await res.text().catch(() => '');
  let body = {};
  try { body = text ? JSON.parse(text) : {}; } catch { body = { error: text.slice(0, 200) }; }
  if (!res.ok) throw Object.assign(new Error(body.error || `${res.status} ${res.statusText}`), { status: res.status });
  return body;
}
const post = (url, body) => api(url, { method: 'POST', body: JSON.stringify(body || {}) });

function toast(msg, isErr = false) {
  const box = $('#toasts');
  // the same message twice in a row (e.g. a flaky connection) shows once
  if ([...box.children].some((c) => c.dataset.msg === String(msg))) return;
  const t = document.createElement('div');
  t.className = `toast${isErr ? ' err' : ''}`;
  t.dataset.msg = String(msg);
  t.setAttribute('role', isErr ? 'alert' : 'status');
  t.textContent = msg;
  t.onclick = () => t.remove();
  box.appendChild(t);
  while (box.children.length > 4) box.firstChild.remove();
  setTimeout(() => t.remove(), isErr ? 7000 : 3500);
}
const fail = (e) => toast(e.message || String(e), true);

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtNum = (n) => (n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e4 ? (n / 1e3).toFixed(1) + 'k' : String(n || 0));
const fmtFull = (n) => (n || 0).toLocaleString();
const fmtCost = (c) => `$${(c || 0).toFixed(c >= 10 ? 2 : 4)}`;
const fmtTime = (ts) => new Date(ts).toLocaleTimeString();
const fmtAgo = (ts) => {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(ts).toLocaleDateString();
};
const fmtDur = (ms) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};
const totalTokens = (u = {}) => (u.input || 0) + (u.output || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);

/** Tiny, safe markdown: everything is escaped first; only http(s) links are allowed. */
function md(src) {
  const out = [];
  const parts = String(src).split(/```[^\n]*\n?/);
  parts.forEach((part, i) => {
    if (i % 2) { out.push(`<pre>${esc(part.replace(/\n$/, ''))}</pre>`); return; }
    const lines = part.split('\n');
    let list = null, table = [];
    const flushList = () => { if (list) { out.push(`<${list.tag}>${list.items.join('')}</${list.tag}>`); list = null; } };
    const flushTable = () => {
      if (!table.length) return;
      const rows = table.filter((r) => !/^\s*\|?\s*:?-{2,}/.test(r));
      out.push('<table>' + rows.map((r, ri) => '<tr>' + r.replace(/^\s*\||\|\s*$/g, '').split('|')
        .map((c) => `<${ri ? 'td' : 'th'}>${inline(c.trim())}</${ri ? 'td' : 'th'}>`).join('') + '</tr>').join('') + '</table>');
      table = [];
    };
    for (const line of lines) {
      if (/^\s*\|.*\|\s*$/.test(line)) { flushList(); table.push(line); continue; }
      flushTable();
      let m;
      if ((m = line.match(/^(#{1,4})\s+(.*)/))) { flushList(); out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); }
      else if ((m = line.match(/^\s*[-*]\s+(.*)/))) { if (list?.tag !== 'ul') { flushList(); list = { tag: 'ul', items: [] }; } list.items.push(`<li>${inline(m[1])}</li>`); }
      else if ((m = line.match(/^\s*\d+[.)]\s+(.*)/))) { if (list?.tag !== 'ol') { flushList(); list = { tag: 'ol', items: [] }; } list.items.push(`<li>${inline(m[1])}</li>`); }
      else if (line.trim()) { flushList(); out.push(`<p>${inline(line)}</p>`); }
      else flushList();
    }
    flushList(); flushTable();
  });
  return out.join('');
}
function inline(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
}

function fillPermSelects() {
  for (const sel of $$('.perm-select')) {
    if (sel.options.length) continue;
    for (const m of state.cfg.permissionModes) { const o = new Option(permLabel(m), m); o.title = PERM_HINTS[m] || ''; sel.add(o); }
    sel.addEventListener('change', () => sel.classList.toggle('perm-danger', DANGER_MODES.includes(sel.value)));
  }
}
// ---------- projects ----------
const projects = () => state.cfg?.projects || [];
const projectById = (id) => projects().find((p) => p.id === id) || null;
const currentProject = () => projectById(state.projectFilter); // the one project (null only before it exists)
const inScope = (r) => !state.projectFilter || r.projectId === state.projectFilter;
const scopedRuns = () => state.runs.filter(inScope);
/** The webhook URL holds a secret token: the server reveals it for one project only when asked. */
async function webhookUrlOf(p) {
  const { path } = await post(`/api/projects/${p.id}/webhook-url`);
  return location.origin + path;
}
const maskedWebhook = (p) => `${location.origin}/api/webhook/••••••••••••${p.webhook.tokenHint || ''}`;

const ICON_PATHS = {
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  cpu: '<rect x="7" y="7" width="10" height="10" rx="2"/><path d="M10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M17 6l3 3"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.7L20 8"/><path d="M20 3v5h-5"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
};
const ico = (name) => `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${ICON_PATHS[name] || ''}</svg>`;
function projectTag(id) {
  const p = projectById(id);
  if (!p) return `<span class="ptag">${id ? 'deleted project' : 'no project'}</span>`;
  return `<span class="ptag"><span class="dot" style="background:${esc(p.color)}"></span>${esc(p.name)}</span>`;
}

/** Fill every project <select>, keeping each one's choice when it still exists. */
// One project only: every page shows it (there is no "All projects" level and no "Any folder").
const theProjectId = () => projects()[0]?.id || '';
function renderProjectPickers() {
  if (!projectById(state.projectFilter)) state.projectFilter = theProjectId();
  const opts = projects().map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  $('#projectSwitch').innerHTML = opts;
  $('#projectSwitch').value = state.projectFilter;
  $('#projectDot').style.background = currentProject()?.color || 'var(--muted)';
  for (const sel of ['#storyProject', '#ticketProject']) {
    $(sel).innerHTML = opts;
    $(sel).value = state.projectFilter;
  }
}

function setProjectFilter(id) {
  id = projectById(id) ? id : theProjectId();
  state.projectFilter = id;
  syncScope();
  if (id) state.psProject = id; // the Projects page shows the selected project's settings
  LS.set('cc.project', id);
  renderProjectPickers();
  if (id) {
    $('#storyProject').value = id;
    fillFromProject();
    if ($('#ticketProject').value !== id) { $('#ticketProject').value = id; resetTickets(); }
  }
  renderSidebar();
  refreshVisibleView();
}
$('#projectSwitch').onchange = (e) => setProjectFilter(e.target.value);

function refreshVisibleView() {
  const visible = (v) => !$(`#view-${v}`).classList.contains('hidden');
  if (visible('usage')) renderUsage();
  if (visible('agents')) renderAgents();
  if (visible('projects')) renderProjects();
  if (visible('workflows')) window.Workflows?.refresh?.();
  if (visible('deployments')) window.Deployments?.refresh?.();
  if (visible('skills')) window.Skills?.refresh?.();
  if (visible('memory')) window.Memory?.refresh?.();
  if (visible('overview')) window.ProjectOverview?.render?.();
  if (visible('settings')) renderSettingsScope();
  if (!$('#pSwitchMenu').classList.contains('hidden')) renderSwitchMenu();
}

// ---------- multi-agent options ----------
const AGENT_INFO = {
  planner: { icon: '🧭', name: 'Planner', tip: 'Read-only. Writes the plan and splits it into parallel sub-tasks.' },
  developer: { icon: '🛠', name: 'Developer', tip: 'Implements the story; several run in parallel, each in its own git worktree (always included).' },
  tester: { icon: '🧪', name: 'Tester', tip: 'Runs in parallel with the reviewers. Adds/runs tests; reports PASS or FAIL.' },
  reviewer: { icon: '🔍', name: 'Reviewer', tip: 'Read-only, runs in parallel. Approves or requests changes.' },
  security: { icon: '🛡', name: 'Security', tip: 'Read-only, runs in parallel. Looks for security problems in the change.' },
};
const AGENT_EXTRA = {
  integrator: { icon: '🔗', name: 'Integrator' }, // added automatically when parallel work conflicts
  deployer: { icon: '🚀', name: 'Deploy' }, // a Deploy step of a workflow (run by the server)
  // project setup team
  installer: { icon: '📦', name: 'Installer' }, scout_stack: { icon: '🧩', name: 'Stack Scout' }, scout_data: { icon: '🗄', name: 'Data Scout' },
  scout_build: { icon: '🧰', name: 'Build & Test Scout' }, scout_arch: { icon: '🏛', name: 'Architecture Scout' }, writer: { icon: '📝', name: 'Context Writer' },
};
/** Built-in agent, or a custom agent made on the Workflows page (also known from a chat's own snapshot). */
const customMeta = new Map();
const agentMeta = (id) => AGENT_INFO[id] || AGENT_EXTRA[id] || (state.cfg?.customAgents || []).find((a) => a.id === id) || (state.cfg?.frameworkAgents || []).find((a) => a.id === id) || customMeta.get(id) || { icon: '🤖', name: id };
const MODE_LABEL = { direct: 'Direct', workflow: 'Story-to-Code workflow', flow: 'Multi-agent flow', setup: 'Project setup' };
const STAGE_COLORS = ['#7dd3fc', '#fca5a5', '#86efac', '#fcd34d', '#c4b5fd', '#f9a8d4', '#fdba74', '#a5f3fc'];
const stageColor = (id) => STAGE_COLORS[(parseInt(String(id).slice(1), 10) || 0) % STAGE_COLORS.length];

/** Agent team editor, drawn as a vertical flow (flowbuilder.js). readFlowOpts() reads the same inputs. */
function renderFlowOpts(fs, d) { FlowBuilder.team(fs, d || {}); }
function readFlowOpts(fs) {
  return {
    agents: $$('[data-agent]', fs).filter((c) => c.checked).map((c) => c.dataset.agent),
    gate: $('[data-flow=gate]', fs).checked,
    maxLoops: Number($('[data-flow=maxLoops]', fs).value) || 0,
    parallel: Number($('[data-flow=parallel]', fs).value) || 1,
    workflowId: $('[data-flow=workflow]', fs)?.value || '',
    screenshots: $('[data-flow=screenshots]', fs)?.value || 'auto',
  };
}
function bindModeToggle(form) {
  const sel = form.mode, fs = $('.flow-opts', form);
  const sync = () => fs.classList.toggle('hidden', sel.value !== 'flow');
  sel.addEventListener('change', sync);
  return sync;
}
const syncStoryMode = bindModeToggle($('#storyForm'));
const syncTicketMode = bindModeToggle($('#ticketForm'));

function confirmBypass(mode) {
  if (mode === 'turbo') return confirm('⚡ Turbo gives Claude full access (any command, no prompts) AND runs on autopilot: it skips approval pauses and answers its own questions. Use it only in a sandbox or a throwaway branch. Continue?');
  return mode !== 'bypassPermissions' || confirm('Full access lets Claude run ANY command in this repo without asking. Continue?');
}
/** Mark a permission <select> red when its mode is dangerous (after setting .value from code). */
const syncPermDanger = () => { for (const sel of $$('.perm-select')) sel.classList.toggle('perm-danger', DANGER_MODES.includes(sel.value)); };
function askNotify() {
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
}

// ---------- routing ----------
// One project: every page is always available. Dashboard (/dashboard, /project/:id) shows the project's card and all of
// its settings; Agents, Skills, Workflows, Memory, Usage; Overview, Chats, Tickets, Live agents, Deploy; Settings holds
// the application settings. A chat (#/run/:id) and New story work as usual.
const PROJECT_VIEWS = ['overview', 'chats', 'tickets', 'agents', 'deployments'];
const VIEW_TITLES = { dashboard: 'Dashboard', project: 'Project settings', overview: 'Overview', chats: 'Chats', new: 'New story', tickets: 'Tickets', agents: 'Live agents',
  deployments: 'Deploy', team: 'Agents', skills: 'Skills', workflows: 'Workflows', memory: 'Memory', usage: 'Usage', settings: 'Settings' };
function syncScope() {
  const p = currentProject();
  document.body.dataset.scope = p ? 'project' : 'app';
  $('#pSwitchName').textContent = p ? p.name : 'No project yet';
  $('#pSwitchKicker').textContent = 'Project';
  $('#pSwitchDot').style.background = p?.color || '';
  $('#pSwitchDot').classList.toggle('all', !p);
}
function route() {
  let [, view, id] = (location.hash || '').split('?')[0].split('/');
  if (!view) view = currentProject() ? 'overview' : 'dashboard';
  if (view === 'projects') view = 'dashboard';
  if (!currentProject() && projects().length) setProjectFilter(theProjectId());
  syncScope();
  for (const v of $$('.view')) v.classList.add('hidden');
  const navOf = view === 'project' ? 'dashboard' : ['new', 'run'].includes(view) && currentProject() ? 'chats' : view;
  // Chats: the chat list stays docked on the left while you are in Chats, a new story or an open chat (project level)
  document.body.classList.toggle('chats-docked', Boolean(currentProject()) && ['chats', 'new', 'run'].includes(view));
  for (const a of $$('[data-nav]')) a.classList.toggle('active', a.dataset.nav === navOf);
  $('#topTitle').textContent = view === 'run' ? 'Chat' : VIEW_TITLES[view] || 'Dashboard';
  if (view === 'run' && id) { $('#view-run').classList.remove('hidden'); if (id !== state.currentId) openRun(id); return; }
  closeRun();
  const viewEl = view === 'dashboard' || view === 'project' ? 'projects' : view === 'chats' ? 'new' : view;
  const target = $(`#view-${viewEl}`) ? viewEl : 'projects';
  $(`#view-${target}`).classList.remove('hidden');
  if (target === 'usage') renderUsage();
  if (target === 'agents') renderAgents();
  if (target === 'settings') { fillSettings(); renderSettingsScope(true); }
  if (target === 'projects') { $('#projectGrid').after($('#projectSettings')); state.psDetail = view === 'project' && id ? decodeURIComponent(id) : null; if (state.psDetail) state.psProject = state.psDetail; state.psShown = null; renderProjects(); }
  if (target === 'workflows') window.Workflows?.render();
  if (target === 'deployments') window.Deployments?.render();
  if (target === 'skills') window.Skills?.render();
  if (target === 'memory') window.Memory?.render();
  if (target === 'team') window.AgentsPage?.render();
  if (target === 'overview') window.ProjectOverview?.render();
  if (target === 'tickets' && !state.tickets.length) resetTickets();
  if (target === 'new' && state.cfg) applyPathLink();
}
window.addEventListener('hashchange', route);

// ---------- top-left project switcher ----------
function renderSwitchMenu() {
  const cur = state.projectFilter;
  const row = (id, name, color, sub, extra = '') => `<button type="button" role="option" class="psm-item${id === cur ? ' on' : ''}" data-pick="${esc(id)}" aria-selected="${id === cur}">
      <span class="pswitch-dot${id ? '' : ' all'}" style="${color ? `background:${esc(color)}` : ''}" aria-hidden="true"></span>
      <span class="psm-txt"><b>${esc(name)}</b><small>${esc(sub)}</small></span>${extra}${id === cur ? '<span class="psm-check" aria-hidden="true">✓</span>' : ''}</button>`;
  const live = (pid) => state.runs.filter((r) => r.projectId === pid && (r.status === 'running' || needsOf(r))).length;
  $('#pSwitchMenu').innerHTML = projects().map((p) => row(p.id, p.name, p.color, String(p.repoPath || '').split(/[\\/]/).filter(Boolean).pop() || '',
      live(p.id) ? `<span class="psm-live" title="Chats working or waiting for you">${live(p.id)}</span>` : '')).join('')
    + (projects().length ? '' : `<button type="button" class="psm-item psm-new" data-pick="__new"><span class="psm-plus" aria-hidden="true">+</span><span class="psm-txt"><b>Add the project</b></span></button>`);
}
// The menu lives in <body>: the top bar scrolls sideways and has a backdrop filter, which would clip it.
document.body.appendChild($('#pSwitchMenu'));
function placeSwitchMenu() {
  const menu = $('#pSwitchMenu');
  if (menu.classList.contains('hidden')) return;
  const r = $('#pSwitchBtn').getBoundingClientRect();
  const w = Math.min(320, window.innerWidth - 16);
  menu.style.width = `${w}px`;
  menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - w - 8))}px`;
  menu.style.top = `${r.bottom + 6}px`;
  menu.style.maxHeight = `${Math.max(160, Math.min(520, window.innerHeight - r.bottom - 18))}px`;
}
function toggleSwitch(open) {
  const menu = $('#pSwitchMenu'), btn = $('#pSwitchBtn');
  open = open ?? menu.classList.contains('hidden');
  if (open) renderSwitchMenu();
  menu.classList.toggle('hidden', !open);
  btn.setAttribute('aria-expanded', String(open));
  if (open) { placeSwitchMenu(); ($('.psm-item.on', menu) || $('.psm-item', menu))?.focus({ preventScroll: true }); }
}
window.addEventListener('resize', placeSwitchMenu);
window.addEventListener('scroll', placeSwitchMenu, true);
$('#pSwitchBtn').onclick = () => toggleSwitch();
$('#pSwitchMenu').addEventListener('click', (e) => {
  const b = e.target.closest('[data-pick]');
  if (!b) return;
  toggleSwitch(false);
  const id = b.dataset.pick;
  if (id === '__new') { openProjectDialog(null); return; }
  setProjectFilter(id);
  const to = location.hash.startsWith('#/settings') ? '#/settings' : '#/overview';
  if (location.hash === to) route(); else location.hash = to;
});
$('#pSwitchMenu').addEventListener('keydown', (e) => {
  const items = $$('.psm-item', $('#pSwitchMenu'));
  const k = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); items[(k + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus(); }
  if (e.key === 'Escape') { toggleSwitch(false); $('#pSwitchBtn').focus(); }
});
document.addEventListener('click', (e) => { if (!e.target.closest('#pSwitch, #pSwitchMenu')) toggleSwitch(false); });


// ---------- sidebar & global stream ----------
function renderSidebar() {
  if (!$('#view-overview').classList.contains('hidden')) window.ProjectOverview?.live?.();
  sideBadge();
  const q = $('#runSearch').value.trim().toLowerCase();
  const showProject = false; // one project
  const list = state.runs.filter((r) => inScope(r) && (!state.statusFilter || (state.statusFilter === 'needs' ? needsOf(r) : r.status === state.statusFilter)) &&
    (!q || r.title.toLowerCase().includes(q) || r.repoPath.toLowerCase().includes(q)));
  const ul = $('#runList');
  ul.innerHTML = '';
  for (const r of list) {
    const li = document.createElement('li');
    li.className = [r.id === state.currentId ? 'active' : '', needsOf(r) ? 'needs-input' : '', r.status === 'running' ? 'is-running' : ''].filter(Boolean).join(' ');
    li.tabIndex = 0;
    li.onkeydown = (e) => { if (e.key === 'Enter') li.click(); };
    const src = (r.mode === 'flow' ? '<span class="badge src flow" title="Multi-agent flow">Agents</span>' : '') +
      (r.mode === 'setup' ? '<span class="badge src flow" title="Project setup: framework install + tech stack analysis">Setup</span>' : '') +
      (['assembla', 'ticket'].includes(r.source?.type) ? `<span class="badge src">${esc(sourceLabel(r.source))}</span>` : r.source?.type === 'webhook' ? '<span class="badge src">Webhook</span>' : '') +
      (r.source?.batchId ? `<span class="badge src" title="Started with other tickets: see Live agents">Batch ${r.source.batchIndex || '?'}/${r.source.batchTotal || '?'}</span>` : '');
    li.innerHTML = `<div class="t">${esc(r.title)}</div>
      <div class="s">${actionBadge(r.action)}${statusBadge(r, r.runningAgents > 1 ? ` · ${r.runningAgents} agents` : '')}${showProject || !r.projectId ? projectTag(r.projectId) : ''}${src}
      <span title="Total tokens">${fmtNum(totalTokens(r.usage))} tok</span><span>${fmtAgo(r.updatedAt)}</span></div>`;
    li.onclick = () => { location.hash = `#/run/${r.id}`; closeSidebar(); };
    ul.appendChild(li);
  }
  updateDocTitle();
  const scoped = scopedRuns();
  $('#chatCount').textContent = list.length === scoped.length ? String(scoped.length) : `${list.length} of ${scoped.length}`;
  $('#runListEmpty').classList.toggle('hidden', scoped.length > 0);
  $('#runListEmpty').textContent = currentProject() ? `No chats in ${currentProject().name} yet.` : 'No chats yet. Start with a new story or a ticket.';
  const tot = scoped.reduce((a, r) => ({ t: a.t + totalTokens(r.usage) }), { t: 0 });
  $('#navTotals').textContent = `${currentProject() ? `${currentProject().name}: ` : ''}${scoped.length} ${scoped.length === 1 ? 'chat' : 'chats'} · ${fmtNum(tot.t)} tokens`;
  $('#navTotals').title = currentProject() ? `Chats in ${currentProject().name}` : 'All projects';
}
$('#runSearch').oninput = renderSidebar;
for (const chip of $$('#statusChips .chip')) {
  chip.onclick = () => {
    state.statusFilter = chip.dataset.status;
    for (const c of $$('#statusChips .chip')) c.classList.toggle('active', c === chip);
    renderSidebar();
  };
}

// ---------- connection state (both event streams) ----------
const streamDown = new Set(); // 'global' | 'run' while that stream is reconnecting
function setStreamState(which, down) {
  if (down) streamDown.add(which); else streamDown.delete(which);
  $('#streamState').classList.toggle('hidden', !streamDown.size);
}

/** Re-render work batched to one per frame (and at most every 250 ms) so a busy flow can't cause a re-render storm. */
function throttled(fn, minGap = 250) {
  let timer = null, last = 0, args = null;
  return (...a) => {
    args = a;
    if (timer) return;
    const wait = Math.max(0, minGap - (Date.now() - last));
    const run = () => { timer = null; last = Date.now(); try { fn(...args); } catch (e) { console.warn('render failed', e); } };
    // hidden tabs get no animation frames: run directly so the tab title / badges still update in the background
    timer = setTimeout(() => (document.hidden ? run() : requestAnimationFrame(run)), wait);
  };
}
const scheduleSidebar = throttled(() => { renderSidebar(); renderAgentCount(); refreshVisibleView(); }, 300);
const scheduleHeader = throttled(() => { const r = currentRun(); if (r) renderRunHeader(r); }, 250);

function connectGlobalStream() {
  let es, retry = 0;
  const open = () => {
    es = new EventSource('/api/stream');
    state.globalEs = es;
    es.onopen = async () => {
      const wasDown = streamDown.has('global');
      setStreamState('global', false); retry = 0;
      if (wasDown) { try { state.runs = await api('/api/runs'); scheduleSidebar(); scheduleHeader(); } catch { /* next event fixes it */ } }
    };
    es.onerror = () => {
      setStreamState('global', true);
      if (es.readyState === EventSource.CLOSED) { es.close(); setTimeout(open, Math.min(15000, 1000 * 2 ** retry++)); }
    };
    es.onmessage = (m) => {
      let ev;
      try { ev = JSON.parse(m.data); } catch { return; }
      if (ev.type === 'deleted') {
        state.runs = state.runs.filter((r) => r.id !== ev.id);
        if (state.currentId === ev.id) location.hash = '#/new';
      } else if (ev.type === 'run' && ev.run?.id) {
        const i = state.runs.findIndex((r) => r.id === ev.run.id);
        const prev = state.runs[i];
        if (i >= 0) state.runs[i] = ev.run; else state.runs.unshift(ev.run);
        if (prev && prev.status === 'running' && ev.run.status !== 'running' && !needsOf(ev.run)) notifyDone(ev.run);
        if (prev && needsOf(ev.run) && newNeeds(prev, ev.run)) notifyInput(ev.run);
        if (!prev && ev.run.source?.type && ev.run.source.type !== 'ui') toast(`New ${actionInfo(ev.run.action).label.toLowerCase()} chat from ${ev.run.source.type} in ${projectById(ev.run.projectId)?.name || 'a project'}: ${ev.run.title}`);
        if (ev.run.id === state.currentId) scheduleHeader();
      }
      scheduleSidebar();
      $('#brandLogo').classList.toggle('busy', state.runs.some((r) => r.status === 'running'));
    };
  };
  open();
}

/** True when this update adds someone who needs input (a new question, or another agent asking). */
function newNeeds(prev, run) {
  const a = needsOf(prev), b = needsOf(run);
  if (!b) return false;
  if (!a) return true;
  const ids = new Set((a.stages || []).map((s) => s.id));
  return (b.stages || []).some((s) => !ids.has(s.id)) || (b.turn && b.turn !== a.turn);
}
function needsLabel(run) {
  const n = needsOf(run);
  if (!n) return '';
  const s = n.stage && (run.flow?.stages || []).find((x) => x.id === n.stage);
  const who = s ? `${s.icon || ''} ${s.name}${s.label ? ` (${s.label})` : ''}`.trim() : 'Claude';
  const what = n.kind === 'permission' ? 'needs your permission' : 'needs your input';
  return `${who} ${what}${n.count > 1 ? ` (+${n.count - 1} more agent${n.count > 2 ? 's' : ''})` : ''}`;
}
function notifyInput(run) {
  const msg = `❓ ${needsLabel(run)}`;
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    try {
      const n = new Notification(msg, { body: run.title, tag: `cc-input-${run.id}` });
      n.onclick = () => { window.focus(); location.hash = `#/run/${run.id}`; };
    } catch { /* some browsers refuse notifications outside a service worker */ }
  } else if (run.id !== state.currentId) toast(`${msg}: ${run.title}`);
}
const BASE_TITLE = document.title;
function updateDocTitle() {
  const n = state.runs.filter((r) => needsOf(r)).length;
  const title = (n ? '(❓) ' : '') + (currentRun()?.title ? `${currentRun().title} · ` : '') + BASE_TITLE;
  if (document.title !== title) document.title = title;
}

function notifyDone(run) {
  const msg = run.status === 'waiting' ? (run.flow?.awaiting ? 'Paused: needs your approval to continue' : 'Claude finished — reply below when you want to continue') : `Run ${run.status}`;
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    try {
      const n = new Notification(msg, { body: run.title });
      n.onclick = () => { window.focus(); location.hash = `#/run/${run.id}`; };
    } catch { /* ignore */ }
  } else if (run.id !== state.currentId) toast(`${msg}: ${run.title}`);
}

// ---------- new story ----------
$('#storyForm').permissionMode.onchange = (e) => { $('.perm-hint').textContent = PERM_HINTS[e.target.value] || ''; };
/** v3 hooks into tokens.js (prompt optimizer, token settings); every call is guarded so the page works without it. */
const tok = (name, ...a) => (typeof window[name] === 'function' ? window[name](...a) : undefined);
// Ctrl+Enter: "Optimize & review" when that is the default, otherwise start right away.
$('#storyForm').story.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !tok('tokStoryCtrlEnter', e)) $('#storyForm').requestSubmit(); });
$('#storyForm').onsubmit = (e) => { e.preventDefault(); createStoryRun(e.target); };
/** Create the chat from the new-story form. extra overrides the form (e.g. the optimized story + promptOpt). */
async function createStoryRun(f, extra = {}) {
  const data = Object.fromEntries(new FormData(f));

  askNotify();
  try {
    const run = await post('/api/runs', { ...data, action: actionOf($('#storyActions')), start: !data.pending, flow: readFlowOpts($('.flow-opts', f)), ...extra });
    f.story.value = '';
    tok('tokResetPlan');
    upsertRun(run);
    location.hash = `#/run/${run.id}`;
    return true;
  } catch (err) { fail(err); return false; }
}
function upsertRun(run) {
  const i = state.runs.findIndex((r) => r.id === run.id);
  if (i >= 0) state.runs[i] = run; else state.runs.unshift(run);
  for (const [id, a] of Object.entries(run.flow?.custom || {})) customMeta.set(id, a); // custom agents of workflow chats
  renderSidebar();
}

// ---------- run view ----------
function closeRun() {
  closeNodeDrawer();
  closeAskModal({ instant: true });
  if (state.es) state.es.close();
  clearTimeout(state.esRetry);
  setStreamState('run', false);
  state.es = null; state.currentId = null;
  clearInterval(state.timer);
  if (state.diffCtrl) { try { state.diffCtrl.destroy?.(); } catch { /* ignore */ } state.diffCtrl = null; }
  renderSidebar();
}

async function openRun(id) {
  const known = state.runs.find((r) => r.id === id);
  if (known?.projectId && projectById(known.projectId) && known.projectId !== state.projectFilter) setProjectFilter(known.projectId);
  closeRun();
  state.currentId = id;
  state.liveTurn.clear(); state.toolNames.clear(); state.stageInfo.clear();
  state.lastSeq = -1; state.unread.clear(); state.turnStage.clear(); state.patchCache.clear(); state.replyPinned = false;
  state.openedAt = Date.now();
  setStageFilter(null, { quiet: true });
  $('#log').innerHTML = '';
  $('#agentBar').innerHTML = ''; $('#agentBar').classList.add('hidden');
  $('#needsBanner').classList.add('hidden');
  $('#overviewPane').innerHTML = ''; $('#reportPane').innerHTML = '';
  selectTab(LS.get('cc.runTab') === 'overview' ? 'overview' : 'log');
  let run;
  try { run = await api(`/api/runs/${id}`); } catch (e) { fail(e); location.hash = '#/new'; return; }
  if (state.currentId !== id) return; // the user moved on while it loaded
  upsertRun(run);
  if (run.projectId && projectById(run.projectId) && run.projectId !== state.projectFilter) setProjectFilter(run.projectId); // top-left follows the chat
  for (const s of run.flow?.stages || []) state.stageInfo.set(s.id, s);
  $('#storyText').textContent = run.story || '';
  tok('tokRenderStory', run);
  const saved = SS.get(`cc.stage.${id}`);
  if (saved && run.flow?.stages?.some((s) => s.id === saved)) setStageFilter(saved, { quiet: true });
  renderRunHeader(run);
  renderSidebar();
  connectRunStream(id);
  state.timer = setInterval(() => {
    const r = currentRun();
    if (r?.status !== 'running') return;
    renderStats(r);
    if (!$('#tab-overview').classList.contains('hidden')) window.RunOverview?.render(r); // live elapsed times
  }, 1000);
}

/** Live events of one chat. EventSource reconnects by itself (the server honours Last-Event-ID);
 *  lines are also de-duplicated by seq, so a full replay after a reconnect never shows a line twice. */
function connectRunStream(id, attempt = 0) {
  if (state.currentId !== id) return;
  const es = new EventSource(`/api/runs/${id}/events`);
  state.es = es;
  es.onopen = () => { setStreamState('run', false); attempt = 0; };
  es.onerror = () => {
    if (state.es !== es) return;
    setStreamState('run', true);
    if (es.readyState === EventSource.CLOSED) {
      es.close();
      state.esRetry = setTimeout(() => connectRunStream(id, attempt + 1), Math.min(15000, 1000 * 2 ** attempt));
    }
  };
  es.onmessage = (m) => {
    if (state.es !== es || state.currentId !== id) return;
    let ev;
    try { ev = JSON.parse(m.data); } catch { return; }
    renderEvent(ev);
  };
}
const currentRun = () => state.runs.find((r) => r.id === state.currentId);

function renderRunHeader(run) {
  $('#runTitle').textContent = run.title;
  for (const s of run.flow?.stages || []) state.stageInfo.set(s.id, s);
  const src = run.source || {};
  const srcHtml = ['assembla', 'ticket'].includes(src.type)
    ? `<span class="badge src">${esc(sourceLabel(src))}${src.via === 'webhook' ? ' · webhook' : ''}</span>${src.url ? `<a class="ticket-btn" href="${esc(src.url)}" target="_blank" rel="noopener" title="Open ${esc(src.key || `#${src.id ?? src.number}`)} in ${esc(sourceLabel(src))} (new tab)"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4z"/><path d="M14 5v12" stroke-dasharray="2 2"/></svg><span>Open ${esc(src.key || `#${src.id ?? src.number}`)} in ${esc(sourceLabel(src))}</span><span class="tb-arrow" aria-hidden="true">↗</span></a>` : ''}`
    : src.type === 'webhook' ? '<span class="badge src">Webhook</span>' : '';
  const f = run.flow;
  // Two tidy rows under the title: (1) status chips, (2) details as small labelled chips (no run-on text).
  const chip = (icon, text, title = '', cls = '') => `<span class="meta-chip${cls ? ` ${cls}` : ''}" title="${esc(title || text)}">${icon}<span>${esc(text)}</span></span>`;
  const how = run.mode === 'setup' ? `Project setup · ${setupAgentCount(f)} agent(s)${f?.setup?.installer === false ? '' : ' + installer'}`
    : f?.workflow ? `Workflow: ${f.workflow.name}` : f ? `Agent team · up to ${f.parallel} parallel dev(s)${f.git === false ? ' (no git: one by one)' : ''}${f.gate ? ' · approval gates' : ''}` : (MODE_LABEL[run.mode] || run.mode);
  // Finished: no agent left to run (a single chat that answered, or a flow whose steps are all done).
  const finished = !['running', 'pending'].includes(run.status) && (f ? Boolean(f.done) : ['waiting', 'done'].includes(run.status));
  const folder = String(run.repoPath || '').split(/[\\/]/).filter(Boolean).pop() || run.repoPath;
  $('#runMeta').innerHTML = `<div class="meta-row">${statusBadge(run)}${actionBadge(run.action)}${srcHtml}
      ${run.runningAgents > 1 ? `<span class="badge running">${run.runningAgents} agents working</span>` : ''}</div>
    <div class="meta-row details">
      ${chip(ico('lock'), permLabel(run.permissionMode, true), `Permissions: ${PERM_HINTS[run.permissionMode] || run.permissionMode}`, DANGER_MODES.includes(run.permissionMode) ? 'danger' : '')}
      ${run.model ? chip('◆', run.model, 'Model') : ''}
      <button type="button" class="meta-chip linkish" data-copy-path="${esc(run.repoPath)}" title="${esc(run.repoPath)} (click to copy)">${ico('folder')}<span>${esc(folder)}</span></button>
      ${finished ? chip('⏱', `Total time ${fmtDur(run.activeMs || 0)}`, `Claude worked ${fmtDur(run.activeMs || 0)} · ${fmtDur(Math.max(0, (run.updatedAt || 0) - (run.createdAt || 0)))} from start to finish, including time waiting for you`, 'done-time') : ''}
    </div>`;
  const cp = $('#runMeta [data-copy-path]');
  if (cp) cp.onclick = () => navigator.clipboard?.writeText(cp.dataset.copyPath).then(() => toast('Folder path copied'), () => toast(cp.dataset.copyPath));
  const running = run.status === 'running';
  $('#stopBtn').disabled = !running;
  $('#stopBtn').textContent = run.runningAgents > 1 ? `Stop all ${run.runningAgents}` : 'Stop';
  $('#pendingStart').classList.toggle('hidden', run.status !== 'pending' || Boolean(run.sessionId));
  $('#startPerm').value = run.permissionMode;
  $('#replyPerm').value = run.permissionMode;
  syncPermDanger();
  renderReplyTarget(run);

  const aw = f?.awaiting;
  $('#continueBtn').classList.toggle('hidden', !aw || running);
  if (aw) $('#continueBtn').textContent = `Continue: ${aw.label} (${aw.items.map((i) => agentMeta(i.agent).name).join(', ')})`;
  const last = f?.phases.length ? f.phases.length - 1 : -1;
  const broken = f ? f.stages.filter((s) => s.phase === last && !s.supersededBy && ['failed', 'stopped', 'interrupted'].includes(s.status)) : [];
  const canLoop = f?.done && f.note;
  $('#retryBtn').classList.toggle('hidden', !f || running || !(broken.length || canLoop || (f.phases.length && !f.done && !aw && run.status === 'failed')));
  $('#retryBtn').textContent = broken.length ? `Retry ${broken.length > 1 ? `${broken.length} agents` : broken[0].name}` : canLoop ? '↻ Re-run' : 'Retry';
  renderDeployBtn(run);
  renderTree(run);
  renderStats(run);
  renderRunInfo(run, how);
  renderSetupBanner(run);
  renderAgentBar(run);
  renderNeedsBanner(run);
  syncAskCards(run);
  updateDocTitle();
  $('#techTabBtn').classList.toggle('hidden', run.mode !== 'setup');
  if (run.mode === 'setup' && !$('#tab-tech').classList.contains('hidden')) renderTech(run);
  if (!$('#tab-overview').classList.contains('hidden')) window.RunOverview?.render(run);
  if (!$('#tab-report').classList.contains('hidden')) window.RunOverview?.report(run);
}

// ---------- setup flow options (Settings default + Edit project) ----------
const SETUP_SCOUTS = ['scout_stack', 'scout_data', 'scout_build', 'scout_arch'];
const SCOUT_LABEL = { scout_stack: '🧩 Stack', scout_data: '🗄 Data', scout_build: '🧰 Build & Test', scout_arch: '🏛 Architecture' };
/** Claude agents a setup runs (or ran): scouts + writers + checker. */
function setupAgentCount(f) {
  const ran = f.stages.filter((s) => s.agent !== 'installer' && !s.supersededBy).length;
  if (ran) return ran;
  const o = f.setup || {};
  return (o.scouts || []).length + (o.writeContext !== false ? (o.chunks || 1) : 0) + (o.finalCheck ? 1 : 0);
}
function renderSetupFlowOpts(box, v) {
  const o = { ...(state.cfg.setupFlowInfo?.defaults || {}), ...(v || {}) };
  const chunks = state.cfg.setupFlowInfo?.chunks || [1, 2, 4, 8];
  box.innerHTML = `
    <label class="check"><input type="checkbox" data-sf="installer" ${o.installer ? 'checked' : ''}> 📦 Install / update the framework files</label>
    <div class="sf-row"><span>Scouts (read-only, in parallel):</span>${SETUP_SCOUTS.map((id) => `<label class="check"><input type="checkbox" data-sf-scout="${id}" ${(o.scouts || []).includes(id) ? 'checked' : ''}> ${SCOUT_LABEL[id]}</label>`).join('')}</div>
    <label class="check"><input type="checkbox" data-sf="writeContext" ${o.writeContext ? 'checked' : ''}> 📝 Write the project context with <code>/ai-context-update</code></label>
    <div class="sf-row sf-sub">
      <label>Chunks (parallel writers) <select data-sf="chunks">${chunks.map((n) => `<option value="${n}" ${o.chunks === n ? 'selected' : ''}>${n} (${8 / n} file${8 / n > 1 ? 's' : ''} each)</option>`).join('')}</select></label>
      <label>Mode <select data-sf="contextMode"><option value="full" ${o.contextMode === 'full' ? 'selected' : ''}>Full audit every time</option><option value="auto" ${o.contextMode === 'auto' ? 'selected' : ''}>Auto: incremental when a baseline exists</option></select></label>
      <label>Model <input data-sf="contextModel" value="${esc(o.contextModel || '')}" placeholder="project's model" size="10" title="Model for the context run, e.g. sonnet. Empty = the project's model."></label>
    </div>
    <label class="check sf-sub"><input type="checkbox" data-sf="skipUnchanged" ${o.skipUnchanged ? 'checked' : ''}> ⏭ Skip when no product code changed since the last audit (no Claude session)</label>
    <div class="sf-sub muted small">1 chunk without the Checker = one session runs the skill's own <code>/ai-context-update</code> as it is (fastest).</div>
    <label class="check sf-sub"><input type="checkbox" data-sf="approveBeforeWrite" ${o.approveBeforeWrite ? 'checked' : ''}> ⏸ Pause for my OK after the scan, before writing</label>
    <label class="check sf-sub"><input type="checkbox" data-sf="finalCheck" ${o.finalCheck ? 'checked' : ''}> ✅ Context Checker: cross-file check, audit baseline, telemetry, full report</label>`;
  const sync = () => { const on = $('[data-sf="writeContext"]', box).checked; for (const el of $$('.sf-sub input, .sf-sub select', box)) el.disabled = !on || box.disabled; };
  $('[data-sf="writeContext"]', box).onchange = sync;
  sync();
}
function readSetupFlowOpts(box) {
  const v = (k) => $(`[data-sf="${k}"]`, box);
  return {
    installer: v('installer').checked, scouts: $$('[data-sf-scout]', box).filter((el) => el.checked).map((el) => el.dataset.sfScout),
    writeContext: v('writeContext').checked, chunks: Number(v('chunks').value), contextMode: v('contextMode').value,
    approveBeforeWrite: v('approveBeforeWrite').checked, finalCheck: v('finalCheck').checked,
    skipUnchanged: v('skipUnchanged').checked, contextModel: v('contextModel').value.trim(),
  };
}
function syncSetupFlowDefault() {
  const box = $('#pdSetupFlow');
  const useDefault = $('#projectForm').s_useDefault.checked;
  if (useDefault) renderSetupFlowOpts(box, state.cfg.setupDefaults);
  box.disabled = useDefault;
  box.classList.toggle('muted', useDefault);
}
/** Framework status of a project: installed version vs the framework folder (from ai-instructions/.framework.json). */
function frameworkFact(fw) {
  if (!fw || fw.self) return '';
  if (!fw.installed) return '<span class="fact-warn" title="Run setup to install the AI framework skills">Framework not installed</span>';
  if (fw.upToDate) return `<span class="fact-ok" title="Framework ${esc(fw.version)} installed ${esc((fw.installedAt || '').slice(0, 10))}">Framework up to date ✓</span>`;
  return `<span class="fact-warn" title="Installed: ${esc(fw.version || 'before version tracking')} · current: ${esc(fw.current)}. Re-run setup: only changed files are copied.">Framework update available</span>`;
}
/** 🎯 Confidence badge of a chat (from its agents' own scores, capped by failed checks / open problems). */
function confidenceBadge(c) {
  if (!c) return '';
  const tip = [...(c.reasons || []), ...(c.unverified?.length ? ['Not verified: ' + c.unverified.join('; ')] : []), ...(c.byAgent?.length ? [c.byAgent.map((a) => a.name + ' ' + a.score + '%').join(' · ')] : [])].join('\n');
  return `<span class="badge conf ${esc(c.level)}" title="${esc(tip)}">🎯 ${c.score}%</span>`;
}

/** Big status banner with an animated logo while a project setup runs. */
function renderSetupBanner(run) {
  const b = $('#setupBanner');
  b.classList.toggle('hidden', run.mode !== 'setup');
  if (run.mode !== 'setup') return;
  const f = run.flow;
  const running = run.status === 'running';
  const failed = ['failed', 'stopped', 'interrupted'].includes(run.status);
  b.className = 'setup-banner' + (f.done ? ' done' : failed ? ' failed' : '');
  const project = projectById(run.projectId)?.name || 'the project';
  const working = f.stages.filter((s) => s.status === 'running' && !s.supersededBy);
  $('#sbTitle').textContent = f.done ? '✔ ' + project + ' is set up'
    : failed ? 'Setup of ' + project + ' did not finish: retry the failed agents'
    : 'Setting up ' + project + '…';
  $('#sbSub').textContent = f.done
    ? (f.profile?.summary ? f.profile.summary + ' · ' : '') + ((o0) => (o0.scouts?.length ? (f.tech?.length || 0) + ' technologies found · ' : ''))(f.setup || {}) + (f.install?.skipped ? 'framework already up to date · ' : '') + (f.context?.skipped ? 'context already current · ' : '') + (f.install?.frameworkSkills?.length || 0) + ' framework skills + ' +
      (f.install?.projectSkills?.length || 0) + " of the project's own · see the Tech stack tab"
    : running ? working.length + ' agent(s) working in parallel: ' + (working.map((s) => s.icon + ' ' + s.name + (s.label ? ' (' + s.label + ')' : '')).join(', ') || 'starting…')
    : 'Click an agent in the tree to see its log.';
  const live = f.stages.filter((s) => !s.supersededBy);
  const step = (label, ids, show = true) => {
    if (!show) return '';
    const list = live.filter((s) => ids.includes(s.agent));
    const st = !list.length ? '' : list.some((s) => s.status === 'running') ? 'running'
      : list.every((s) => s.status === 'done') ? 'done' : list.some((s) => ['failed', 'stopped', 'interrupted'].includes(s.status)) ? 'failed' : '';
    const icon = st === 'done' ? '✔' : st === 'running' ? '<span class="mini-spin"></span>' : st === 'failed' ? '✗' : '○';
    return '<span class="' + st + '">' + icon + ' ' + label + '</span>';
  };
  const o = f.setup || {};
  const scouts = o.scouts || [];
  $('#sbSteps').innerHTML =
    step('Install framework skills', ['installer'], o.installer !== false) +
    step(`Analyse tech stack (${scouts.length} scout${scouts.length === 1 ? '' : 's'})`, scouts, scouts.length > 0) +
    step((o.chunks || 1) === 1 && !o.finalCheck ? `/ai-context-update${o.contextMode === 'full' ? ' --full' : ''}${f.context?.skipped ? ' (skipped: already current)' : ''}` : `/ai-context-update (${o.chunks} chunks${o.contextMode === 'auto' ? ', auto mode' : ', full audit'})`, ['writer'], o.writeContext !== false) +
    step('Check context + baseline', ['ctx_checker'], Boolean(o.finalCheck));
  if (f.done && run.confidence) $('#sbSub').textContent = `🎯 Ready for tasks: ${run.confidence.score}% · ` + $('#sbSub').textContent;
}

/** Tech stack tab: grouped by category, plus what the installer did. */
// ---------- project profile + tech badges (shared by project cards, the details dialog and the Tech stack tab) ----------
const CAT_COLOR = {
  Language: '#8b5cf6', Frontend: '#0ea5e9', Backend: '#10b981', Database: '#f59e0b', 'Messaging & integration': '#ec4899',
  'Auth & security': '#ef4444', 'Build & packaging': '#64748b', Testing: '#84cc16', 'CI/CD & DevOps': '#6366f1',
  'Infrastructure & cloud': '#06b6d4', 'Tooling & quality': '#a3a3a3', Architecture: '#c2410c', Other: '#71717a',
};
const techChip = (t) => `<span class="tech-chip cat" style="--cc:${CAT_COLOR[t.category] || CAT_COLOR.Other}" title="${esc(t.category + (t.evidence?.length ? ' · evidence: ' + t.evidence.join(', ') : ''))}">${esc(t.name)}${t.version ? `<small>${esc(t.version)}</small>` : ''}</span>`;
/** Tech badges: the most telling categories first, optionally capped with "+N more". */
function techChipsHtml(tech, limit = 0) {
  const order = ['Language', 'Frontend', 'Backend', 'Database', 'Architecture', 'Infrastructure & cloud', 'Auth & security', 'Messaging & integration',
    'Testing', 'CI/CD & DevOps', 'Build & packaging', 'Tooling & quality', 'Other'];
  const list = [...(tech || [])].sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category));
  const shown = limit ? list.slice(0, limit) : list;
  return `<div class="tech-chips">${shown.map(techChip).join('')}${limit && list.length > limit ? `<span class="tech-chip more">+${list.length - limit} more</span>` : ''}</div>`;
}
/** Tech grouped by category as a table (full view). */
function techTableHtml(tech) {
  const groups = {};
  for (const t of tech) (groups[t.category] ||= []).push(t);
  return '<table class="tech-table">' + Object.entries(groups).map(([cat, list]) =>
    `<tr><td><span class="cat-dot" style="--cc:${CAT_COLOR[cat] || CAT_COLOR.Other}"></span>${esc(cat)}</td><td><div class="tech-chips">${list.map(techChip).join('')}</div></td></tr>`).join('') + '</table>';
}
/** "What this software is": type/domain badges, summary, users, features, modules. compact = for the project card. */
function profileHtml(pr, { compact = false } = {}) {
  if (!pr) return '';
  const pills = (list, cls, max) => list.slice(0, max || list.length).map((x) => `<span class="pf-pill ${cls}">${esc(x)}</span>`).join('') +
    (max && list.length > max ? `<span class="pf-pill more">+${list.length - max}</span>` : '');
  const row = (label, list, cls, max) => list?.length ? `<div class="pf-row"><span class="pf-label">${label}</span><div class="pf-pills">${pills(list, cls, max)}</div></div>` : '';
  return `<div class="profile${compact ? ' compact' : ''}">
    <div class="pf-badges">${pr.appType ? `<span class="pf-type">${ico('layers')}${esc(pr.appType)}</span>` : ''}${pr.domain ? `<span class="pf-domain">${esc(pr.domain)}</span>` : ''}</div>
    ${pr.summary ? `<p class="pf-summary">${esc(pr.summary)}</p>` : ''}
    ${!compact && pr.purpose ? `<p class="pf-purpose">${esc(pr.purpose)}</p>` : ''}
    ${row('Used by', pr.users, 'user', compact ? 4 : 0)}
    ${row('Key features', pr.features, 'feat', compact ? 5 : 0)}
    ${compact ? '' : row('Modules', pr.modules, 'mod')}
  </div>`;
}

function renderTech(run) {
  const f = run.flow, box = $('#techPane');
  const inst = f.install;
  const chips = (list) => list.map((x) => '<span class="tech-chip">' + esc(x) + '</span>').join('') || '<span class="muted">none</span>';
  const instHtml = !inst ? '' : '<div class="card"><h2>Framework skills</h2>' +
    (run.projectId ? '<p><a href="#/skills?project=' + encodeURIComponent(run.projectId) + '">See every skill of this project and the skills suggested for its tech stack on the Skills page →</a></p>' : '') +
    '<p>' + inst.added + ' file(s) added · ' + inst.same + ' already up to date · ' + inst.updated + " updated · <b>" + inst.kept + "</b> kept (the project's version differs)</p>" +
    '<p><b>Framework skills (' + inst.frameworkSkills.length + '):</b></p><div class="tech-chips">' + chips(inst.frameworkSkills) + '</div>' +
    "<p><b>Project's own skills, kept (" + inst.projectSkills.length + '):</b></p><div class="tech-chips">' + chips(inst.projectSkills) + '</div>' +
    (inst.keptFiles?.length ? '<details class="help"><summary>' + inst.keptFiles.length + " file(s) kept as the project's version</summary><pre>" + esc(inst.keptFiles.join('\n')) + '</pre></details>' : '') +
    (inst.notes || []).map((n) => '<p class="hint">⚠ ' + esc(n) + '</p>').join('') + '</div>';
  if (!f.tech) {
    box.innerHTML = '<div class="card"><div class="empty">' + (run.status === 'running'
      ? '<span class="mini-spin"></span> The scouts are analysing the project…'
      : 'No tech stack yet: the scouts did not finish. Retry them from the header.') + '</div></div>' + instHtml;
    return;
  }
  const about = f.profile ? '<div class="card"><h2>What this software is</h2>' + profileHtml(f.profile) +
    '<p class="hint">Worked out by the Architecture Scout from the code and docs. If it is wrong, add Project knowledge and re-run setup.</p></div>' : '';
  box.innerHTML = about + '<div class="card"><h2>Tech stack · ' + f.tech.length + ' technologies</h2>' + techTableHtml(f.tech) +
    '<p class="hint">Found by the parallel scouts. Hover a technology to see the evidence; click a scout in the agent tree for its full report.</p></div>' + instHtml;
}

/** The reply bar's send button is an icon; its label goes to the tooltip and screen readers. */
function setReplyBtn(label) {
  const b = $('#replyBtn');
  b.title = `${label} (Ctrl+Enter)`; b.setAttribute('aria-label', label);
}
function renderReplyTarget(run) {
  const sel = $('#replyTarget');
  const running = run.status === 'running';
  if (!run.flow) {
    sel.classList.add('hidden');
    $('#replyBtn').disabled = running || !run.sessionId;
    setReplyBtn('Send');
    $('#replyText').placeholder = running ? 'Claude is working… you can reply when it finishes.'
      : !run.sessionId ? 'Start the run first.'
      : needsOf(run) ? 'Claude is waiting for you: answer in the card above, or type your answer here (Ctrl+Enter to send)'
      : 'Reply to Claude: approve, answer questions, or ask for changes (Ctrl+Enter to send)';
    return;
  }
  // an agent in "input" can always take a reply (also a parallel developer in its worktree)
  const opts = (run.flow.stages || []).filter((s) => (s.repliable || s.status === 'input') && !s.supersededBy);
  const keep = sel.value;
  sel.innerHTML = opts.map((s) => `<option value="${esc(s.id)}">${s.status === 'input' ? '❓ ' : ''}${esc(s.icon || '')} ${esc(s.name)}${s.label ? ` · ${esc(s.label)}` : ''}${s.status === 'running' ? ' (working)' : s.status === 'input' ? ' (needs input)' : ''}</option>`).join('');
  const asking = opts.filter((s) => s.status === 'input');
  if (state.stageFilter && opts.some((s) => s.id === state.stageFilter)) sel.value = state.stageFilter;
  else if (state.replyPinned && opts.some((s) => s.id === keep)) sel.value = keep;
  else if (asking.length) sel.value = asking.some((s) => s.id === keep) ? keep : asking[0].id; // reply goes to the agent that asked
  else if (opts.some((s) => s.id === keep)) sel.value = keep;
  else if (opts.length) sel.value = opts.at(-1).id;
  sel.classList.toggle('hidden', !opts.length);
  const target = opts.find((s) => s.id === sel.value);
  const busy = target?.status === 'running';
  $('#replyBtn').disabled = !target || busy;
  setReplyBtn(target ? `Send to ${target.name}` : 'Send');
  $('#replyText').placeholder = !opts.length
    ? (running ? 'Agents are working… parallel developers work in temporary worktrees and cannot take replies.' : 'No agent can take replies yet.')
    : busy ? `The ${target.name} is working… pick another agent or wait.`
    : `Reply to ${target.icon} ${target.name}${target.label ? ` (${target.label})` : ""}: answer questions or ask for changes (Ctrl+Enter to send)`;
}
$('#replyTarget').onchange = () => { state.replyPinned = true; const r = currentRun(); if (r) renderReplyTarget(r); };

/** Agent tree: one column per phase; agents of a phase run in parallel and are stacked. */
/** Every step of the chat (trigger → agents → result) on a canvas (flowcanvas.js). Click an agent to filter the log. */
function renderTree(run) {
  const wrap = $('#treeWrap');
  wrap.classList.remove('hidden');
  FlowCanvas.render($('#flowBar'), run, {
    selected: drawer.key,
    onSelect: (sel) => { if (sel) openNodeDrawer(sel); },
  });
  if (drawer.key) {
    const fresh = FlowCanvas.selection($('#flowBar'), drawer.key);
    if (fresh) drawer.sel = fresh;
    renderNodeDrawer();
  }
}

// ---------- node log panel: click a step on the canvas to see its log ----------
const drawer = { key: null, sel: null, pick: null, obs: null, timer: null };
const ND_MAX_LINES = 600;
function openNodeDrawer(sel) {
  if (drawer.key === sel.key) return closeNodeDrawer();
  drawer.key = sel.key; drawer.sel = sel; drawer.pick = null;
  $('#nodeDrawer').classList.remove('hidden');
  document.body.classList.add('nd-open'); // wide screens: the chat moves left instead of being covered
  $('#ndFollow').checked = true;
  if (!drawer.obs) {
    // the main log keeps receiving lines (and streaming text grows in place): mirror it, at most every 300 ms
    drawer.obs = new MutationObserver(() => { if (drawer.key && !drawer.timer) drawer.timer = setTimeout(() => { drawer.timer = null; fillNodeLog(); }, 300); });
  }
  drawer.obs.observe($('#log'), { childList: true, subtree: true, characterData: true });
  const r = currentRun();
  if (r) renderTree(r); else renderNodeDrawer();
  fillNodeLog(true);
  $('#ndClose').focus({ preventScroll: true });
}
function closeNodeDrawer() {
  if (!drawer.key) return;
  drawer.key = null; drawer.sel = null; drawer.pick = null;
  drawer.obs?.disconnect();
  clearTimeout(drawer.timer); drawer.timer = null;
  $('#nodeDrawer').classList.add('hidden');
  document.body.classList.remove('nd-open');
  $('#ndLog').innerHTML = '';
  const r = currentRun();
  if (r) renderTree(r);
}
$('#ndClose').onclick = closeNodeDrawer;
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && drawer.key && !document.querySelector('dialog[open]')) closeNodeDrawer(); });

/** Stage / deploy ids whose log lines the panel shows (null = every line of the chat). */
function drawerIds() {
  if (!drawer.sel) return [];
  if (drawer.pick) return [drawer.pick];
  return drawer.sel.stageIds === null ? null : [...(drawer.sel.stageIds || []), ...(drawer.sel.deployIds || [])];
}
function fillNodeLog(force = false) {
  const box = $('#ndLog');
  if (!drawer.key) return;
  const ids = drawerIds();
  const want = ids === null ? $$('#log > .ev') : $$('#log > [data-stage]').filter((el) => ids.includes(el.dataset.stage));
  const list = want.slice(-ND_MAX_LINES);
  const sig = `${list.length}|${list.at(-1)?.textContent.length || 0}|${ids?.join(',')}`;
  if (!force && box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const frag = document.createDocumentFragment();
  for (const el of list) {
    const c = el.cloneNode(true);
    for (const b of c.querySelectorAll('button, input, select, textarea')) b.remove(); // a read-only copy: answer in the main log
    c.removeAttribute('id');
    frag.appendChild(c);
  }
  box.replaceChildren(frag);
  if (!list.length) box.innerHTML = `<p class="muted nd-empty">${drawer.sel?.kind === 'approval' ? 'An approval has no log: it waits for your Continue.' : 'No log lines yet: they appear here as soon as this step starts.'}</p>`;
  $('#ndCount').textContent = want.length ? ` · ${want.length > ND_MAX_LINES ? `last ${ND_MAX_LINES} of ` : ''}${want.length} line${want.length === 1 ? '' : 's'}` : '';
  if (force || ($('#ndFollow').checked && (atBottom || force))) box.scrollTop = box.scrollHeight;
  else if ($('#ndFollow').checked) box.scrollTop = box.scrollHeight;
}

const ND_STATUS = { running: 'Running', done: 'Done', failed: 'Failed', interrupted: 'Interrupted', stopped: 'Stopped', input: 'Needs you', queued: 'Not started', next: 'Waits for Continue' };
const safeHref = (u) => (/^https?:\/\//i.test(String(u || '')) ? String(u) : '');

function renderNodeDrawer() {
  const sel = drawer.sel, run = currentRun();
  if (!sel || !run) return;
  const stages = (run.flow?.stages || []).filter((s) => (sel.stageIds || []).includes(s.id));
  const deps = (run.deploys || []).filter((d) => (sel.deployIds || []).includes(d.id));
  if (drawer.pick && !stages.some((s) => s.id === drawer.pick) && !deps.some((d) => d.id === drawer.pick)) drawer.pick = null;
  const cur = (drawer.pick && stages.find((s) => s.id === drawer.pick)) || stages.filter((s) => !s.supersededBy).at(-1) || stages.at(-1) || null;
  const dep = (cur && deps.find((d) => d.stage === cur.id)) || (!cur && deps.at(-1)) || null;
  const st = sel.kind === 'approval' ? (sel.waiting ? 'input' : 'done')
    : cur ? (cur.status === 'done' ? 'done' : cur.status || 'queued') : dep ? dep.status : sel.stageIds === null ? ({ running: 'running', completed: 'done', failed: 'failed' }[run.status] || 'done') : 'queued';
  $('#ndIcon').textContent = sel.icon || '•';
  $('#ndTitle').textContent = sel.title || 'Step';
  $('#ndStatus').innerHTML = `<span class="nd-pill st-${esc(st)}">${st === 'running' ? '<span class="mini-spin"></span>' : ''}${esc(sel.kind === 'approval' ? (sel.waiting ? 'Waiting for your OK' : 'Approved') : ND_STATUS[st] || st)}</span>${cur?.verdict ? ` <span class="nd-pill ${['PASS', 'APPROVED'].includes(cur.verdict) ? 'st-done' : 'st-failed'}">${esc(cur.verdict.replace('_', ' '))}</span>` : ''}${cur?.label ? ` <span class="muted">${esc(cur.label)}</span>` : ''}`;
  // runs of this step (first run, fix loops, retries)
  const runsHtml = stages.length > 1
    ? `<button type="button" role="tab" class="nd-run${drawer.pick ? '' : ' on'}" data-pick="">All runs <span>${stages.length}</span></button>` +
      stages.map((s, i) => `<button type="button" role="tab" class="nd-run st-${esc(s.status)}${drawer.pick === s.id ? ' on' : ''}" data-pick="${esc(s.id)}" title="${esc(`${s.name}${s.label ? ` · ${s.label}` : ''}: ${s.status}${s.supersededBy ? ' (retried)' : ''}`)}">${s.supersededBy ? '↻ ' : ''}${esc(s.label || `Run ${i + 1}`)}</button>`).join('')
    : '';
  const runsBox = $('#ndRuns');
  if (runsBox.dataset.html !== runsHtml) {
    runsBox.dataset.html = runsHtml; runsBox.innerHTML = runsHtml; runsBox.classList.toggle('hidden', !runsHtml);
    for (const b of $$('.nd-run', runsBox)) b.onclick = () => { drawer.pick = b.dataset.pick || null; renderNodeDrawer(); fillNodeLog(true); };
  }
  // facts
  const facts = [];
  if (cur) {
    const end = cur.endedAt || (cur.status === 'running' ? Date.now() : null);
    if (cur.startedAt && end) facts.push(['Time', fmtDur(end - cur.startedAt)]);
    if (cur.agent !== 'deployer') {
      const u = cur.usage || {};
      const custom = run.flow?.custom?.[cur.agent];
      // Agent details: which model and settings it ran with, what it is allowed to do, and where its tokens went.
      facts.push(['Model', cur.model ? (cur.model === 'default' ? 'Claude Code default' : cur.model) + (custom?.model ? ' (set on the agent)' : '') : (custom?.model || 'not started yet')]);
      if (cur.effort) facts.push(['Effort', cur.effort]);
      if (cur.permission) facts.push(['Permissions', permLabel(cur.permission)]);
      facts.push(['Access', (custom ? !custom.readOnly : !['planner', 'reviewer', 'security'].includes(cur.agent) && !String(cur.agent).startsWith('scout')) ? 'can change files' : 'read-only']);
      if (custom?.skills?.length) facts.push(['Skills', custom.skills.join(', ')]);
      if (cur.attempt > 1) facts.push(['Attempt', String(cur.attempt)]);
      if (cur.startedAt) facts.push(['Started', new Date(cur.startedAt).toLocaleTimeString()]);
      facts.push(['Tokens', `${fmtNum(totalTokens(u))} (in ${fmtNum(u.input || 0)} · out ${fmtNum(u.output || 0)} · cache read ${fmtNum(u.cacheRead || 0)} · cache write ${fmtNum(u.cacheWrite || 0)})`]);
      if (cur.confidence?.score !== undefined) facts.push(['Confidence', `${cur.confidence.score}%${cur.confidence.reason ? ` · ${cur.confidence.reason}` : ''}`]);
    }
    if (cur.worktree) facts.push(['Where', 'own git worktree']);
    if (cur.activity && cur.status === 'running') facts.push(['Now', cur.activity]);
    if (cur.files?.length) facts.push(['Files', cur.files.slice(0, 12).map((f) => `<code>${esc(f)}</code>`).join(' ') + (cur.files.length > 12 ? ` +${cur.files.length - 12}` : ''), true]);
  }
  if (dep) {
    facts.push(['Deploys to', `${esc(dep.icon || '🚀')} ${esc(dep.name)}`, true]);
    if (safeHref(dep.url)) facts.push(['Pipeline', `<a href="${esc(safeHref(dep.url))}" target="_blank" rel="noopener noreferrer">${esc(dep.url.replace(/^https?:\/\//, '').slice(0, 70))} ↗</a>`, true]);
    if (dep.summary && dep.status === 'done') facts.push(['Result', dep.summary]);
    if (dep.error) facts.push(['Error', dep.error]);
  }
  $('#ndFacts').innerHTML = facts.map(([k, v, html]) => `<div><span>${esc(k)}</span><b>${html ? v : esc(v)}</b></div>`).join('');
  // what the user can do from here
  const running = run.status === 'running';
  const acts = [];
  if (sel.kind === 'approval' && sel.waiting && run.flow?.awaiting) acts.push(`<button type="button" class="primary small" data-nd="continue">▶ ${esc(run.flow.awaiting.approval ? `Continue: ${run.flow.awaiting.approval}` : `Continue: ${run.flow.awaiting.label}`)}</button>`);
  if (dep && dep.status === 'running' && !dep.stage) acts.push('<button type="button" class="danger small" data-nd="stopdeploy">■ Stop deploy</button>');
  if (cur && ['failed', 'stopped', 'interrupted'].includes(cur.status) && !cur.supersededBy && !running) acts.push('<button type="button" class="secondary small" data-nd="retry">↻ Retry</button>');
  if (cur?.repliable && $(`#replyTarget option[value="${CSS.escape(cur.id)}"]`)) acts.push('<button type="button" class="secondary small" data-nd="reply">Reply to this agent</button>');
  if (cur && cur.status === 'done' && /(^|-)git-pilot$/.test(cur.agent)) acts.push(cur.pr?.url
    ? `<a class="secondary small btn-link" href="${esc(cur.pr.url)}" target="_blank" rel="noopener noreferrer">🔀 Pull request #${esc(String(cur.pr.number || ''))} ↗</a>`
    : '<button type="button" class="secondary small" data-nd="open-pr">🔀 Open pull request</button>');
  if (cur && cur.status === 'done' && cur.screenshots?.length && run.source?.type === 'ticket') acts.push(cur.shotsAttached
    ? `<span class="muted small">📎 ${cur.shotsAttached} screenshot(s) attached to ${esc(run.source.key || 'the ticket')}</span>`
    : '<button type="button" class="secondary small" data-nd="attach-shots">📎 Attach screenshots to ticket</button>');
  if (cur && cur.agent !== 'deployer') acts.push(`<button type="button" class="ghost small" data-nd="filter" title="Show only this agent in the main log">Only this in the main log</button>`);
  const ab = $('#ndActions');
  const actsHtml = acts.join('');
  if (ab.dataset.html !== actsHtml) {
    ab.dataset.html = actsHtml; ab.innerHTML = actsHtml; ab.classList.toggle('hidden', !acts.length);
    for (const b of $$('[data-nd]', ab)) b.onclick = () => nodeAction(b.dataset.nd, cur);
  }
}
function nodeAction(what, cur) {
  const id = state.currentId;
  if (what === 'continue') return post(`/api/runs/${id}/continue`).then(upsertRun, fail);
  if (what === 'retry') return post(`/api/runs/${id}/retry`).then(upsertRun, fail);
  if (what === 'stopdeploy') return post(`/api/runs/${id}/deploy-stop`).then(upsertRun, fail);
  if (what === 'reply' && cur) { $('#replyTarget').value = cur.id; state.replyPinned = true; const r = currentRun(); if (r) renderReplyTarget(r); $('#replyText').focus(); return; }
  if (what === 'filter' && cur) { closeNodeDrawer(); setStageFilter(cur.id); }
  if ((what === 'open-pr' || what === 'attach-shots') && cur) {
    toast(what === 'open-pr' ? 'Opening the pull request…' : 'Attaching the screenshots…');
    return post(`/api/runs/${id}/stage-action`, { stageId: cur.id, what }).then((r) => toast(r.url ? `Pull request ${r.created ? 'opened' : 'already open'}: ${r.url}` : `Attached ${r.attached} screenshot(s)`), fail);
  }
}
$('#ndFollow').onchange = () => { if ($('#ndFollow').checked) $('#ndLog').scrollTop = $('#ndLog').scrollHeight; };

// ---------- deploy a chat (targets from the Deployments page) ----------
const runningDeploy = (run) => (run?.deploys || []).find((d) => d.status === 'running' && !d.stage);
function renderDeployBtn(run) {
  const b = $('#deployBtn');
  const dep = runningDeploy(run);
  const busy = run.status === 'running' || run.status === 'pending';
  b.classList.toggle('hidden', run.mode === 'setup');
  b.classList.toggle('danger', Boolean(dep)); b.classList.toggle('ghost', !dep);
  b.textContent = dep ? `■ Stop deploy (${dep.name})` : '🚀 Deploy';
  b.disabled = !dep && busy;
  b.title = dep ? 'Stop this deployment' : busy ? 'Wait until the agents finish, then deploy' : 'Deploy what this chat made (FTP, GitHub Actions, …)';
}
$('#deployBtn').onclick = () => {
  const run = currentRun();
  if (!run) return;
  if (runningDeploy(run)) { if (confirm('Stop the running deployment?')) post(`/api/runs/${run.id}/deploy-stop`).then(upsertRun, fail); return; }
  const targets = (state.cfg.deployTargets || []).filter((t) => !t.projectId || t.projectId === run.projectId);
  $('#dpdIntro').innerHTML = `Runs from <code>${esc(run.repoPath)}</code>. The log appears on the canvas as a 🚀 node: click it to follow.`;
  const last = projectById(run.projectId)?.deploy?.targetId || SS.get(`cc.deploy.${run.projectId || ''}`) || ''; // project default first
  $('#dpdList').innerHTML = targets.length ? targets.map((t) => `<label class="dpd-item${t.ready ? '' : ' off'}">
      <input type="radio" name="dpdTarget" value="${esc(t.id)}" required ${t.ready ? '' : 'disabled'} ${t.id === last && t.ready ? 'checked' : ''}>
      <span class="dpd-ico" aria-hidden="true">${esc(t.icon)}</span>
      <span class="dpd-txt"><b>${esc(t.name)}</b><small>${esc(t.typeLabel)}${t.projectId ? '' : ' · any project'}${t.ready ? '' : ' · ⚠ missing a secret: complete it on the Deployments page'}</small>
      ${t.last ? `<small class="${t.last.ok ? 'ok-text' : 'warn-text'}">Last: ${t.last.ok ? '✔' : '✗'} ${esc(new Date(t.last.at).toLocaleString())}</small>` : ''}</span></label>`).join('')
    : '<p class="muted">No deployments yet. Create one on the <a href="#/deployments">Deployments</a> page: FTP / SFTP, GitHub Actions, GitLab CI, Azure Pipelines, Jenkins, deploy hooks (Vercel, Netlify, Render…), git push or any command line.</p>';
  $('#dpdGo').disabled = !targets.some((t) => t.ready);
  $('#dpdNote').textContent = run.git?.branch ? `Branch: ${run.git.branch}. Pipelines build what is pushed: targets with "push first" push this branch before they start.` : '';
  $('#deployDialog').showModal();
};
$('#dpdManage').onclick = () => $('#deployDialog').close();
$('#deployDialog').addEventListener('close', () => {
  if ($('#deployDialog').returnValue !== 'go') return;
  const id = $('#dpdList input:checked')?.value, run = currentRun();
  if (!id || !run) return;
  const t = (state.cfg.deployTargets || []).find((x) => x.id === id);
  if (!confirm(`Deploy this chat to "${t?.name}" now?`)) return;
  SS.set(`cc.deploy.${run.projectId || ''}`, id);
  post(`/api/runs/${run.id}/deploy`, { targetId: id }).then((r) => { upsertRun(r); toast(`Deploying to ${t?.name}… click the 🚀 node to follow`); }, fail);
});

/** A deploy started/finished/changed: keep the chat's list current and redraw. */
function onDeployEvent(ev) {
  const run = currentRun();
  const d = ev.deploy;
  if (!d) return;
  state.stageInfo.set(d.id, { id: d.id, name: `Deploy: ${d.name}`, icon: d.icon || '🚀', label: '' });
  if (!run) return;
  run.deploys ||= [];
  const i = run.deploys.findIndex((x) => x.id === d.id);
  if (i >= 0) run.deploys[i] = d; else run.deploys.push(d);
  renderDeployBtn(run);
  renderTree(run);
}

/** Show only one agent's log lines (phase headers and flow notes without an agent stay visible). */
function setStageFilter(id, { quiet = false } = {}) {
  state.stageFilter = id || null;
  id = state.stageFilter;
  let style = $('#stageFilterStyle');
  if (!style) { style = document.createElement('style'); style.id = 'stageFilterStyle'; document.head.appendChild(style); }
  style.textContent = id ? `#log [data-stage]:not([data-stage="${CSS.escape(id)}"]) { display: none; }` : '';
  $('#clearFilter').classList.toggle('hidden', !id);
  const s = id && state.stageInfo.get(id);
  $('#treeHint').textContent = s ? `Showing only ${s.icon || ''} ${s.name}${s.label ? ` · ${s.label}` : ''}` : 'Click a step to open its log · drag to move · Ctrl + wheel to zoom';
  if (id) state.unread.delete(id); else state.unread.clear();
  if (state.currentId && !quiet) SS.set(`cc.stage.${state.currentId}`, id || '');
  syncAgentChips();
  const r = currentRun();
  if (r && !quiet) { renderTree(r); renderReplyTarget(r); renderNeedsBanner(r); }
  const log = $('#log');
  if (!quiet) log.scrollTop = log.scrollHeight;
}
$('#clearFilter').onclick = () => setStageFilter(null);

// ---------- agent chips: one tab per agent above the log, plus "All agents" ----------
function chipState(s) {
  if (s.supersededBy) return 'retried';
  return s.status === 'done' ? 'done' : s.status || 'queued';
}
function renderAgentBar(run) {
  const bar = $('#agentBar');
  const stages = run.flow?.stages || [];
  if (!stages.length) { bar.classList.add('hidden'); bar.innerHTML = ''; return; }
  bar.classList.remove('hidden');
  const total = stages.length;
  const chip = (s) => {
    const st = chipState(s);
    const n = state.unread.get(s.id) || 0;
    return `<button type="button" role="tab" class="agent-chip st-${esc(st)}${s.supersededBy ? ' dim' : ''}" data-stage="${esc(s.id)}" style="--c:${stageColor(s.id)}"
      title="${esc(`${s.name}${s.label ? ` · ${s.label}` : ''} · ${st === 'input' ? 'needs your input' : st}`)}">
      <span class="sdot" aria-hidden="true"></span><span class="ci">${esc(s.icon || '•')}</span><span class="cn">${esc(s.name)}</span>${s.label ? `<span class="cl">${esc(s.label.slice(0, 28))}</span>` : ''}
      ${st === 'input' ? '<span class="cq" aria-label="needs input">❓</span>' : ''}<span class="unread${n ? '' : ' hidden'}">${n > 99 ? '99+' : n}</span></button>`;
  };
  const html = `<button type="button" role="tab" class="agent-chip all" data-stage=""><span class="ci">☰</span><span class="cn">All agents</span><span class="cl">${total}</span></button>` +
    stages.map(chip).join('');
  // only touch the DOM when something visible changed (keeps hover/focus stable while agents stream)
  if (bar.dataset.html !== html) {
    bar.dataset.html = html;
    const sx = bar.scrollLeft;
    bar.innerHTML = html;
    bar.scrollLeft = sx;
    for (const b of $$('.agent-chip', bar)) b.onclick = () => setStageFilter(b.dataset.stage || null);
  }
  syncAgentChips();
}
function syncAgentChips() {
  for (const b of $$('#agentBar .agent-chip')) {
    const on = (b.dataset.stage || null) === state.stageFilter;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
    const u = $('.unread', b);
    if (u) { const n = state.unread.get(b.dataset.stage) || 0; u.textContent = n > 99 ? '99+' : String(n); u.classList.toggle('hidden', !n); }
  }
}
/** A log line arrived for an agent the user is not looking at: count it (only live lines, not the history replay). */
function bumpUnread(stage, ts) {
  if (!stage || !state.stageFilter || state.stageFilter === stage) return;
  if (ts && ts < state.openedAt - 1500) return;
  state.unread.set(stage, (state.unread.get(stage) || 0) + 1);
  const b = $(`#agentBar .agent-chip[data-stage="${CSS.escape(stage)}"] .unread`);
  if (b) { const n = state.unread.get(stage); b.textContent = n > 99 ? '99+' : String(n); b.classList.remove('hidden'); }
}

function liveUsage() {
  const live = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const turn of state.liveTurn.values()) for (const u of turn.values()) {
    live.input += u.input_tokens || 0; live.output += u.output_tokens || 0;
    live.cacheRead += u.cache_read_input_tokens || 0; live.cacheWrite += u.cache_creation_input_tokens || 0;
  }
  return live;
}

function renderStats(run) {
  const isLive = run.status === 'running';
  const live = isLive ? liveUsage() : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const u = run.usage || {};
  const sum = (k) => (u[k] || 0) + live[k];
  const active = (run.activeMs || 0) + (run.turnStartedAt ? Date.now() - run.turnStartedAt : 0);
  const stat = (k, v, title) => `<div class="stat${isLive ? ' live' : ''}" title="${esc(title || '')}"><div class="k">${k}</div><div class="v">${v}</div></div>`;
  const agentsStat = run.flow ? `<div class="stat${run.runningAgents ? ' live' : ''}"><div class="k">Agents</div><div class="v">${run.runningAgents || 0} / ${run.flow.stages.length}</div></div>` : '';
  $('#runStats').innerHTML =
    stat('Total tokens', fmtNum(sum('input') + sum('output') + sum('cacheRead') + sum('cacheWrite')), isLive ? 'Includes turns still running (live estimate)' : '') +
    stat('Input', fmtNum(sum('input')), fmtFull(sum('input'))).replace('class="stat', 'class="stat minor') +
    stat('Output', fmtNum(sum('output')), fmtFull(sum('output'))).replace('class="stat', 'class="stat minor') +
    stat('Cache read', fmtNum(sum('cacheRead')), fmtFull(sum('cacheRead'))).replace('class="stat', 'class="stat minor') +
    stat('Cache write', fmtNum(sum('cacheWrite')), fmtFull(sum('cacheWrite'))).replace('class="stat', 'class="stat minor') +
    `<div class="stat"><div class="k">Turns</div><div class="v">${run.turns || 0}</div></div>` + agentsStat +
    `<div class="stat${isLive ? ' live' : ''}" title="Wall-clock time while at least one agent was working"><div class="k">Claude time</div><div class="v">${fmtDur(active)}</div></div>`;
}

/** Overview tab: the chat's details (moved out of the header): project, how it runs, fix loops, confidence, prompt
 *  optimization, start time, total time and chat id. */
function renderRunInfo(run, how) {
  const f = run.flow;
  const p = projectById(run.projectId);
  const row = (k, v) => (v ? `<div class="ov-kv"><span class="k">${esc(k)}</span><span class="v">${v}</span></div>` : '');
  const opt = run.promptOpt;
  $('#runInfo').innerHTML = [
    row('Project', projectTag(run.projectId)),
    row('Runs as', esc(how)),
    f && run.mode !== 'setup' ? row('Fix loops', esc(`${f.loops}/${f.maxLoops}`)) : '',
    run.confidence ? row('Confidence', confidenceBadge(run.confidence)) : '',
    opt ? row('Prompt', tok('tokRunBadge', run) || esc(`optimized (${opt.savedPct}%)`)) : run.optimizePending ? row('Prompt', 'optimizing…') : '',
    row('Started', esc(new Date(run.createdAt).toLocaleString())),
    row('Claude time', esc(fmtDur((run.activeMs || 0) + (run.turnStartedAt ? Date.now() - run.turnStartedAt : 0)))),
    row('Chat id', `<code>${esc(run.id)}</code>`),
  ].join('');
}

/** Log line; lines from a flow agent get a coloured agent tag and data-stage for filtering. */
function line(cls, content, ts, { html = false, stage = null, turn = null } = {}) {
  const div = document.createElement('div');
  div.className = `ev ${cls}`;
  div.innerHTML = `<span class="ts">${ts ? fmtTime(ts) : ''}</span>`;
  if (turn) div.dataset.turn = turn;
  if (stage) {
    div.dataset.stage = stage;
    div.appendChild(whoTag(stage));
  }
  if (html) { const body = document.createElement('div'); body.className = 'md'; body.innerHTML = content; div.appendChild(body); }
  else div.appendChild(document.createTextNode(String(content ?? '')));
  append(div, ts);
}
function whoTag(stage) {
  const s = state.stageInfo.get(stage);
  const who = document.createElement('span');
  who.className = 'who';
  who.style.setProperty('--c', stageColor(stage));
  who.textContent = s ? `${s.icon || ''} ${s.name}${s.label ? ` · ${s.label.slice(0, 24)}` : ''}` : stage;
  return who;
}
function append(node, ts) {
  const log = $('#log');
  // follow the output only when the user is already at the bottom (scrolling up to read stops the jumping)
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  log.appendChild(node);
  if (node.dataset?.stage) bumpUnread(node.dataset.stage, ts);
  if ($('#autoScroll').checked && atBottom) log.scrollTop = log.scrollHeight;
}
function summarizeInput(input = {}) {
  const pick = input.file_path || input.path || input.command || input.pattern || input.url || input.description || input.skill || input.prompt;
  if (pick) return String(pick).slice(0, 300);
  const s = JSON.stringify(input);
  return s.length > 300 ? s.slice(0, 300) + '…' : s;
}
function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => c.text || (c.type === 'image' ? '[image]' : JSON.stringify(c))).join('\n');
  return JSON.stringify(content, null, 2);
}

function renderEvent(ev) {
  if (!ev || typeof ev !== 'object') return;
  if (typeof ev.seq === 'number') {
    if (ev.seq <= state.lastSeq) return; // already rendered (stream reconnected and replayed)
    state.lastSeq = ev.seq;
  }
  try { renderEventInner(ev); } catch (e) { console.warn('Could not render event', ev.kind, e); }
}
function renderEventInner(ev) {
  const o = { stage: ev.stage || null, turn: ev.turn || null };
  if (ev.turn && !state.turnStage.has(ev.turn)) state.turnStage.set(ev.turn, ev.stage || null);
  switch (ev.kind) {
    case 'turn_start': resolveAsks(ev.stage || null, null); return;
    case 'turn_changes': return renderChangeCard(ev);
    case 'deploy': return onDeployEvent(ev);
    case 'prompt_optimized': return tok('tokRenderOptCard', ev);
    case 'needs_input': return renderAskCard(ev);
    case 'permission_request': return renderPermissionCard(ev);
    case 'input_resolved': return resolveAsks(ev.stage || null, ev.turn || null);
    case 'created': return line('sys', `● Chat created${ev.source?.type && ev.source.type !== 'ui' ? ` from ${ev.source.type}` : ''}${ev.flow ? ` · multi-agent: ${ev.flow.agents.map((a) => agentMeta(a).name).join(', ')} · up to ${ev.flow.parallel} parallel developer(s)` : ''}`, ev.ts);
    case 'user_input':
      state.liveTurn.delete(ev.stage || 'main');
      line('user', `▶ YOU (${permLabel(ev.permissionMode, true)}): ${ev.text ?? ''}`, ev.ts, o);
      return markAsksAnswered(ev.stage || null, String(ev.text ?? ''));
    case 'status': return;
    case 'stderr': return line('err', String(ev.text ?? '').trimEnd(), ev.ts, o);
    case 'stdout': return line('sys', String(ev.text ?? ''), ev.ts, o);
    case 'stopped': return line('err', '■ Stopped by user (all agents)', ev.ts);
    case 'phase_start': {
      const div = document.createElement('div');
      div.className = 'ev phase-head';
      div.textContent = `━━ ${ev.label || 'Phase'} ━━  ${(ev.agents || []).map((a) => agentMeta(a).icon).join(' ')}`;
      return append(div);
    }
    case 'stage_start':
      if (ev.stage && !state.stageInfo.has(ev.stage)) state.stageInfo.set(ev.stage, { id: ev.stage, name: ev.name, icon: ev.icon, label: ev.label });
      state.liveTurn.delete(ev.stage);
      return line('stage-head', `${ev.icon || ''} ${ev.name || 'Agent'} started${ev.label ? `: ${ev.label}` : ''}${ev.attempt > 1 ? ` (attempt ${ev.attempt})` : ''}${ev.worktree ? ' · isolated worktree' : ''}${ev.reason ? ` · ${ev.reason}` : ''}`, ev.ts, o);
    case 'stage_end':
      if (ev.status === 'input') return line('note-gate', `❓ ${ev.name || 'Agent'}${ev.label ? ` (${ev.label})` : ''} is waiting for your ${ev.needsInput === 'permission' ? 'permission' : 'answer'}`, ev.ts, o);
      return line(ev.status === 'done' ? 'stage-end' : 'err', `■ ${ev.name} ${ev.status}${ev.verdict ? ` · ${ev.verdict.replace('_', ' ')}` : ''}${ev.files?.length ? ` · ${ev.files.length} file(s)` : ''} · ${fmtNum(totalTokens(ev.usage))} tokens`, ev.ts, o);
    case 'flow_note':
      return line(ev.level === 'err' ? 'err' : `note-${ev.level || 'info'}`, String(ev.text ?? ''), ev.ts, o);
    case 'exit': return ev.code === 0 ? undefined : line('err', `claude exited with code ${ev.code}`, ev.ts, o);
    case 'claude': return ev.msg && typeof ev.msg === 'object' ? renderClaude(ev.msg, ev.ts, o) : undefined;
    default:
      // unknown event kinds from a newer server: show their text if they have any, never fail
      if (typeof ev.text === 'string' && ev.text.trim()) return line('sys', ev.text, ev.ts, o);
  }
}

function renderClaude(msg, ts, o) {
  const key = o.stage || 'main';
  if (msg.type === 'system' && msg.subtype === 'init') {
    return line('sys', `● Session ${String(msg.session_id).slice(0, 8)} · model ${msg.model} · ${msg.cwd}`, ts, o);
  }
  if (msg.type === 'assistant') {
    const m = msg.message || {};
    if (m.id && m.usage) {
      if (!state.liveTurn.has(key)) state.liveTurn.set(key, new Map());
      state.liveTurn.get(key).set(m.id, m.usage);
      const r = currentRun(); if (r) renderStats(r);
    }
    for (const c of m.content || []) {
      if (!c || typeof c !== 'object') continue;
      if (c.type === 'text' && typeof c.text === 'string' && c.text.trim()) line('text', md(stripNeedsBlock(c.text)), ts, { ...o, html: true });
      else if (c.type === 'tool_use') { state.toolNames.set(c.id, c.name); line('tool', `⚙ ${c.name}  ${summarizeInput(c.input)}`, ts, o); }
    }
    return;
  }
  if (msg.type === 'user') {
    for (const c of msg.message?.content || []) {
      if (c.type !== 'tool_result') continue;
      const text = toolResultText(c.content);
      const d = document.createElement('details');
      d.className = 'toolres';
      if (o.stage) d.dataset.stage = o.stage;
      if (o.turn) d.dataset.turn = o.turn;
      const s = document.createElement('summary');
      s.textContent = `${c.is_error ? '✗' : '↳'} ${state.toolNames.get(c.tool_use_id) || 'result'}: ${text.split('\n')[0].slice(0, 120)}`;
      if (c.is_error) s.style.color = 'var(--err)';
      const pre = document.createElement('pre');
      pre.textContent = text.length > 20000 ? text.slice(0, 20000) + '\n… (truncated)' : text;
      d.append(s, pre);
      append(d, ts);
    }
    return;
  }
  if (msg.type === 'result') {
    state.liveTurn.delete(key);
    const u = msg.usage || {};
    const tok = (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    const ok = !msg.is_error;
    line(`result ${ok ? 'ok' : 'bad'}`,
      `${ok ? '✔ Turn finished' : `✗ Turn failed (${msg.subtype})`} · ${msg.num_turns ?? '?'} steps · ${msg.duration_ms ? fmtDur(msg.duration_ms) : ''} · ` +
      `${fmtNum(tok)} tokens (in ${fmtNum(u.input_tokens)}, out ${fmtNum(u.output_tokens)}, cache r ${fmtNum(u.cache_read_input_tokens)} / w ${fmtNum(u.cache_creation_input_tokens)})`, ts, o);
  }
}

// ---------- v2: changes under each message, questions, permission requests ----------
const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const STATUS_WORD = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed' };
/** The fenced needs-input block is shown as a question card, so hide the raw JSON in the message text. */
function stripNeedsBlock(text) {
  return String(text).replace(/```needs-input[\s\S]*?(```|$)/g, '').trimEnd() || '(question below)';
}
function sumTotals(files) {
  return (files || []).reduce((t, f) => ({ files: t.files + 1, add: t.add + (Number(f.add) || 0), del: t.del + (Number(f.del) || 0) }), { files: 0, add: 0, del: 0 });
}
function stageLabel(stage) {
  const s = stage && state.stageInfo.get(stage);
  return s ? `${s.icon || ''} ${s.name}${s.label ? ` · ${s.label}` : ''}`.trim() : '';
}
const diffLayout = () => (LS.get('cc.diffLayout') === 'unified' ? 'unified' : 'split');

/** Plain coloured diff, used until / unless DiffView (diff.js) is loaded. */
function plainDiffHtml(patch) {
  if (!patch || !String(patch).trim()) return '<div class="empty small">No textual changes.</div>';
  const lines = String(patch).split('\n');
  const shown = lines.length > 6000 ? lines.slice(0, 6000).concat(['… (diff truncated in this view)']) : lines;
  return `<div class="diff">${shown.map((l) => {
    const cls = l.startsWith('diff ') ? 'f' : l.startsWith('+++') || l.startsWith('---') || l.startsWith('index ') || l.startsWith('new file') || l.startsWith('deleted file') ? 'm'
      : l.startsWith('@@') ? 'h' : l.startsWith('+') ? 'a' : l.startsWith('-') ? 'd' : '';
    return `<div class="${cls}">${esc(l) || ' '}</div>`;
  }).join('')}</div>`;
}
function fileChipsHtml(files, max = 8) {
  const t = sumTotals(files);
  const chips = files.slice(0, max).map((f) => `<button type="button" class="file-chip" data-path="${esc(f.path)}" title="${esc(`${STATUS_WORD[f.status] || 'changed'}: ${f.oldPath ? `${f.oldPath} → ` : ''}${f.path}`)}">
      <span class="fs st-${esc(f.status || 'M')}">${esc(f.status || 'M')}</span><span class="fp">${esc(f.path)}</span>${f.binary ? '<span class="muted">binary</span>' : `<span class="add">+${Number(f.add) || 0}</span><span class="del">−${Number(f.del) || 0}</span>`}</button>`).join('');
  return `<div class="chg-sum"><span class="chg-count">${plural(t.files, 'file')} changed</span><span class="add">+${t.add}</span><span class="del">−${t.del}</span></div>
    <div class="file-chips">${chips}${files.length > max ? `<span class="file-chip more">+${files.length - max} more</span>` : ''}</div>`;
}
function summaryHtml(files) {
  try { if (window.DiffView?.renderSummary) return window.DiffView.renderSummary(files); } catch (e) { console.warn('DiffView.renderSummary failed', e); }
  return fileChipsHtml(files);
}
/** Render a patch with DiffView (VS Code-like) or the plain fallback. Returns the controller (or null). */
function renderDiffInto(box, patch, opts = {}) {
  if (window.DiffView?.render) {
    try {
      box.innerHTML = '';
      return window.DiffView.render(box, patch || '', { layout: diffLayout(), fileTree: true, collapseAfter: 400, ...opts });
    } catch (e) { console.warn('DiffView.render failed, showing plain diff', e); }
  }
  box.innerHTML = plainDiffHtml(patch);
  return null;
}

async function getTurnPatch(turn) {
  const key = `${state.currentId}:${turn}`;
  if (state.patchCache.has(key)) return state.patchCache.get(key);
  const d = await api(`/api/runs/${state.currentId}/turns/${encodeURIComponent(turn)}/diff`);
  const patch = String(d.patch || '');
  state.patchCache.set(key, patch);
  return patch;
}
/** Only one file's section of a unified diff (for the plain fallback viewer). */
function patchOfFile(patch, path) {
  const parts = String(patch).split(/(?=^diff --git )/m);
  const hit = parts.find((p) => p.split('\n')[0].includes(` b/${path}`) || p.split('\n')[0].endsWith(path));
  return hit || patch;
}
async function openTurnDiff(turn, stage, path) {
  try {
    const patch = await getTurnPatch(turn);
    const who = stageLabel(stage);
    const title = `Changes${who ? ` by ${who}` : ''} · ${turn}${path ? ` · ${path}` : ''}`;
    openDiffModal(patch, title, path);
  } catch (e) { fail(e); }
}
function openDiffModal(patch, title, path) {
  if (window.DiffView?.openModal) {
    try {
      window.DiffView.openModal(patch, { title, focusPath: path || null });
      return;
    } catch (e) { console.warn('DiffView.openModal failed, using the plain viewer', e); }
  }
  let dlg = $('#diffDialog');
  if (!dlg) {
    dlg = document.createElement('dialog');
    dlg.id = 'diffDialog'; dlg.className = 'wide diff-dialog';
    dlg.innerHTML = '<form method="dialog"><div class="dd-head"><h2 id="ddTitle"></h2><button class="ghost small" value="close">Close</button></div><div id="ddBody" class="dd-body"></div></form>';
    document.body.appendChild(dlg);
  }
  $('#ddTitle', dlg).textContent = title;
  $('#ddBody', dlg).innerHTML = plainDiffHtml(path ? patchOfFile(patch, path) : patch);
  dlg.showModal();
}

function renderChangeCard(ev) {
  const files = (Array.isArray(ev.files) ? ev.files : []).filter((f) => f && typeof f.path === 'string');
  if (!files.length) return;
  const turn = String(ev.turn || '');
  const card = document.createElement('div');
  card.className = 'ev chg-card';
  if (ev.stage) card.dataset.stage = ev.stage;
  if (turn) card.dataset.turn = turn;
  const who = ev.stage ? `<span class="who" style="--c:${stageColor(ev.stage)}">${esc(stageLabel(ev.stage) || ev.stage)}</span>` : '';
  const mode = ev.mode === 'tools' ? '<span class="chg-mode" title="This folder is not a git repo: the diff is rebuilt from Claude\'s edit tool calls">from edits</span>'
    : ev.mode === 'git' ? '<span class="chg-mode" title="Exact change of this message, measured with git">git</span>' : '';
  card.innerHTML = `<div class="chg-head"><span class="chg-ico" aria-hidden="true">✎</span><b>Changes in this message</b>${who}${mode}<span class="spacer"></span>
      ${turn ? `<button type="button" class="small ghost" data-act="inline" aria-expanded="false">Show diff ▾</button><button type="button" class="small" data-act="modal">View diff</button>` : ''}</div>
    <div class="chg-files">${summaryHtml(files)}</div><div class="chg-inline hidden"></div>`;
  if (turn) {
    card.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-act]');
      const chip = !btn && e.target.closest('[data-path], [data-file]');
      if (chip) { e.preventDefault(); return openTurnDiff(turn, ev.stage, chip.dataset.path || chip.dataset.file); }
      if (!btn) return;
      if (btn.dataset.act === 'modal') return openTurnDiff(turn, ev.stage, null);
      const box = $('.chg-inline', card);
      const open = box.classList.toggle('hidden') === false;
      btn.textContent = open ? 'Hide diff ▴' : 'Show diff ▾';
      btn.setAttribute('aria-expanded', String(open));
      if (open && !box.dataset.loaded) {
        box.innerHTML = '<div class="empty small"><span class="mini-spin"></span> Loading diff…</div>';
        try { const patch = await getTurnPatch(turn); renderDiffInto(box, patch, { layout: 'unified', fileTree: false, collapseAfter: 300 }); box.dataset.loaded = '1'; }
        catch (err) { box.innerHTML = `<div class="empty small">Could not load the diff: ${esc(err.message)}</div>`; }
      }
    });
  }
  append(card, ev.ts);
}

// ----- questions (needs_input) -----
function askSummary(ni) {
  if (!ni) return '';
  if (ni.kind === 'permission' || ni.denials?.length) return `Blocked: ${(ni.denials || []).map((d) => d.summary || d.tool).join(', ')}`;
  const q = (ni.questions || [])[0];
  return q ? `${q.header ? `${q.header}: ` : ''}${q.question || ''}` : String(ni.text || '').slice(0, 140);
}
function askCardBase(ev, cls) {
  const card = document.createElement('div');
  card.className = `ev ask ${cls}`;
  if (ev.stage) card.dataset.stage = ev.stage;
  if (ev.turn) card.dataset.turn = ev.turn;
  card.dataset.ask = 'pending';
  card.dataset.askStage = ev.stage || '';
  card.dataset.askId = String(ev.seq ?? ev.ts ?? '');
  card.dataset.who = ev.stage ? stageLabel(ev.stage) || 'An agent' : 'Claude';
  return card;
}
function renderAskCard(ev) {
  const qs = (Array.isArray(ev.questions) ? ev.questions : []).filter((q) => q && (q.question || q.header));
  const heuristic = ev.source === 'heuristic' || !qs.length;
  const who = ev.stage ? stageLabel(ev.stage) || 'An agent' : 'Claude';
  const sendIco = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';
  if (heuristic) {
    // Free-text question: shown exactly as Claude asked it and answered in place (no pre-written answers).
    const card = askCardBase(ev, 'ask-card soft');
    card.innerHTML = `<div class="ask-head"><span class="ask-ico" aria-hidden="true">?</span><b>${esc(who)} is asking</b><span class="spacer"></span><span class="ask-state">waiting for you</span></div>
      <div class="ask-body"><div class="ask-text md">${md(String(ev.text || qs[0]?.question || 'Claude has a question.').slice(-1500))}</div>
      <div class="ask-free"><textarea class="ask-note" rows="2" maxlength="4000" placeholder="Type your answer…  (Enter to send · Shift+Enter for a new line)" aria-label="Your answer"></textarea>
        <button type="button" class="primary icon-btn ask-send" data-act="send" title="Send answer" aria-label="Send answer">${sendIco}</button></div>
      <div class="ask-actions"><span class="ask-msg muted"></span></div></div>
      <div class="ask-done"></div>`;
    const send = () => {
      const text = $('.ask-note', card).value.trim();
      if (!text) { $('.ask-msg', card).textContent = 'Type an answer first.'; $('.ask-note', card).focus(); return; }
      submitAsk(card, ev, { answers: {}, note: text, text });
    };
    card.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b || b.disabled) return;
      if (b.dataset.act === 'expand') return card.classList.toggle('expanded');
      if (b.dataset.act === 'send') send();
    });
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && e.target.classList.contains('ask-note')) { e.preventDefault(); send(); }
    });
    append(card, ev.ts);
    return bannerSoon();
  }
  // Structured questions (AskUserQuestion), laid out like Claude Code in VS Code: one tab per question, numbered
  // options, a "Type something" line, and the keyboard: 1–9 picks, ↑/↓ moves, Tab / Shift+Tab switch questions.
  const card = askCardBase(ev, 'ask-card claude-ask');
  const many = qs.length > 1;
  const qHtml = qs.map((q, i) => {
    const qid = String(q.id || `q${i + 1}`);
    const multi = Boolean(q.multiSelect);
    const opts = (Array.isArray(q.options) ? q.options : []).filter((o) => o && (o.label || typeof o === 'string')).map((o) => (typeof o === 'string' ? { label: o } : o));
    return `<fieldset class="ask-q${i ? ' hidden' : ''}" data-qid="${esc(qid)}" data-multi="${multi ? 1 : 0}">
      <legend><span class="ask-qt">${esc(q.question || q.header || '')}</span>${multi ? '<span class="muted ask-multi">choose any</span>' : ''}</legend>
      ${opts.length ? `<div class="ask-opts" role="${multi ? 'group' : 'radiogroup'}">${opts.map((o, k) => `<button type="button" class="ask-opt${multi ? ' multi' : ''}" role="${multi ? 'checkbox' : 'radio'}" aria-checked="false" data-label="${esc(o.label)}">
          <span class="ao-n" aria-hidden="true">${k + 1}</span><span class="ao-mark" aria-hidden="true"></span><span class="ao-txt"><span class="ao-t">${esc(o.label)}</span>${o.description ? `<span class="ao-d">${esc(o.description)}</span>` : ''}</span></button>`).join('')}</div>` : ''}
      <label class="ask-type"><span class="ao-n" aria-hidden="true">${opts.length + 1}</span><input class="ask-other" type="text" maxlength="2000" placeholder="${opts.length ? 'Type something…' : 'Type your answer…'}" aria-label="Your own answer for: ${esc(q.question || q.header || '')}"></label>
    </fieldset>`;
  }).join('');
  const tabs = many
    ? `<div class="ask-tabs" role="tablist">${qs.map((q, i) => `<button type="button" role="tab" class="ask-tab${i ? '' : ' on'}" data-tab="${i}" aria-selected="${!i}"><span class="at-mark" aria-hidden="true"></span>${esc(String(q.header || `Question ${i + 1}`).slice(0, 40))}</button>`).join('')}</div>`
    : qs[0].header ? `<div class="ask-tabs single"><span class="ask-chip">${esc(String(qs[0].header).slice(0, 40))}</span></div>` : '';
  card.innerHTML = `<div class="ask-head"><span class="ask-ico" aria-hidden="true">?</span><b>${esc(who)} is asking</b>${many ? `<span class="muted">${plural(qs.length, 'question')}</span>` : ''}<span class="spacer"></span><span class="ask-state">waiting for you</span></div>
    <div class="ask-body">${tabs}${qHtml}
      <div class="ask-free"><textarea class="ask-note" rows="1" maxlength="4000" placeholder="Anything else Claude should know? (optional)" aria-label="Extra note"></textarea>
        <button type="button" class="primary icon-btn ask-send" data-act="send" title="Send answers" aria-label="Send answers">${sendIco}</button></div>
      <div class="ask-actions"><span class="ask-keys muted">${many ? '<kbd>Tab</kbd> next question · ' : ''}<kbd>1</kbd>–<kbd>9</kbd> pick · <kbd>↑</kbd><kbd>↓</kbd> move · <kbd>Enter</kbd> send</span><span class="ask-msg muted"></span></div></div>
    <div class="ask-done"></div>`;
  const panels = () => $$('.ask-q', card);
  const activeIdx = () => Math.max(0, panels().findIndex((fs) => !fs.classList.contains('hidden')));
  const answered = (fs) => Boolean($('.ask-opt[aria-checked="true"]', fs) || $('.ask-other', fs).value.trim());
  const syncTabs = () => { for (const t of $$('.ask-tab', card)) t.classList.toggle('done', answered(panels()[Number(t.dataset.tab)])); };
  const show = (i, focus = true) => {
    const all = panels();
    i = Math.max(0, Math.min(all.length - 1, i));
    all.forEach((fs, k) => fs.classList.toggle('hidden', k !== i));
    for (const t of $$('.ask-tab', card)) { const on = Number(t.dataset.tab) === i; t.classList.toggle('on', on); t.setAttribute('aria-selected', String(on)); }
    if (focus) ($('.ask-opt[aria-checked="true"]', all[i]) || $('.ask-opt', all[i]) || $('.ask-other', all[i]))?.focus({ preventScroll: true });
  };
  const next = () => { const i = activeIdx(); if (i < panels().length - 1) show(i + 1); else $('.ask-note', card).focus(); };
  const pick = (opt) => {
    const fs = opt.closest('.ask-q');
    const multi = fs.dataset.multi === '1';
    const on = opt.getAttribute('aria-checked') !== 'true';
    if (!multi) for (const o of $$('.ask-opt', fs)) o.setAttribute('aria-checked', 'false');
    opt.setAttribute('aria-checked', String(multi ? on : true));
    if (!multi) $('.ask-other', fs).value = '';
    fs.classList.remove('missing');
    syncTabs();
    if (!multi && many) setTimeout(next, 120); // like Claude Code: a single choice moves on to the next question
  };
  const send = () => {
    const answers = {}, lines = [], missing = [];
    for (const [i, fs] of panels().entries()) {
      const q = qs[i];
      const picked = $$('.ask-opt[aria-checked="true"]', fs).map((o) => o.dataset.label);
      const other = $('.ask-other', fs).value.trim();
      let a;
      if (fs.dataset.multi === '1') { a = other ? [...picked, other] : picked; if (!a.length) a = null; }
      else a = other || picked[0] || null;
      if (!a) { missing.push(i); continue; }
      answers[fs.dataset.qid] = a;
      lines.push(`${q.header || q.question}: ${Array.isArray(a) ? a.join(', ') : a}`);
    }
    panels().forEach((fs, i) => fs.classList.toggle('missing', missing.includes(i)));
    for (const t of $$('.ask-tab', card)) t.classList.toggle('missing', missing.includes(Number(t.dataset.tab)));
    if (missing.length) {
      $('.ask-msg', card).textContent = missing.length === 1 ? 'Answer the highlighted question.' : `Answer the ${missing.length} highlighted questions.`;
      show(missing[0]);
      return;
    }
    const note = $('.ask-note', card).value.trim();
    submitAsk(card, ev, { answers, note, text: lines.join('\n') + (note ? `\n${note}` : '') });
  };
  card.addEventListener('click', (e) => {
    const opt = e.target.closest('.ask-opt');
    if (opt && !opt.disabled) return pick(opt);
    const t = e.target.closest('.ask-tab');
    if (t && !t.disabled) return show(Number(t.dataset.tab));
    const b = e.target.closest('button[data-act]');
    if (!b || b.disabled) return;
    if (b.dataset.act === 'expand') return card.classList.toggle('expanded');
    if (b.dataset.act === 'send') send();
  });
  card.addEventListener('keydown', (e) => {
    if (card.dataset.ask !== 'pending') return;
    const fs = panels()[activeIdx()];
    if (e.key === 'Tab' && many && fs.contains(e.target)) {
      e.preventDefault();
      if (e.shiftKey) show(activeIdx() - 1); else next();
      return;
    }
    if (e.key === 'Enter' && e.target.classList.contains('ask-other')) { e.preventDefault(); if (many && activeIdx() < panels().length - 1) next(); else send(); return; }
    if (e.key === 'Enter' && !e.shiftKey && e.target.classList.contains('ask-note')) { e.preventDefault(); send(); return; }
    if (e.target.matches('input, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
    const items = [...$$('.ask-opt', fs), $('.ask-other', fs)];
    if (/^[1-9]$/.test(e.key)) {
      const el = items[Number(e.key) - 1];
      if (!el) return;
      e.preventDefault();
      el.focus({ preventScroll: true });
      if (el.classList.contains('ask-opt')) pick(el);
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const at = items.indexOf(document.activeElement);
      e.preventDefault();
      items[Math.max(0, Math.min(items.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))]?.focus();
    }
  });
  card.addEventListener('input', (e) => {
    const f = e.target.closest('.ask-q');
    if (f && e.target.value.trim()) {
      f.classList.remove('missing');
      if (f.dataset.multi !== '1') for (const o of $$('.ask-opt', f)) o.setAttribute('aria-checked', 'false');
    }
    syncTabs();
  });
  bannerSoon();
  append(card, ev.ts);
}
function focusReply(stage) {
  if (stage && !$('#replyTarget').classList.contains('hidden') && [...$('#replyTarget').options].some((o) => o.value === stage)) {
    $('#replyTarget').value = stage; state.replyPinned = true;
    const r = currentRun(); if (r) renderReplyTarget(r);
  }
  $('#replyText').focus();
}
/** Formats the answers as a readable reply too, for servers without /answer. */
function answersAsText(ev, answers, note) {
  const qs = ev.questions || [];
  const rows = Object.entries(answers).map(([id, a]) => {
    const q = qs.find((x, i) => String(x.id || `q${i + 1}`) === id) || {};
    return `- ${q.header ? `${q.header} — ` : ''}${q.question || id}: ${Array.isArray(a) ? a.join(', ') : a}`;
  });
  return [rows.length ? `Answers to your questions:\n${rows.join('\n')}` : '', note || ''].filter(Boolean).join('\n\n');
}
async function submitAsk(card, ev, { answers, note, text }) {
  const run = currentRun();
  if (!run) return;
  const permissionMode = $('#replyPerm').value || run.permissionMode;
  if (!confirmBypass(permissionMode)) return;
  const ctl = $$('button, input, textarea', card);
  ctl.forEach((b) => { b.disabled = true; });
  const msg = $('.ask-msg', card);
  if (msg) msg.textContent = 'Sending…';
  const body = { stageId: ev.stage || undefined, answers, note: note || undefined, permissionMode };
  try {
    let res;
    try { res = await post(`/api/runs/${state.currentId}/answer`, body); }
    catch (e) {
      if (e.status !== 404 && e.status !== 405) throw e;
      res = await post(`/api/runs/${state.currentId}/reply`, { message: answersAsText(ev, answers, note), permissionMode, stageId: ev.stage || undefined });
    }
    setAskAnswered(card, text);
    if (res?.id) upsertRun(res);
    scheduleHeader();
  } catch (e) {
    ctl.forEach((b) => { b.disabled = false; });
    if (msg) msg.textContent = e.message;
    fail(e);
  }
}
function setAskAnswered(card, text) {
  if (card.dataset.ask === 'answered' && !text) return;
  card.dataset.ask = 'answered';
  card.classList.add('answered');
  card.classList.remove('expanded');
  for (const el of $$('button, input, textarea, select', card)) el.disabled = true;
  const done = $('.ask-done', card);
  if (done && (text || !done.textContent)) {
    done.innerHTML = `<span class="ok-mark" aria-hidden="true">✔</span><b>Answered</b>${text ? `<span class="ans">${esc(String(text).slice(0, 600))}</span>` : ''}<span class="spacer"></span>
      <button type="button" class="ghost small" data-act="expand">${card.classList.contains('perm-card') ? 'Show details' : 'Show question'}</button>`;
  }
  const st = $('.ask-state', card);
  if (st) st.textContent = 'answered';
  if (askModal.card === card) closeAskModal({ answered: true });
  const r = currentRun(); if (r) renderNeedsBanner(r);
}
function pendingAsks(stage) {
  return $$('#log .ask[data-ask="pending"], #askModal .ask[data-ask="pending"]').filter((c) => stage === undefined || c.dataset.askStage === (stage || ''));
}
function markAsksAnswered(stage, text) {
  const reply = text.replace(/^\[to [^\]]*\]\s*/, '').replace(/^Answers to your questions:\s*/i, '').slice(0, 600);
  for (const c of pendingAsks(stage)) {
    // a permission card closed by some other reply: say so instead of repeating that reply
    const granted = /^Permission granted for:/i.test(reply);
    setAskAnswered(c, c.classList.contains('perm-card') && !granted ? 'Closed by your reply (no extra permissions granted)' : reply);
  }
}
function resolveAsks(stage, turn) {
  for (const c of pendingAsks(stage)) if (!turn || c.dataset.turn === turn) setAskAnswered(c, '');
}
/** Disable the answer buttons while the agent that asked is busy (the server would refuse the reply). */
function syncAskCards(run) {
  for (const c of pendingAsks()) {
    const st = c.dataset.askStage ? (run.flow?.stages || []).find((s) => s.id === c.dataset.askStage) : null;
    const busy = st ? st.status === 'running' : run.status === 'running' && !run.flow;
    for (const b of $$('.ask-actions button, .ask-opt', c)) b.disabled = busy;
    const msg = $('.ask-msg', c);
    if (msg && busy) msg.textContent = 'Claude is still working: you can answer when it finishes.';
    else if (msg && msg.textContent.startsWith('Claude is still working')) msg.textContent = '';
  }
}

// ----- permission requests -----
function renderPermissionCard(ev) {
  const denials = (Array.isArray(ev.denials) ? ev.denials : []).filter(Boolean);
  if (!denials.length) return;
  const editsOnly = denials.every((d) => EDIT_TOOLS.includes(d.tool));
  const card = askCardBase(ev, 'perm-card');
  const who = ev.stage ? stageLabel(ev.stage) || 'An agent' : 'Claude';
  const items = denials.map((d) => `<li><span class="tool-chip">${esc(d.tool || 'Tool')}</span><span class="perm-sum">${esc(String(d.summary || summarizeInput(d.input)).slice(0, 300))}</span></li>`).join('');
  card.innerHTML = `<div class="ask-head"><span class="ask-ico lock" aria-hidden="true">!</span><b>${esc(who)} needs permission</b><span class="muted">${plural(denials.length, 'action')} blocked</span><span class="spacer"></span><span class="ask-state">waiting for you</span></div>
    <div class="ask-body"><p class="perm-why">Headless runs can't ask for approval, so these were refused:</p><ul class="perm-list">${items}</ul>
      <div class="ask-actions">
        <button type="button" class="primary small" data-act="allow">Allow &amp; retry</button>
        <label class="perm-mode">as <select data-act="mode" aria-label="Permission mode for the retry">
          <option value="acceptEdits"${editsOnly ? ' selected' : ''}>${esc(permLabel('acceptEdits'))}</option>
          <option value="bypassPermissions"${editsOnly ? '' : ' selected'}>${esc(permLabel('bypassPermissions'))}</option></select></label>
        <button type="button" class="ghost small" data-act="deny">Deny, continue without</button>
        <span class="ask-msg muted"></span></div></div>
    <div class="ask-done"></div>`;
  const list = denials.map((d) => d.summary || d.tool).join('; ');
  card.addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b || b.disabled) return;
    if (b.dataset.act === 'expand') return card.classList.toggle('expanded');
    const allow = b.dataset.act === 'allow';
    const permissionMode = allow ? $('select[data-act=mode]', card).value : ($('#replyPerm').value || currentRun()?.permissionMode);
    if (allow && !confirmBypass(permissionMode)) return;
    const message = allow ? `Permission granted for: ${list}. Please retry.`
      : `Permission not granted for: ${list}. Continue without these actions; if one is required, tell me exactly what to run myself.`;
    const ctl = $$('button, select', card);
    ctl.forEach((x) => { x.disabled = true; });
    $('.ask-msg', card).textContent = 'Sending…';
    try {
      const res = await post(`/api/runs/${state.currentId}/reply`, { message, permissionMode, stageId: ev.stage || undefined });
      setAskAnswered(card, allow ? `Allowed (${permissionMode}) and asked to retry` : 'Denied: continue without these actions');
      if (res?.id) upsertRun(res);
      scheduleHeader();
    } catch (err) { ctl.forEach((x) => { x.disabled = false; }); $('.ask-msg', card).textContent = err.message; fail(err); }
  });
  append(card, ev.ts);
  bannerSoon();
}
/** Cards arrive in bursts while the history replays: refresh the banner once afterwards. */
const bannerSoon = throttled(() => { const r = currentRun(); if (r) { renderNeedsBanner(r); syncAskCards(r); } }, 150);

// ----- full-screen popup when an agent asks something -----
// The real card (question or permission) is moved into the popup, so its buttons work as in the log; it goes back to
// its place in the log when it is answered or the user clicks "Answer later" (that card then doesn't pop up again).
const askModal = { card: null, holder: null, dismissed: new Set(), lastFocus: null, timer: 0 };
const askKey = (c) => `${state.currentId}|${c.dataset.askStage || ''}|${c.dataset.turn || ''}|${c.dataset.askId || ''}`;

function askModalEl() {
  let m = $('#askModal');
  if (m) return m;
  m = document.createElement('div');
  m.id = 'askModal';
  m.className = 'ask-modal hidden';
  m.setAttribute('role', 'dialog');
  m.setAttribute('aria-modal', 'true');
  m.setAttribute('aria-labelledby', 'amTitle');
  m.innerHTML = `<div class="am-backdrop"></div>
    <div class="am-panel">
      <div class="am-hero"><span class="am-pulse" aria-hidden="true"><span class="am-ico" id="amIco">?</span></span>
        <div class="grow"><div class="am-kicker" id="amKicker"></div><h2 id="amTitle"></h2><p class="am-sub" id="amSub"></p></div>
        <button type="button" class="ghost small am-later" id="amLater" title="Close the popup; the card stays in the log (Esc)">Answer later</button></div>
      <div class="am-allow" id="amAllow"></div>
      <div class="am-body" id="amBody"></div>
      <div class="am-sent" aria-hidden="true"><span class="am-sent-ico">✔</span><b>Sent</b></div>
    </div>`;
  document.body.append(m);
  $('#amLater', m).onclick = () => closeAskModal({ later: true });
  $('.am-backdrop', m).onclick = () => closeAskModal({ later: true });
  m.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeAskModal({ later: true }); return; }
    if (e.key !== 'Tab') return; // keep focus inside the popup
    const f = $$('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href]', m).filter((x) => x.offsetParent);
    if (!f.length) return;
    if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f.at(-1).focus(); }
    else if (!e.shiftKey && document.activeElement === f.at(-1)) { e.preventDefault(); f[0].focus(); }
  });
  return m;
}

/** "What you are allowing": the blocked actions and what the chosen mode lets the agent do, or where an answer goes. */
function renderAskAllow(card) {
  const box = $('#amAllow');
  const who = card.dataset.who || 'Claude';
  if (card.classList.contains('perm-card')) {
    const sel = $('select[data-act=mode]', card);
    const mode = sel?.value || 'acceptEdits';
    const acts = $$('.perm-list li', card).map((li) => `<li><span class="tool-chip">${esc($('.tool-chip', li)?.textContent || 'Tool')}</span><span>${esc($('.perm-sum', li)?.textContent || '')}</span></li>`).join('');
    box.innerHTML = `<div class="am-sec"><span class="am-sec-t">What ${esc(who)} wants to do</span><ul class="am-acts">${acts}</ul></div>
      <div class="am-sec am-grant${DANGER_MODES.includes(mode) ? ' danger' : ''}"><span class="am-sec-t">If you click “Allow &amp; retry”, you allow</span>
        <p><b>${esc(permLabel(mode))}</b> for this agent's retry. ${esc(PERM_HINTS[mode] || '')}</p>
        <p class="muted">“Deny” lets it continue without these actions.</p></div>`;
  } else {
    const mode = $('#replyPerm').value || currentRun()?.permissionMode;
    box.innerHTML = `<div class="am-sec am-grant${DANGER_MODES.includes(mode) ? ' danger' : ''}"><span class="am-sec-t">When you answer</span>
      <p>Your answer goes to <b>${esc(who)}</b>, which then continues with <b>${esc(permLabel(mode))}</b> permissions. ${esc(PERM_HINTS[mode] || '')}</p></div>`;
  }
}

function openAskModal(card) {
  const m = askModalEl();
  clearTimeout(askModal.timer);
  const perm = card.classList.contains('perm-card');
  const who = card.dataset.who || 'Claude';
  askModal.lastFocus = document.activeElement;
  askModal.card = card;
  askModal.holder = document.createElement('div');
  askModal.holder.className = 'ev am-holder';
  askModal.holder.innerHTML = `<span class="ask-ico${perm ? ' lock' : ''}" aria-hidden="true">${perm ? '!' : '?'}</span><span>${esc(who)} ${perm ? 'needs permission' : 'asked a question'}: shown in the popup.</span>`;
  card.replaceWith(askModal.holder);
  $('#amBody').replaceChildren(card);
  m.classList.toggle('perm', perm);
  $('#amIco').textContent = perm ? '!' : '?';
  $('#amKicker').textContent = perm ? 'Permission needed' : 'Question for you';
  $('#amTitle').textContent = perm ? `${who} wants to do something it isn't allowed to yet` : `${who} needs your input`;
  $('#amSub').textContent = perm ? 'Read what it wants to do, then allow or deny.' : 'Answer below and the agent continues.';
  renderAskAllow(card);
  const sel = $('select[data-act=mode]', card);
  if (sel) sel.onchange = () => renderAskAllow(card);
  m.classList.remove('hidden', 'closing', 'sent');
  void m.offsetWidth; // restart the entrance animation
  m.classList.add('open');
  document.body.classList.add('am-lock');
  setTimeout(() => ($('.ask-opt:not(:disabled), button.primary:not(:disabled), .ask-actions button:not(:disabled)', card) || $('#amLater'))?.focus({ preventScroll: true }), 60);
}

/** answered: show "Sent" first. later: don't pop this card up again. instant: no animation (leaving the run). */
function closeAskModal({ answered = false, later = false, instant = false } = {}) {
  const m = $('#askModal');
  const card = askModal.card;
  if (!m || !card) return;
  if (later) askModal.dismissed.add(askKey(card));
  const finish = () => {
    if (askModal.card !== card) return;
    if (askModal.holder?.isConnected) askModal.holder.replaceWith(card);
    else card.remove(); // the run was closed: its log is gone
    askModal.card = null; askModal.holder = null;
    m.classList.add('hidden'); m.classList.remove('open', 'closing', 'sent');
    document.body.classList.remove('am-lock');
    if (!instant) {
      try { askModal.lastFocus?.focus?.({ preventScroll: true }); } catch { /* ignore */ }
      const r = currentRun(); if (r) maybeAskModal(r); // another agent may be waiting too
    }
  };
  clearTimeout(askModal.timer);
  if (instant || matchMedia('(prefers-reduced-motion: reduce)').matches) return finish();
  if (answered) { m.classList.add('sent'); askModal.timer = setTimeout(() => { m.classList.add('closing'); askModal.timer = setTimeout(finish, 260); }, 750); }
  else { m.classList.add('closing'); askModal.timer = setTimeout(finish, 260); }
}

/** Pop up the newest question / permission request of the open run, when the agent that asked is waiting. */
function maybeAskModal(run) {
  if (askModal.card || !run || run.id !== state.currentId || !location.hash.startsWith('#/run/')) return;
  const n = needsOf(run);
  if (!n) return;
  const card = pendingAsks(n.stage || '').filter((c) => c.closest('#log')).at(-1);
  if (!card || askModal.dismissed.has(askKey(card))) return;
  const st = card.dataset.askStage ? (run.flow?.stages || []).find((s) => s.id === card.dataset.askStage) : null;
  if (st ? st.status === 'running' : run.status === 'running' && !run.flow) return; // still working: it can't take an answer yet
  openAskModal(card);
}
window.addEventListener('hashchange', () => { if (!location.hash.startsWith('#/run/')) closeAskModal({ instant: true }); });

// ----- "needs your input" banner above the reply box -----
function renderNeedsBanner(run) {
  queueMicrotask(() => maybeAskModal(run));
  const banner = $('#needsBanner');
  const n = needsOf(run);
  const cards = pendingAsks();
  let title = '', sub = '', stage = null;
  if (n) {
    title = needsLabel(run);
    stage = n.stage;
    const st = stage && (run.flow?.stages || []).find((s) => s.id === stage);
    const ni = st?.needsInput || null;
    const card = pendingAsks(stage || null).filter((c) => c.classList.contains('ask-card')).at(-1);
    const qn = ni?.questions?.length || (card ? $$('.ask-q', card).length : 0);
    sub = n.kind === 'permission' ? `${plural(ni?.denials?.length || 1, 'action')} blocked · approve or deny in the card`
      : qn ? `${plural(qn, 'question')} · answer in the card, or type below` : 'Answer in the card, or type below';
    if (st) sub += ` · replies go to ${st.name}`;
  } else if (cards.length && run.status !== 'running') {
    const c = cards.at(-1);
    stage = c.dataset.askStage || null;
    title = `${stage ? stageLabel(stage) : 'Claude'} ${c.classList.contains('perm-card') ? 'needs your permission' : 'needs your input'}`;
    sub = 'Answer in the card, or type below';
  }
  banner.classList.toggle('hidden', !title);
  if (!title) return;
  $('#nbTitle').textContent = title;
  $('#nbSub').textContent = sub;
  banner.dataset.stage = stage || '';
}
$('#nbJump').onclick = () => {
  const stage = $('#needsBanner').dataset.stage || '';
  if (state.stageFilter && state.stageFilter !== stage) setStageFilter(stage || null);
  const card = pendingAsks(stage).at(-1) || pendingAsks().at(-1);
  if (card && !askModal.card && card.closest('#log')) { askModal.dismissed.delete(askKey(card)); return openAskModal(card); } // reopen the popup
  if (stage) focusReply(stage);
  if (card) {
    card.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    card.classList.remove('flash'); void card.offsetWidth; card.classList.add('flash');
    $('.ask-opt, .ask-other, button', card)?.focus({ preventScroll: true });
  }
};

// ---------- Changes tab: this chat | working tree | by message ----------
function mountGitRun() {
  const box = $('#gitRunBox');
  const run = currentRun();
  if (!window.GitUI?.mountRun || !run) { box.classList.add('hidden'); return; }
  if (box.dataset.run === run.id) return;
  box.dataset.run = run.id;
  box.innerHTML = '';
  box.classList.remove('hidden');
  try { window.GitUI.mountRun(box, run); } catch (e) { console.warn('GitUI.mountRun failed', e); box.classList.add('hidden'); }
}
function setChangesScope(scope) {
  state.changesScope = scope;
  for (const b of $$('#changesScope button')) { const on = b.dataset.scope === scope; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); }
  loadChanges();
}
for (const b of $$('#changesScope button')) b.onclick = () => setChangesScope(b.dataset.scope);

async function loadChanges() {
  const box = $('#changes');
  const runId = state.currentId, scope = state.changesScope;
  if (!runId) return;
  mountGitRun();
  if (state.diffCtrl) { try { state.diffCtrl.destroy?.(); } catch { /* ignore */ } state.diffCtrl = null; }
  state.turnCtrls = [];
  box.innerHTML = '<div class="empty"><span class="mini-spin"></span> Loading changes…</div>';
  $('#changesInfo').textContent = '';
  try {
    if (scope === 'turns') return await renderTurnList(box, runId);
    const c = await api(`/api/runs/${runId}/changes${scope === 'chat' ? '?scope=chat' : ''}`);
    if (state.currentId !== runId || state.changesScope !== scope) return;
    const fallback = scope === 'chat' && c.scope !== 'chat';
    const files = Array.isArray(c.files) ? c.files : [];
    const patch = String(c.patch ?? c.diff ?? '');
    if (c.isRepo === false && !patch.trim() && !files.length) {
      box.innerHTML = `<div class="empty">${esc(c.message || c.note || 'This folder is not a git repository.')}</div>`;
      return;
    }
    const t = c.totals || sumTotals(files);
    $('#changesInfo').textContent = scope === 'chat' && !fallback
      ? `${plural(files.length, 'file')} changed by this chat · +${t.add || 0} −${t.del || 0}${c.mode === 'tools' ? (c.isRepo ? ' · combined from each message\'s changes' : ' · rebuilt from Claude\'s edits (not a git repo)') : ''}`
      : `${plural(files.length, 'changed file')} in the working tree vs HEAD${t.add || t.del ? ` · +${t.add || 0} −${t.del || 0}` : ''}`;
    const notes = [fallback ? 'This server does not track per-chat changes yet, so the working tree is shown.' : '', c.note || ''].filter(Boolean);
    if (!files.length && !patch.trim()) {
      box.innerHTML = notes.map((n) => `<div class="callout">${esc(n)}</div>`).join('') +
        `<div class="empty">${scope === 'chat' && !fallback ? 'This chat has not changed any files yet.' : 'No uncommitted changes in this repository.'}</div>`;
      return;
    }
    box.innerHTML = notes.map((n) => `<div class="callout">${esc(n)}</div>`).join('') + '<div class="diff-host"></div>';
    const host = $('.diff-host', box);
    if (!patch.trim() && files.length) {
      // an older server without "patch": list the files (untracked ones have no diff yet)
      host.innerHTML = `<ul class="file-list">${files.map((f) => `<li><span class="code">${esc(f.code || f.status || '?')}</span>${esc(f.path)}</li>`).join('')}</ul>
        <p class="hint">Only untracked (new) files: they appear in the diff once added to git.</p>`;
      return;
    }
    state.diffCtrl = renderDiffInto(host, patch, { fileTree: true, emptyText: 'No textual changes.' });
    if (!window.DiffView?.render && files.length) host.insertAdjacentHTML('afterbegin', fileChipsHtml(files, 50));
  } catch (e) {
    if (state.currentId !== runId) return;
    box.innerHTML = `<div class="empty">Could not load the changes: ${esc(e.message)}</div>`;
    if (e.status !== 404) fail(e);
  }
}

async function renderTurnList(box, runId) {
  let turns;
  try { turns = await api(`/api/runs/${runId}/turns`); }
  catch (e) {
    if (e.status === 404) { box.innerHTML = '<div class="empty">Changes per message need the updated server (turn tracking).</div>'; return; }
    throw e;
  }
  if (state.currentId !== runId || state.changesScope !== 'turns') return;
  turns = (Array.isArray(turns) ? turns : []).filter((t) => t && t.turn);
  const withFiles = turns.filter((t) => (t.files || []).length);
  $('#changesInfo').textContent = `${plural(turns.length, 'message')} · ${withFiles.length} with file changes`;
  if (!turns.length) { box.innerHTML = '<div class="empty">No messages yet.</div>'; return; }
  box.innerHTML = `<div class="turn-list">${[...turns].reverse().map((t, i) => {
    const files = t.files || [];
    const tot = t.totals || sumTotals(files);
    const who = t.stage ? `${esc(t.icon || '')} ${esc(t.name || t.stage)}${t.label ? ` <span class="muted">· ${esc(t.label)}</span>` : ''}` : '✳ Claude';
    const n = turns.length - i;
    return `<div class="turn-row${files.length ? '' : ' empty-turn'}" data-turn="${esc(t.turn)}">
      <button type="button" class="turn-h" ${files.length ? '' : 'disabled'} aria-expanded="false">
        <span class="chev" aria-hidden="true">▸</span><span class="turn-n">Message ${n}</span><span class="turn-who">${who}</span>
        <span class="muted turn-time">${t.startedAt ? esc(new Date(t.startedAt).toLocaleString()) : ''}</span><span class="spacer"></span>
        ${files.length ? `<span class="turn-files">${plural(files.length, 'file')}</span><span class="add">+${tot.add || 0}</span><span class="del">−${tot.del || 0}</span>` : '<span class="muted">no file changes</span>'}
      </button>
      ${files.length ? `<div class="turn-chips">${files.slice(0, 6).map((f) => `<span class="fp-mini"><span class="fs st-${esc(f.status || 'M')}">${esc(f.status || 'M')}</span>${esc(f.path)}</span>`).join('')}${files.length > 6 ? `<span class="muted">+${files.length - 6} more</span>` : ''}</div>` : ''}
      <div class="turn-body hidden"></div></div>`;
  }).join('')}</div>`;
  for (const row of $$('.turn-row', box)) {
    const btn = $('.turn-h', row);
    btn.onclick = async () => {
      const body = $('.turn-body', row);
      const open = body.classList.toggle('hidden') === false;
      row.classList.toggle('open', open);
      btn.setAttribute('aria-expanded', String(open));
      if (!open || body.dataset.loaded) return;
      body.innerHTML = '<div class="empty small"><span class="mini-spin"></span> Loading diff…</div>';
      try {
        const patch = await getTurnPatch(row.dataset.turn);
        const ctrl = renderDiffInto(body, patch, { fileTree: false, collapseAfter: 300 });
        if (ctrl) state.turnCtrls.push(ctrl);
        body.dataset.loaded = '1';
      } catch (e) { body.innerHTML = `<div class="empty small">Could not load the diff: ${esc(e.message)}</div>`; }
    };
  }
}

// run actions
// Collapse the setup summary + agent tree so the live log gets the room (remembered per browser).
function applyDetails(open) {
  $('.run-header').classList.toggle('collapsed', !open);
  $('#detailsBtn').textContent = open ? 'Hide flow' : 'Show flow';
  $('#detailsBtn').setAttribute('aria-expanded', String(open));
}
applyDetails(LS.get('cc.runDetails') !== 'hidden');
$('#detailsBtn').onclick = () => {
  const open = $('.run-header').classList.contains('collapsed');
  LS.set('cc.runDetails', open ? 'shown' : 'hidden');
  applyDetails(open);
};
$('#stopBtn').onclick = () => post(`/api/runs/${state.currentId}/stop`).catch(fail);
$('#continueBtn').onclick = () => post(`/api/runs/${state.currentId}/continue`).then(upsertRun, fail);
$('#retryBtn').onclick = () => post(`/api/runs/${state.currentId}/retry`).then(upsertRun, fail);
$('#startBtn').onclick = async () => {
  const permissionMode = $('#startPerm').value;
  if (!confirmBypass(permissionMode)) return;
  askNotify();
  try { upsertRun(await post(`/api/runs/${state.currentId}/start`, { permissionMode })); } catch (e) { fail(e); }
};
$('#deleteBtn').onclick = async () => {
  const r = currentRun();
  if (!r || !confirm(`Delete chat "${r.title}" and its log? Code changes in the repo are not touched.`)) return;
  try { await api(`/api/runs/${r.id}`, { method: 'DELETE' }); toast('Chat deleted'); location.hash = '#/new'; } catch (e) { fail(e); }
};
$('#replyForm').onsubmit = async (e) => {
  e.preventDefault();
  const message = $('#replyText').value.trim();
  if (!message || !state.currentId) return;
  const permissionMode = $('#replyPerm').value;
  if (!confirmBypass(permissionMode)) return;
  const stageId = $('#replyTarget').classList.contains('hidden') ? undefined : $('#replyTarget').value;
  try { upsertRun(await post(`/api/runs/${state.currentId}/reply`, { message, permissionMode, stageId })); $('#replyText').value = ''; }
  catch (err) { fail(err); }
};
$('#replyText').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('#replyForm').requestSubmit(); });
$('#logFilter').onchange = (e) => { $('#log').className = `log${e.target.value === 'all' ? '' : ` f-${e.target.value}`}`; };
$('#copyLogBtn').onclick = () => navigator.clipboard.writeText($('#log').innerText).then(() => toast('Log copied'), fail);

// ---------- live agents page ----------
/** Ticket batches: progress per ticket, queue, pause / resume / stop. Progress comes live from the chats. */
async function renderBatches() {
  if (!state.batches || Date.now() - (state.batchesAt || 0) > 15000) {
    try { state.batches = await api('/api/batches'); state.batchesAt = Date.now(); } catch { state.batches = state.batches || []; }
  }
  const byId = new Map(state.runs.map((r) => [r.id, r]));
  const shown = state.batches.filter((b) => (!state.projectFilter || b.projectId === state.projectFilter) &&
    b.runIds.some((id) => byId.has(id)) &&
    (b.runIds.some((id) => ['pending', 'running'].includes(byId.get(id)?.status)) || Date.now() - b.createdAt < 24 * 3600e3)).slice(0, 5);
  $('#batchPanel').innerHTML = shown.map((b) => {
    const chats = b.runIds.map((id) => byId.get(id)).filter(Boolean);
    const n = (st) => chats.filter((r) => st.includes(r.status)).length;
    const running = n(['running']), queued = n(['pending']), done = n(['completed']), waiting = n(['waiting']), failed = n(['failed', 'interrupted', 'stopped']);
    const finished = !running && !queued;
    const pct = chats.length ? Math.round(((done + waiting + failed) / chats.length) * 100) : 0;
    const state_ = b.paused && queued ? '<span class="badge waiting">paused</span>' : finished ? '<span class="badge completed">finished</span>' : '<span class="badge running">working</span>';
    return `<div class="card batch-card">
      <div class="bc-head"><div class="grow"><b>${esc(b.title)}</b> ${state_} ${actionBadge(b.action)} ${projectTag(b.projectId)}
        <div class="muted bc-sub">${MODE_LABEL[b.mode] || b.mode} · ${b.maxParallel} at a time · started ${fmtAgo(b.createdAt)}</div></div>
        <div class="bc-actions">
          ${queued && !b.paused ? `<button class="ghost small" data-batch="${b.id}" data-act="pause" title="Finish the running tickets, do not start queued ones">Pause queue</button>` : ''}
          ${queued && b.paused ? `<button class="primary small" data-batch="${b.id}" data-act="resume">Resume</button>` : ''}
          ${running ? `<button class="danger small" data-batch="${b.id}" data-act="stop" title="Stop the working chats and pause the queue">Stop all</button>` : ''}
        </div></div>
      <div class="bc-progress" title="${pct}% finished"><span style="width:${pct}%"></span></div>
      <div class="bc-counts"><span><i class="dot running"></i>${running} working</span><span><i class="dot pending"></i>${queued} queued</span>
        <span><i class="dot completed"></i>${done} done</span>${waiting ? `<span><i class="dot waiting"></i>${waiting} waiting for you</span>` : ''}${failed ? `<span><i class="dot failed"></i>${failed} failed / stopped</span>` : ''}</div>
      <div class="bc-tickets">${chats.map((r) => `<a class="bc-ticket ${r.status}" href="#/run/${r.id}" title="${esc(r.title)} · ${r.status}">
        <span class="badge ${r.status}">${r.status === 'pending' ? 'queued' : statusText(r)}</span><b>${esc(r.source?.key || '')}</b>
        <span class="bc-sum">${esc(r.title.replace(r.source?.key || '', '').trim())}</span>
        ${r.runningAgents > 1 ? `<span class="muted">${r.runningAgents} sub-agents</span>` : ''}<span class="muted">${fmtNum(totalTokens(r.usage))} tok</span></a>`).join('')}</div>
    </div>`;
  }).join('');
  for (const btn of $$('#batchPanel [data-batch]')) btn.onclick = async () => {
    btn.disabled = true;
    try { await post(`/api/batches/${btn.dataset.batch}/${btn.dataset.act}`, {}); state.batches = null; renderBatches(); } catch (e) { fail(e); btn.disabled = false; }
  };
}

function renderAgents() {
  renderBatches();
  const all = scopedRuns();
  const working = all.reduce((n, r) => n + (r.runningAgents || 0), 0);
  const activeRuns = all.filter((r) => r.runningAgents > 0);
  const tile = (k, v, cls = '') => `<div class="tile ${cls}"><div class="k">${k}</div><div class="v">${v}</div></div>`;
  $('#agentTiles').innerHTML = tile('Agents working now', working) + tile('Chats with working agents', activeRuns.length) +
    tile('Need your input', all.filter((r) => needsOf(r)).length, all.some((r) => needsOf(r)) ? 'need' : '') + tile('Ready / waiting', all.filter((r) => r.status === 'waiting' && !needsOf(r)).length);
  const onlyActive = $('#agentsActiveOnly').checked;
  const list = (onlyActive ? all.filter((r) => r.runningAgents > 0 || r.status === 'running' || needsOf(r)) : all.slice(0, 30))
    .sort((a, b) => Number(Boolean(needsOf(b))) - Number(Boolean(needsOf(a)))); // the ones waiting for you first
  if (!list.length) { $('#agentForest').innerHTML = `<div class="empty">${onlyActive ? 'No agents are working right now.' : 'No chats yet.'}</div>`; renderLiveFlow(); return; }
  // One row per chat; click a row to see its agent flow in a modal (flowbuilder.js), click an agent there to open its log.
  const agentsOf = (r) => (r.flow?.stages || []).filter((s) => !s.supersededBy);
  $('#agentForest').innerHTML = `<ul class="live-list">${list.map((r) => {
    const ag = agentsOf(r);
    return `<li class="live-row${needsOf(r) ? ' needs-input' : ''}${state.liveFlowId === r.id ? ' on' : ''}" data-live="${esc(r.id)}" tabindex="0" role="button" aria-haspopup="dialog" title="Show the agent flow of this chat">
      <span class="lr-main"><b class="lr-title">${esc(r.title)}</b>
        <span class="lr-sub muted">${r.flow?.busy ? `${esc(r.flow.busy)}… · ` : ''}${ag.length ? `${r.runningAgents || 0}/${ag.length} agents working · ` : 'single chat · '}${fmtNum(totalTokens(r.usage))} tok · ${esc(fmtAgo(r.updatedAt))}</span></span>
      ${projectTag(r.projectId)}${statusBadge(r)}
      <span class="lr-go" aria-hidden="true">›</span></li>`;
  }).join('')}</ul>`;
  renderLiveFlow();
}
/** The flow modal of Live agents: redrawn on every update while it is open. */
function renderLiveFlow() {
  const dlg = $('#liveFlowDlg');
  if (!dlg.open) return;
  const r = state.runs.find((x) => x.id === state.liveFlowId);
  if (!r) { dlg.close(); return; }
  $('#lfTitle').textContent = r.title;
  $('#lfMeta').innerHTML = `${statusBadge(r)}${projectTag(r.projectId)}<span class="muted">${fmtNum(totalTokens(r.usage))} tok</span>${r.flow?.busy ? `<span class="muted">${esc(r.flow.busy)}…</span>` : ''}`;
  $('#lfOpen').href = `#/run/${encodeURIComponent(r.id)}`;
  $('#lfFlow').innerHTML = r.flow ? FlowBuilder.runPath(r) : '<p class="muted">This is a single chat with one Claude: open it to see the log.</p>';
}
function openLiveFlow(id) {
  state.liveFlowId = id;
  const dlg = $('#liveFlowDlg');
  if (!dlg.open) dlg.showModal();
  renderLiveFlow();
  for (const li of $$('#agentForest .live-row')) li.classList.toggle('on', li.dataset.live === id);
}
$('#agentForest').addEventListener('click', (e) => { const li = e.target.closest('.live-row[data-live]'); if (li && !e.target.closest('a, button')) openLiveFlow(li.dataset.live); });
$('#agentForest').addEventListener('keydown', (e) => { const li = e.target.closest('.live-row[data-live]'); if (li && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openLiveFlow(li.dataset.live); } });
$('#lfClose').onclick = () => $('#liveFlowDlg').close();
$('#liveFlowDlg').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); }); // click on the backdrop
$('#liveFlowDlg').addEventListener('close', () => { state.liveFlowId = null; for (const li of $$('#agentForest .live-row.on')) li.classList.remove('on'); });
$('#lfOpen').addEventListener('click', () => $('#liveFlowDlg').close());
FlowBuilder.bindRunPaths($('#lfFlow'), (runId, stageId) => { $('#liveFlowDlg').close(); SS.set(`cc.stage.${runId}`, stageId); location.hash = `#/run/${runId}`; });
$('#agentsActiveOnly').onchange = renderAgents;
function renderAgentCount() {
  const n = state.runs.reduce((k, r) => k + (r.runningAgents || 0), 0);
  $('#agentCount').textContent = n;
  $('#agentCount').classList.toggle('hidden', !n);
  const need = state.runs.filter((r) => needsOf(r)).length;
  const nav = $('[data-nav=agents]');
  nav.classList.toggle('has-need', need > 0);
  nav.title = need ? `${need} chat${need > 1 ? 's' : ''} need${need > 1 ? '' : 's'} your input` : '';
}

// tabs
function selectTab(name) {
  for (const t of $$('#runTabs .tab')) t.classList.toggle('active', t.dataset.tab === name);
  for (const p of ['overview', 'log', 'changes', 'tech', 'story', 'report', 'dev']) $(`#tab-${p}`).classList.toggle('hidden', p !== name);
  if (name === 'dev') { const r = currentRun(); if (r) renderDev(r); }
  if (name === 'tech') { const r = currentRun(); if (r) renderTech(r); }
  if (name === 'overview') { const r = currentRun(); if (r) window.RunOverview?.render(r); }
  if (name === 'report') { const r = currentRun(); if (r) window.RunOverview?.report(r, true); }
  if (name === 'overview' || name === 'log') LS.set('cc.runTab', name); // the chat opens on the view you used last
  $('#logTools').classList.toggle('hidden', name !== 'log');
  if (name === 'changes') loadChanges();
}
for (const t of $$('#runTabs .tab')) t.onclick = () => selectTab(t.dataset.tab);
$('#refreshChanges').onclick = loadChanges;

// ---------- tickets (any connected ticket system) ----------
const ticketProject = () => projectById($('#ticketProject').value);
const connById = (id) => (state.cfg.connections || []).find((c) => c.id === id) || null;
/** A project's ticket source: { conn, type, scope }, or null when it has none. */
function trackerOfProject(p) {
  const conn = connById(p?.tracker?.connectionId);
  const type = conn && state.cfg.trackerTypes[conn.provider];
  return type ? { conn, type, scope: p.tracker.scope || '' } : null;
}
const sourceLabel = (src) => (src.type === 'assembla' ? 'Assembla' : src.providerLabel || src.provider || 'Ticket');
const sourceTicketId = (src) => String(src?.id ?? src?.number ?? '').replace(/^#/, '').toUpperCase();

function renderTicketsNotice(msg) {
  const n = $('#ticketsNotice'), p = ticketProject(), t = trackerOfProject(p);
  $('#ticketsTitle').textContent = t ? `${t.type.label} tickets` : 'Tickets';
  const link = (id, text) => `<a href="#" id="${id}">${text}</a>`;
  if (!p) n.innerHTML = '<div class="empty">Create a project first.</div>';
  else if (!t) {
    n.innerHTML = `<div class="empty"><b>${esc(p.name)}</b> has no ticket source. ${(state.cfg.connections || []).length
      ? `${link('setSourceLink', 'Pick a connection')} for this project.`
      : `Add a connection (Assembla, Jira, GitHub, …) in <a href="#/settings">Settings</a>, then ${link('setSourceLink', 'pick it')} for this project.`}</div>`;
  } else if (!t.conn.ready) {
    n.innerHTML = `<div class="empty">The <b>${esc(t.conn.name)}</b> connection is missing credentials. ${link('editConnLink', 'Add them')}.</div>`;
  } else if (!t.scope) {
    n.innerHTML = `<div class="empty"><b>${esc(p.name)}</b> has no ${esc(t.type.scopeLabel.toLowerCase())} for ${esc(t.conn.name)}. ${link('setSourceLink', 'Set it')}.</div>`;
  } else {
    n.innerHTML = msg ? `<div class="empty">${esc(msg)}</div>`
      : `<div class="empty">Click <b>Fetch tickets</b> to load tickets from <b>${esc(t.scope)}</b> (${esc(t.conn.name)}, ${esc(t.type.label)}).</div>`;
  }
  const a = $('#setSourceLink'); if (a) a.onclick = (e) => { e.preventDefault(); openProjectDialog(p); };
  const b = $('#editConnLink'); if (b) b.onclick = (e) => { e.preventDefault(); openConnDialog(t.conn); };
}

function renderTicketFilters() {
  const t = trackerOfProject(ticketProject()), sel = $('#ticketFilter'), keep = sel.value;
  sel.innerHTML = (t?.type.filters || []).map((f) => `<option value="${esc(f.value)}">${esc(f.label)}</option>`).join('');
  if ([...sel.options].some((o) => o.value === keep)) sel.value = keep;
  sel.classList.toggle('hidden', !t);
}

function resetTickets() {
  if (state.selTickets && state.selProject !== $('#ticketProject').value) state.selTickets.clear(); // selection belongs to one project
  state.selProject = $('#ticketProject').value;
  if (state.selTickets) syncBatchBar();
  state.tickets = []; state.ticketPage = 1; state.ticketCursors = [null]; state.ticketNext = null;
  $('#ticketTable').classList.add('hidden'); $('#ticketPager').classList.add('hidden');
  renderTicketFilters();
  renderTicketsNotice();
}
$('#ticketProject').onchange = resetTickets;
$('#ticketFilter').onchange = () => { resetTickets(); fetchTickets(); };
$('#fetchTickets').onclick = () => { state.ticketPage = 1; state.ticketCursors = [null]; fetchTickets(); };
$('#prevPage').onclick = () => { if (state.ticketPage > 1) { state.ticketPage--; fetchTickets(); } };
$('#nextPage').onclick = () => {
  if (!state.ticketNext) return;
  state.ticketCursors[state.ticketPage] = state.ticketNext; // remember how to get back to each page
  state.ticketPage++;
  fetchTickets();
};
$('#ticketSearch').oninput = renderTickets;

async function fetchTickets() {
  const p = ticketProject(), t = trackerOfProject(p);
  if (!t || !t.conn.ready || !t.scope) return renderTicketsNotice();
  const btn = $('#fetchTickets');
  btn.disabled = true; btn.textContent = 'Fetching…';
  try {
    const cursor = state.ticketCursors[state.ticketPage - 1];
    const res = await api(`/api/tickets?project=${encodeURIComponent(p.id)}&filter=${encodeURIComponent($('#ticketFilter').value)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    state.tickets = res.items || [];
    state.ticketNext = res.next || null;
    renderTickets();
  } catch (e) { fail(e); state.tickets = []; renderTickets(); renderTicketsNotice(e.message); }
  finally { btn.disabled = false; btn.textContent = 'Fetch tickets'; }
}

function renderTickets() {
  const q = $('#ticketSearch').value.trim().toLowerCase();
  const p = ticketProject();
  const rows = state.tickets.filter((t) => !q || `${t.key} ${t.summary} ${t.status}`.toLowerCase().includes(q));
  $('#ticketTable').classList.toggle('hidden', !rows.length);
  $('#ticketPager').classList.toggle('hidden', !state.tickets.length && state.ticketPage === 1);
  $('#pageLabel').textContent = `Page ${state.ticketPage}`;
  $('#prevPage').disabled = state.ticketPage === 1;
  $('#nextPage').disabled = !state.ticketNext;
  if (!rows.length) renderTicketsNotice(state.tickets.length ? 'No tickets match the filter.' : 'No tickets on this page.');
  else $('#ticketsNotice').innerHTML = '';
  $('#ticketRows').innerHTML = rows.map((t) => {
    const active = activeChatOfTicket(p, t);
    const checked = state.selTickets.has(String(t.id));
    return `<tr class="${checked ? 'selected' : ''}">
      <td class="sel-col">${active && ACTIVE_STATUSES.includes(active.status)
        ? `<input type="checkbox" disabled title="Already has an active chat" aria-label="${esc(t.key)} already has an active chat">`
        : `<input type="checkbox" data-sel="${state.tickets.indexOf(t)}" ${checked ? 'checked' : ''} aria-label="Select ${esc(t.key)}">`}</td>
      <td style="white-space:nowrap">${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noopener">${esc(t.key)}</a>` : esc(t.key)}</td>
      <td><b>${esc(t.summary)}</b>${t.description ? `<div class="hint">${esc(t.description.slice(0, 160))}${t.description.length > 160 ? '…' : ''}</div>` : ''}</td>
      <td><span class="tk-status ${ticketTone(t.status)}">${esc(t.status || 'No status')}</span>${active ? `<div class="tk-chat">${chatBadge(active)}</div>` : ''}</td>
      <td class="muted">${t.updatedAt && !Number.isNaN(new Date(t.updatedAt).getTime()) ? fmtAgo(new Date(t.updatedAt).getTime()) : ''}</td>
      <td class="tk-actions">${ticketActions(t, active)}</td>
    </tr>`;
  }).join('');
  for (const b of $$('#ticketRows button[data-i]')) b.onclick = () => openTicketDialog(state.tickets[b.dataset.i]);
  for (const c of $$('#ticketRows input[data-sel]')) c.onchange = () => {
    const t = state.tickets[c.dataset.sel];
    if (c.checked) {
      if (state.selTickets.size >= MAX_BATCH) { c.checked = false; return toast(`At most ${MAX_BATCH} tickets at once`); }
      state.selTickets.set(String(t.id), t);
    } else state.selTickets.delete(String(t.id));
    c.closest('tr').classList.toggle('selected', c.checked);
    syncBatchBar();
  };
  syncBatchBar();
}

/** Colour of a ticket system's status: new / in progress / in review / done / blocked (by its words). */
function ticketTone(status) {
  const v = String(status || '').toLowerCase();
  if (/block|reject|invalid|won.?t|cancel|fail|declin/.test(v)) return 'bad';
  if (/done|closed|resolv|fixed|complete|deployed|released|merged|accepted|verified/.test(v)) return 'ok';
  if (/review|qa|test|verif|approv/.test(v)) return 'violet';
  if (/progress|doing|develop|working|active|started|implement/.test(v)) return 'warn';
  if (/new|open|todo|to do|backlog|ready|triage|reopen|accepted/.test(v)) return 'info';
  return 'neutral';
}
/** The ticket's chat, as a coloured badge: working / needs you / ready / failed / stopped. */
function chatBadge(r) {
  const need = needsOf(r);
  const [cls, text] = need || (r.status === 'waiting' && r.flow?.awaiting) ? ['warn pulse', '❓ Chat needs you']
    : r.status === 'running' ? ['run', '● Chat working']
    : r.status === 'pending' ? ['neutral', 'Chat not started']
    : ['failed', 'interrupted'].includes(r.status) ? ['bad', '✗ Chat failed']
    : r.status === 'stopped' ? ['neutral', '■ Chat stopped']
    : ['ok', '✓ Chat ready'];
  return `<span class="tk-chat-badge ${cls}">${text}</span>`;
}
/** Row buttons by state: no chat → Implement; active chat → Open (or Answer) only; finished chat → Open + Run again. */
function ticketActions(t, r) {
  const i = state.tickets.indexOf(t);
  const open = (label, cls) => `<a class="tk-btn ${cls}" href="#/run/${esc(r.id)}">${label}</a>`;
  const impl = (label, cls) => `<button type="button" class="tk-btn ${cls}" data-i="${i}" title="Start a chat that implements ${esc(t.key)}">${label}</button>`;
  if (!r) return impl('<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5v14l11-7z"/></svg>Implement', 'primary');
  if (needsOf(r) || (r.status === 'waiting' && r.flow?.awaiting)) return open('❓ Answer', 'need');
  if (ACTIVE_STATUSES.includes(r.status)) return open(r.status === 'running' ? '<span class="tk-dot" aria-hidden="true"></span>View progress' : 'Open chat', 'primary');
  return open('Open chat', 'secondary') + impl('↻ Run again', 'ghost');
}

// ---------- several tickets at once: one chat (agent / agent team) per ticket ----------
const MAX_BATCH = 20;
const ACTIVE_STATUSES = ['pending', 'running']; // same rule as the server's duplicate check
state.selTickets = new Map(); // ticket id -> ticket, kept across pages of the same project
function activeChatOfTicket(p, t) {
  return state.runs.find((r) => r.projectId === p?.id && ['ticket', 'assembla', 'webhook'].includes(r.source?.type) &&
    sourceTicketId(r.source) === String(t.id).toUpperCase());
}
function syncBatchBar() {
  const n = state.selTickets.size;
  $('#batchBar').classList.toggle('hidden', !n);
  $('#batchCount').textContent = `${n} ticket${n === 1 ? '' : 's'} selected`;
  const keys = [...state.selTickets.values()].map((t) => t.key);
  $('#batchKeys').textContent = keys.slice(0, 6).join(', ') + (keys.length > 6 ? ` +${keys.length - 6}` : '');
  $('#batchStart').textContent = n === 1 ? 'Start 1 ticket →' : `Start ${n} tickets →`;
  // header checkbox: all / some / none of the selectable rows on this page
  const boxes = $$('#ticketRows input[data-sel]');
  const on = boxes.filter((c) => c.checked).length;
  $('#ticketAll').checked = boxes.length > 0 && on === boxes.length;
  $('#ticketAll').indeterminate = on > 0 && on < boxes.length;
  $('#ticketAll').disabled = !boxes.length;
}
$('#ticketAll').onchange = () => {
  const want = $('#ticketAll').checked;
  for (const c of $$('#ticketRows input[data-sel]')) {
    if (c.checked === want) continue;
    if (want && state.selTickets.size >= MAX_BATCH) { toast(`At most ${MAX_BATCH} tickets at once`); break; }
    c.checked = want;
    c.dispatchEvent(new Event('change'));
  }
  syncBatchBar();
};
$('#batchClear').onclick = () => { state.selTickets.clear(); renderTickets(); };

const syncBatchMode = bindModeToggle($('#batchForm'));
function syncBatchAction() {
  syncBatchMode();
  applyActionToForm({ box: $('#batchActions'), hint: $('#batchActionHint'), modeRow: $('#batchModeRow'), flowFs: $('#batchForm .flow-opts') });
  syncWfPickerAction($('#batchWfPick'), actionInfo(actionOf($('#batchActions'))).readOnly);
  syncBatchLoad();
}
/** Explain how many agents will work at the same time. */
function syncBatchLoad() {
  const f = $('#batchForm'), n = state.selTickets.size;
  const par = Math.min(n, Number(f.maxParallel.value) || 1);
  const a = actionInfo(actionOf($('#batchActions')));
  const flow = !a.readOnly && f.mode.value === 'flow';
  const team = flow ? readFlowOpts($('.flow-opts', f)) : null;
  const perTicket = flow ? Math.max(team.parallel, (team.agents.filter((x) => ['tester', 'reviewer', 'security'].includes(x)).length || 1)) : 1;
  $('#bdLoad').innerHTML = `<b>${par}</b> ticket${par === 1 ? '' : 's'} at a time${n > par ? `, the other ${n - par} wait in a queue and start as soon as one finishes` : ''}.` +
    (flow ? `<br>Each ticket runs its own agent team (${team.agents.map((x) => agentMeta(x).name).join(' → ')}): up to <b>${par * perTicket}</b> Claude agents at once.` : `<br>Up to <b>${par}</b> Claude agent${par === 1 ? '' : 's'} at once.`) +
    (par > 1 && !a.readOnly ? '<br><span class="warn-text">⚠ The tickets share one folder: if they may change the same files, pick 1 at a time.</span>' : '');
}
$('#batchForm').addEventListener('change', syncBatchLoad);
$('#batchForm').addEventListener('input', syncBatchLoad);

function renderBatchList() {
  const list = [...state.selTickets.values()];
  $('#bdTitle').textContent = `Start ${list.length} ticket${list.length === 1 ? '' : 's'}`;
  $('#bdList').innerHTML = list.map((t, i) => `<div class="bd-item"><span class="bd-n">${i + 1}</span><b>${esc(t.key)}</b><span class="bd-sum">${esc(t.summary)}</span>
    <span class="badge">${esc(t.status || '')}</span><button type="button" class="icon-btn small" data-rm="${esc(String(t.id))}" title="Remove from this batch" aria-label="Remove ${esc(t.key)}">✕</button></div>`).join('');
  for (const b of $$('#bdList [data-rm]')) b.onclick = () => {
    state.selTickets.delete(b.dataset.rm);
    if (!state.selTickets.size) { $('#batchDialog').close(); renderTickets(); return; }
    renderBatchList(); syncBatchLoad();
  };
}
$('#batchStart').onclick = () => {
  const p = ticketProject(), tr = trackerOfProject(p);
  if (!p || !tr || !state.selTickets.size) return;
  const f = $('#batchForm');
  $('#bdIntro').innerHTML = `Project ${projectTag(p.id)} · ${esc(tr.type.label)} ${esc(tr.scope)}. Every ticket gets <b>its own chat</b> with its own agent, so you can follow, reply to or stop each one separately.`;
  renderBatchList();
  f.repoPath.value = p.repoPath; f.mode.value = p.mode; f.permissionMode.value = p.permissionMode; f.extra.value = ''; syncPermDanger();
  f.maxParallel.value = String(Math.min(3, state.selTickets.size));
  $('#bdStatus').textContent = '';
  renderFlowOpts($('.flow-opts', f), state.cfg.flowDefaults);
  renderWfPicker($('#batchWfPick'), f, () => syncBatchLoad());
  renderActionPicker($('#batchActions'), 'develop', syncBatchAction);
  tok('tokDefaultCheckbox', f);
  syncBatchAction();
  $('#batchDialog').showModal();
};
$('#batchForm').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'go') return;
  e.preventDefault();
  const f = $('#batchForm'), p = ticketProject();
  const data = Object.fromEntries(new FormData(f));

  askNotify();
  const btn = $('#bdGo');
  btn.disabled = true; $('#bdStatus').textContent = `Fetching ${state.selTickets.size} tickets and starting…`;
  try {
    const res = await post('/api/tickets/run-batch', { ...data, optimizePrompt: Boolean(data.optimizePrompt), projectId: p.id, ticketIds: [...state.selTickets.keys()],
      action: actionOf($('#batchActions')), model: p.model, maxParallel: Number(data.maxParallel), flow: readFlowOpts($('.flow-opts', f)) });
    for (const r of res.created) upsertRun(r);
    const notes = [];
    if (res.skipped.length) notes.push(`${res.skipped.length} skipped (already have an active chat)`);
    if (res.failed.length) notes.push(`${res.failed.length} could not be loaded: ${res.failed.map((x) => x.id).join(', ')}`);
    $('#batchDialog').close();
    state.selTickets.clear(); renderTickets();
    if (!res.created.length) return toast(`Nothing started. ${notes.join(' · ')}`);
    toast(`Started ${res.created.length} chat${res.created.length === 1 ? '' : 's'}${notes.length ? ` · ${notes.join(' · ')}` : ''}`);
    state.batches = null;
    location.hash = '#/agents';
  } catch (err) { $('#bdStatus').textContent = `✗ ${err.message}`; }
  finally { btn.disabled = false; }
});

// ---------- workflow picker of the ticket dialogs (the user must choose one for every ticket) ----------
const wfChain = (w) => FlowBuilder.wfSteps(w).map((st) => (st.gate ? '⏸' : st.label)).join(' → ');
function renderWfPicker(box, form, onChange) {
  const wfs = state.cfg.workflows || [];
  const def = state.cfg.flowDefaults?.workflowId || '';
  const name = `${box.id}-v`;
  const card = (value, icon, title, sub, badge = '') => `<label class="wfp-card"><input type="radio" name="${name}" value="${esc(value)}" required>
      <span class="wfp-ico" aria-hidden="true">${icon}</span><span class="wfp-txt"><b>${esc(title)}${badge ? ` <em>${esc(badge)}</em>` : ''}</b><small>${esc(sub)}</small></span></label>`;
  box.innerHTML = wfs.map((w) => card(`wf:${w.id}`, '⚡', w.name, wfChain(w) || 'no steps', w.id === def ? 'default' : '')).join('') +
    card('team', '👥', 'Standard agent team', 'Planner → Developer → Tester + Reviewer (switch agents below)') +
    card('single', '✳️', 'Single agent', 'One Claude session, no workflow') +
    card('s2c', '📘', 'Story-to-Code workflow', 'The framework skills, in one session') +
    '<a class="wfp-card wfp-new" href="#/workflows"><span class="wfp-ico" aria-hidden="true">＋</span><span class="wfp-txt"><b>New workflow…</b><small>Opens the workflow editor</small></span></a>';
  $('.wfp-new', box).onclick = () => form.closest('dialog')?.close();
  box.onchange = () => { applyWfPick(box, form); onChange?.(); };
  // choosing in the agent team's "Run with" list selects the same card here
  if (!form.dataset.wfpBound) {
    form.dataset.wfpBound = '1';
    form.addEventListener('change', (e) => {
      if (!e.target.matches('.flow-opts [data-flow=workflow]') || form.mode.value !== 'flow') return;
      const v = e.target.value ? `wf:${e.target.value}` : 'team';
      const r = $$(`input[name="${name}"]`, box).find((x) => x.value === v);
      if (r && !r.checked) r.checked = true;
    });
  }
}
const wfPickOf = (box) => $('input:checked', box)?.value || '';
function applyWfPick(box, form) {
  const v = wfPickOf(box);
  if (!v) return;
  form.mode.value = v === 'single' ? 'direct' : v === 's2c' ? 'workflow' : 'flow';
  form.mode.dispatchEvent(new Event('change', { bubbles: true }));
  const sel = $('.flow-opts [data-flow=workflow]', form);
  if (sel && form.mode.value === 'flow') {
    FlowBuilder.syncWorkflows();
    sel.value = v.startsWith('wf:') ? v.slice(3) : '';
    sel.syncPreview?.();
  }
}
/** Read-only actions (plan / investigate) run as one session: no workflow to pick. */
function syncWfPickerAction(box, readOnly) {
  box.classList.toggle('is-disabled', readOnly);
  for (const i of $$('input', box)) i.disabled = readOnly;
  box.closest('.wfpick-field')?.querySelector('.req')?.classList.toggle('hidden', readOnly);
}

function openTicketDialog(t) {
  const p = ticketProject(), tr = trackerOfProject(p);
  state.dialogTicket = { ...t, projectId: p.id };
  const f = $('#ticketForm');
  $('#tdTitle').textContent = `${t.key} ${t.summary}`;
  $('#tdProject').innerHTML = `Project: ${projectTag(p.id)} · ${esc(tr.type.label)} ${esc(tr.type.scopeLabel.toLowerCase())} ${esc(tr.scope)}`;
  $('#tdDesc').innerHTML = t.description ? md(t.description) : '<span class="muted">(no description)</span>';
  f.repoPath.value = p.repoPath;
  f.mode.value = p.mode;
  f.permissionMode.value = p.permissionMode;
  syncPermDanger();
  f.extra.value = '';
  renderFlowOpts($('.flow-opts', f), state.cfg.flowDefaults);
  renderWfPicker($('#ticketWfPick'), f);
  renderActionPicker($('#ticketActions'), 'develop', syncTicketAction);
  tok('tokDefaultCheckbox', f);
  syncTicketAction();
  $('#ticketDialog').showModal();
}
$('#ticketDialog').addEventListener('close', async () => {
  if ($('#ticketDialog').returnValue !== 'go') return;
  const data = Object.fromEntries(new FormData($('#ticketForm')));

  askNotify();
  try {
    const d = state.dialogTicket;
    const run = await post('/api/tickets/run', { ...data, optimizePrompt: Boolean(data.optimizePrompt), action: actionOf($('#ticketActions')), projectId: d.projectId, ticketId: d.id, model: projectById(d.projectId)?.model, flow: readFlowOpts($('#ticketForm .flow-opts')) });
    if (run.duplicate) toast('This ticket already has an active chat');
    upsertRun(run);
    location.hash = `#/run/${run.id}`;
  } catch (e) { fail(e); }
});

// ---------- usage ----------
const emptySum = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0, chats: 0 });
function addRun(a, r) {
  const u = r.usage || {};
  a.input += u.input || 0; a.output += u.output || 0; a.cacheRead += u.cacheRead || 0; a.cacheWrite += u.cacheWrite || 0;
  a.turns += r.turns || 0; a.chats++;
  return a;
}
const sumTotal = (a) => a.input + a.output + a.cacheRead + a.cacheWrite;

function renderUsage() {
  const runs = scopedRuns();
  const sum = runs.reduce(addRun, emptySum());
  const tile = (k, v, t = '') => `<div class="tile" title="${esc(t)}"><div class="k">${k}</div><div class="v">${v}</div></div>`;
  const total = sumTotal(sum);
  $('#usageTiles').innerHTML = tile('Total tokens', fmtNum(total), fmtFull(total)) + tile('Input', fmtNum(sum.input), fmtFull(sum.input)) +
    tile('Output', fmtNum(sum.output), fmtFull(sum.output)) + tile('Cache read', fmtNum(sum.cacheRead), fmtFull(sum.cacheRead)) +
    tile('Cache write', fmtNum(sum.cacheWrite), fmtFull(sum.cacheWrite)) +
    tile('Chats', runs.length) + tile('Turns', sum.turns);
  tok('tokRenderSavings');
  $('#usageScope').textContent = currentProject() ? `Project: ${currentProject().name}` : 'All projects';

  // By project: always every project, so they can be compared; the selected one is bold.
  const byProject = new Map(projects().map((p) => [p.id, emptySum()]));
  for (const r of state.runs) {
    const key = projectById(r.projectId) ? r.projectId : '';
    if (!byProject.has(key)) byProject.set(key, emptySum());
    addRun(byProject.get(key), r);
  }
  const pmax = Math.max(1, ...[...byProject.values()].map(sumTotal));
  $('#projectUsageRows').innerHTML = [...byProject].sort((a, b) => sumTotal(b[1]) - sumTotal(a[1])).map(([id, a]) => {
    const t = sumTotal(a);
    const name = id ? `<a href="#" data-pfilter="${esc(id)}">${projectTag(id)}</a>` : '<span class="muted">No / deleted project</span>';
    return `<tr${id && id === state.projectFilter ? ' style="font-weight:600"' : ''}><td>${name}<div class="bar" style="width:${(t / pmax) * 100}%"></div></td>
      <td class="num">${a.chats}</td><td class="num">${fmtFull(a.input)}</td><td class="num">${fmtFull(a.output)}</td><td class="num">${fmtFull(a.cacheRead)}</td>
      <td class="num">${fmtFull(a.cacheWrite)}</td><td class="num"><b>${fmtFull(t)}</b></td></tr>`;
  }).join('');
  for (const a of $$('#projectUsageRows [data-pfilter]')) a.onclick = (e) => { e.preventDefault(); setProjectFilter(a.dataset.pfilter); };

  const rows = [...runs].sort((a, b) => totalTokens(b.usage) - totalTokens(a.usage));
  const max = Math.max(1, ...rows.map((r) => totalTokens(r.usage)));
  $('#usageRows').innerHTML = rows.length ? rows.map((r) => {
    const u = r.usage || {}, t = totalTokens(u);
    return `<tr><td><a href="#/run/${r.id}">${esc(r.title)}</a> ${state.projectFilter ? '' : projectTag(r.projectId)}<div class="bar" style="width:${(t / max) * 100}%"></div></td>
      <td>${statusBadge(r)}</td>
      <td class="num">${fmtFull(u.input)}</td><td class="num">${fmtFull(u.output)}</td><td class="num">${fmtFull(u.cacheRead)}</td>
      <td class="num">${fmtFull(u.cacheWrite)}</td><td class="num"><b>${fmtFull(t)}</b></td></tr>`;
  }).join('') : '<tr><td colspan="7" class="empty">No chats yet.</td></tr>';

  const byAgent = {};
  for (const r of runs) for (const s of r.flow?.stages || []) {
    const a = byAgent[s.agent] ||= { runs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    a.runs++;
    for (const k of ['input', 'output', 'cacheRead', 'cacheWrite']) a[k] += s.usage?.[k] || 0;
  }
  const ids = [...Object.keys(AGENT_INFO), ...Object.keys(AGENT_EXTRA)].filter((id) => byAgent[id]);
  $('#agentUsageRows').innerHTML = ids.length ? ids.map((id) => {
    const a = byAgent[id], t = a.input + a.output + a.cacheRead + a.cacheWrite;
    return `<tr><td>${agentMeta(id).icon} ${agentMeta(id).name}</td><td class="num">${a.runs}</td><td class="num">${fmtFull(a.input)}</td>
      <td class="num">${fmtFull(a.output)}</td><td class="num">${fmtFull(a.cacheRead)}</td><td class="num">${fmtFull(a.cacheWrite)}</td>
      <td class="num"><b>${fmtFull(t)}</b></td></tr>`;
  }).join('') : '<tr><td colspan="7" class="empty">No multi-agent flows yet.</td></tr>';
}

// ---------- actions (develop / fix / plan / investigate) ----------
const ACTION_ORDER = ['develop', 'fix', 'plan', 'investigate'];
const actionInfo = (id) => state.cfg.actions[id] || state.cfg.actions.develop;
const actionOf = (box) => box.dataset.value || 'develop';
const actionBadge = (id) => (id && id !== 'develop' ? `<span class="badge act act-${esc(id)}">${esc(actionInfo(id).badge)}</span>` : '');

// "waiting" covers two very different idle states. Show them clearly:
//  - a flow stopped at an approval gate → "needs you" (amber: you must act)
//  - any other finished chat → "ready" (green: Claude is done, reply when you like)
//  - Claude (or one agent) asked a question / needs a permission → "needs you" (amber, pulsing)
/** Who needs the user's input in this chat: {kind, stage, turn, count, stages} or null. */
function needsOf(r) {
  if (!r) return null;
  const stages = (r.flow?.stages || []).filter((s) => s.status === 'input' && !s.supersededBy);
  if (stages.length) {
    const s0 = stages[0];
    return { kind: s0.needsInput?.kind || 'question', stage: s0.id, turn: s0.needsInput?.turn || null, count: stages.length, stages };
  }
  if (r.needsInput && typeof r.needsInput === 'object') return { kind: r.needsInput.kind || 'question', stage: r.needsInput.stage || null, turn: r.needsInput.turn || null, count: r.needsInput.count || 1, stages: [] };
  return null;
}
const needsYou = (r) => Boolean(needsOf(r) || (r?.status === 'waiting' && r.flow?.awaiting));
function statusText(r) {
  if (r.status === 'running') return 'running';
  if (needsOf(r)) return 'needs you';
  if (r.status !== 'waiting') return r.status;
  return r.flow?.awaiting ? 'needs you' : 'ready';
}
function statusBadge(r, extra = '') {
  const need = needsOf(r);
  const gate = r.status !== 'running' && needsYou(r);
  const main = `<span class="badge ${esc(r.status)}${gate ? ' needs-you' : ''}${need && gate ? ' pulse' : ''}">${gate && need ? '❓ ' : ''}${esc(statusText(r))}${extra}</span>`;
  // agents still work, but one of them is waiting for you: show both
  return main + (r.status === 'running' && need ? `<span class="badge needs-you pulse" title="An agent needs your input">❓ ${need.count > 1 ? `${need.count} need you` : 'needs you'}</span>` : '');
}

/** Segmented control for choosing what Claude should do. */
function renderActionPicker(box, value, onChange) {
  box.dataset.value = ACTION_ORDER.includes(value) ? value : 'develop';
  box.innerHTML = ACTION_ORDER.map((id) => {
    const a = actionInfo(id), on = id === box.dataset.value;
    return `<button type="button" role="radio" aria-checked="${on}" class="seg-btn${on ? ' on' : ''}" data-action="${id}" title="${esc(a.description)}">
      <span class="seg-t">${esc(a.label)}</span>${a.readOnly ? '<span class="seg-ro">read-only</span>' : ''}</button>`;
  }).join('');
  for (const b of $$('button', box)) b.onclick = () => { renderActionPicker(box, b.dataset.action, onChange); onChange?.(b.dataset.action); };
}

/** Read-only actions ignore mode/permissions (one session in plan mode): show that by disabling those fields. */
function applyActionToForm({ box, hint, modeRow, flowFs, extraNote = '' }) {
  const a = actionInfo(actionOf(box));
  hint.textContent = a.description + (a.readOnly ? ' Runs as one read-only session: mode and permissions below do not apply.' : extraNote);
  modeRow.classList.toggle('is-disabled', a.readOnly);
  for (const el of $$('select, input', modeRow)) el.disabled = a.readOnly;
  if (flowFs && a.readOnly) flowFs.classList.add('hidden');
}

function syncStoryAction() {
  syncStoryMode();
  applyActionToForm({ box: $('#storyActions'), hint: $('#storyActionHint'), modeRow: $('#storyModeRow'), flowFs: $('#storyForm .flow-opts') });
  const a = actionInfo(actionOf($('#storyActions')));
  $('#storyForm button[type=submit]').textContent = a.readOnly ? `Start ${a.label.toLowerCase()}` : actionOf($('#storyActions')) === 'fix' ? 'Start bug fix' : 'Start implementation';
  tok('tokSyncStoryButtons');
}

function syncTicketAction() {
  syncTicketMode();
  applyActionToForm({ box: $('#ticketActions'), hint: $('#ticketActionHint'), modeRow: $('#ticketModeRow'), flowFs: $('#ticketForm .flow-opts') });
  syncWfPickerAction($('#ticketWfPick'), actionInfo(actionOf($('#ticketActions'))).readOnly);
  $('#tdGo').textContent = `Start: ${actionInfo(actionOf($('#ticketActions'))).label}`;
}

function syncWebhookAction() {
  applyActionToForm({ box: $('#pdWebhookActions'), hint: $('#pdWebhookActionHint'), modeRow: $('#pdWebhookModeRow'),
    extraNote: ' Uses the webhook mode and permissions below. A payload can ask for another action with "action": "fix" | "plan" | "investigate" | "develop".' });
}

// ---------- project knowledge ----------
const NOTES_TEMPLATE = [
  'Purpose: what problem the application solves, and for whom',
  'Users and roles: ',
  'Main workflows: ',
  '',
  'Business rules (must always hold):',
  '- ',
  '',
  'Domain terms:',
  '- ',
  '',
  'Never change / handle with care:',
  '- ',
  '',
  'Conventions, environments, who to ask:',
  '- ',
].join('\n');

function syncNotesCount() {
  const n = $('#pdNotes').value.length;
  $('#pdNotesCount').textContent = n ? `${n.toLocaleString()} / 12,000 characters` : 'Empty: Claude only sees the code';
}
$('#pdNotes').addEventListener('input', syncNotesCount);
$('#pdNotesTemplate').onclick = () => {
  const ta = $('#pdNotes');
  if (ta.value.trim() && !confirm('Add the template below your current notes?')) return;
  ta.value = ta.value.trim() ? `${ta.value.trim()}\n\n${NOTES_TEMPLATE}` : NOTES_TEMPLATE;
  syncNotesCount();
  ta.focus();
};

// ---------- projects page ----------
function renderProjects() {
  $('#newProjectBtn').classList.toggle('hidden', projects().length > 0); // one project
  const runsOf = (id) => state.runs.filter((r) => r.projectId === id);
  // Dashboard: every project as a card. /project/:id: that project's card and all of its settings.
  // With one project only, the Dashboard opens straight to that project's full settings (as /project/:id does).
  const onDashboard = !/^#\/project\//.test(location.hash);
  const only = onDashboard && projects().length === 1 ? projects()[0] : null;
  state.psOnly = Boolean(only);
  if (only) { if (state.psDetail !== only.id) state.psShown = null; state.psDetail = only.id; }
  else if (onDashboard && state.psDetail) { state.psDetail = null; state.psShown = null; }
  const detail = state.psDetail ? projectById(state.psDetail) : null;
  if (state.psDetail && !detail) { state.psDetail = null; state.psOnly = false; location.replace('#/dashboard'); return; }
  $('#view-projects').classList.toggle('ps-detail', Boolean(detail));
  $('#psBack').classList.toggle('hidden', !detail || Boolean(state.psOnly));
  $('#projectsH1').textContent = detail ? detail.name : 'Dashboard';
  $('#projectsSub').textContent = detail ? `Everything about ${detail.name}: its defaults, ticket source, webhook, setup, knowledge, ticket polling and pull request watcher.`
    : 'No project yet. Set "repoPath" in project.config.json and restart the server, or add the project here.';
  $('#projectGrid').innerHTML = (detail ? [detail] : projects()).map((p) => {
    const rs = runsOf(p.id);
    const sum = rs.reduce(addRun, emptySum());
    const n = (k, v) => `<div><div class="k">${k}</div><div class="v">${v}</div></div>`;
    const working = rs.reduce((k, r) => k + (r.runningAgents || 0), 0);
    const sel = p.id === state.projectFilter;
    return `<div class="project-card${sel ? ' current' : ''}${detail ? '' : ' clickable'}" style="--pc:${esc(p.color)}" data-card="${esc(p.id)}"${detail ? '' : ` tabindex="0" role="link" aria-label="Open the settings of ${esc(p.name)}"`}>
      <div class="h"><span class="dot" style="background:${esc(p.color)}"></span><b>${esc(p.name)}</b>${sel ? '<span class="badge src">selected</span>' : ''}</div>
      <div class="path" title="Repository">${ico('folder')}<span>${esc(p.repoPath)}</span></div>
      ${p.repoExists ? '' : '<div class="warn">⚠ This folder no longer exists. Edit the project to fix the path.</div>'}
      ${projectStatusPills(p)}
      ${setupLine(p, true)}
      <div class="nums">${n('Chats', rs.length)}${n('Working', working)}${n('Tokens', fmtNum(sumTotal(sum)))}</div>
      <div class="btns">
        <button class="primary small" data-act="select" data-id="${esc(p.id)}" title="Work in this project: overview, chats, tickets, live agents, deploy">Open project →</button>
        <span class="spacer"></span>
        <button class="ghost small" data-act="setup" data-id="${esc(p.id)}" ${setupRunOf(p)?.status === 'running' ? 'disabled' : ''}>${p.setup ? 'Refresh project context' : 'Analyze project'}</button>
        ${p.setup?.tech || p.setup?.profile ? `<button class="ghost small" data-act="info" data-id="${esc(p.id)}">Details</button>` : ''}
        ${detail ? '' : `<button class="ghost small" data-act="settings" data-id="${esc(p.id)}" title="Ticket polling and pull request watcher of this project">Settings</button>`}
        <button class="ghost small" data-act="edit" data-id="${esc(p.id)}">Edit</button>
      </div>
    </div>`;
  }).join('');
  for (const b of $$('#projectGrid button[data-act]')) {
    const p = projectById(b.dataset.id);
    b.onclick = () => {
      const act = b.dataset.act;
      if (act === 'story') { setProjectFilter(p.id); location.hash = '#/new'; $('#storyForm').story.focus(); }
      if (act === 'tickets') { setProjectFilter(p.id); $('#ticketProject').value = p.id; resetTickets(); location.hash = '#/tickets'; }
      if (act === 'select') { setProjectFilter(p.id); location.hash = '#/overview'; }
      if (act === 'webhook') webhookUrlOf(p).then((u) => navigator.clipboard.writeText(u)).then(() => toast(`Webhook URL for ${p.name} copied`), fail);
      if (act === 'edit') openProjectDialog(p);
      if (act === 'notes') { openProjectDialog(p); setTimeout(() => { $('#pdNotes').scrollIntoView({ block: 'center' }); $('#pdNotes').focus(); }, 50); }
      if (act === 'setup') runSetup(p, { writeContext: true });
      if (act === 'info') openProjectInfo(p);
      if (act === 'skills') location.hash = `#/skills?project=${encodeURIComponent(p.id)}`;
      if (act === 'tokskill') tok('tokInstallSkill', p, b);
      if (act === 'settings') location.hash = `#/project/${encodeURIComponent(p.id)}`;
    };
  }
  $('#projectSettings').classList.toggle('hidden', !detail);
  if (detail) renderProjectSettings();
}
$('#projectGrid').addEventListener('click', (e) => {
  const c = e.target.closest('.project-card.clickable[data-card]');
  if (c && !e.target.closest('button, a, input, select')) location.hash = `#/project/${encodeURIComponent(c.dataset.card)}`;
});
$('#projectGrid').addEventListener('keydown', (e) => {
  const c = e.target.closest?.('.project-card.clickable[data-card]');
  if (c && e.target === c && e.key === 'Enter') location.hash = `#/project/${encodeURIComponent(c.dataset.card)}`;
});
$('#newProjectBtn').onclick = () => openProjectDialog(null);

const setupRunOf = (p) => state.runs.find((r) => r.mode === 'setup' && r.projectId === p.id && (r.status === 'running' || r.id === p.setup?.runId))
  || state.runs.find((r) => r.mode === 'setup' && r.projectId === p.id);

/** Setup status + tech stack chips on a project card. */
/** Project card: at most three plain-language pills (is it ready, where tickets come from, how much freedom the AI has). */
function projectStatusPills(p) {
  const run = setupRunOf(p);
  const fw = p.framework;
  const ready = run?.status === 'running' ? ['info', 'Getting ready…', 'The project is being analyzed.']
    : !(p.setup?.tech || p.setup?.install) ? ['warn', 'Needs analysis', 'Click "Analyze project" so the AI learns this project.']
    : fw && !fw.self && fw.installed && !fw.upToDate ? ['warn', 'Update available', 'Click "Refresh project context" to update it.']
    : ['ok', 'Ready', 'The AI knows this project.'];
  const tr = trackerOfProject(p);
  const tickets = tr ? ['neutral', `Tickets from ${tr.type.label}`, `Project ${p.tracker.scope || '?'}`] : ['muted', 'No ticket system', 'Connect one in Settings.'];
  const free = ['bypassPermissions', 'turbo'].includes(p.permissionMode);
  const access = free ? ['warn', 'Works without asking', 'The AI can change files and run commands without asking first.']
    : ['neutral', 'Asks before changes', 'The AI asks before risky changes.'];
  const pill = ([tone, label, tip]) => `<span class="pc-pill ${tone}" title="${esc(tip)}">${esc(label)}</span>`;
  return `<div class="pc-pills">${pill(ready)}${pill(tickets)}${pill(access)}</div>`;
}
function setupLine(p, simple) {
  const run = setupRunOf(p);
  if (run?.status === 'running') {
    const n = run.flow?.stages.filter((s) => s.status === 'running').length || 0;
    return '<div class="setup-line"><span class="mini-spin"></span><b>Setting up…</b> ' + n + ' agent(s) working <a href="#/run/' + run.id + '">Watch live →</a></div>';
  }
  if (simple) {
    if (run && ['failed', 'stopped', 'interrupted'].includes(run.status) && !p.setup?.tech) return '<div class="setup-line warn">⚠ The last analysis did not finish. <a href="#/run/' + run.id + '">See why</a></div>';
    const what = p.setup?.profile?.summary || p.setup?.profile?.purpose || '';
    return what ? '<p class="pc-what">' + esc(String(what).slice(0, 220)) + '</p>' : '';
  }
  const tech = p.setup?.tech || run?.flow?.tech;
  const skills = p.setup?.install;
  if (!tech && !skills) {
    return run && ['failed', 'stopped', 'interrupted'].includes(run.status)
      ? '<div class="setup-line warn">⚠ Setup did not finish. <a href="#/run/' + run.id + '">Open it</a> and retry.</div>'
      : '<div class="setup-line muted">Not set up yet: framework skills and tech stack unknown.</div>';
  }
  const profile = p.setup?.profile || run?.flow?.profile;
  return profileHtml(profile, { compact: true }) +
    (tech?.length ? '<div class="pc-tech"><span class="pf-label">Tech stack · ' + tech.length + '</span>' + techChipsHtml(tech, 12) + '</div>' : '') +
    '<div class="setup-line">' + (skills ? ico('layers') + skills.frameworkSkills.length + ' framework + ' + skills.projectSkills.length + ' own skills' : '') +
    (p.setup?.runId ? ' · <a href="#/run/' + p.setup.runId + '">setup log</a>' : '') +
    (!profile && tech ? ' · <span class="muted">re-run setup to also get what the software does</span>' : '') + '</div>';
}

/** Full project overview: what it is, every technology by category, skills. */
function openProjectInfo(p) {
  const run = setupRunOf(p);
  const tech = p.setup?.tech || run?.flow?.tech || [];
  const profile = p.setup?.profile || run?.flow?.profile;
  const skills = p.setup?.install;
  $('#piTitle').innerHTML = `<span class="dot" style="background:${esc(p.color)}"></span>${esc(p.name)}`;
  $('#piBody').innerHTML =
    (profile ? '<h3>What this software is</h3>' + profileHtml(profile) : '<p class="muted">No description yet: run setup so the Architecture Scout can work out what the software does.</p>') +
    (p.notes ? '<h3>Project knowledge (from the team)</h3><div class="pi-notes">' + esc(p.notes.slice(0, 1500)) + (p.notes.length > 1500 ? ' …' : '') + '</div>' : '') +
    (tech.length ? '<h3>Tech stack · ' + tech.length + ' technologies</h3>' + techTableHtml(tech) : '') +
    (skills ? '<h3>Skills</h3><p>' + skills.frameworkSkills.length + ' framework skills + ' + skills.projectSkills.length + " of the project's own</p>" : '') +
    (p.setup?.at ? '<p class="hint">Analysed ' + esc(new Date(p.setup.at).toLocaleString()) + (p.setup.runId ? ' · <a href="#/run/' + esc(p.setup.runId) + '" data-close>open the setup log</a>' : '') + '</p>' : '');
  for (const a of $$('#piBody a[data-close]')) a.addEventListener('click', () => $('#projectInfoDialog').close());
  const dlg = $('#projectInfoDialog');
  dlg.showModal();
  dlg.scrollTop = 0; // focus lands on Close at the bottom; start at the top
}

async function runSetup(p, opts) {
  askNotify();
  try {
    const run = await post('/api/projects/' + p.id + '/setup', opts);
    upsertRun(run);
    location.hash = '#/run/' + run.id;
  } catch (e) { fail(e); }
}

/** Project dialog: ticket source = a connection + its space / project key / repo (suggested from the connection). */
function fillConnPicker(tracker) {
  const sel = $('#pdConn');
  sel.innerHTML = '<option value="">None</option>' + (state.cfg.connections || []).map((c) =>
    `<option value="${esc(c.id)}">${esc(c.name)} (${esc(state.cfg.trackerTypes[c.provider]?.label || c.provider)})</option>`).join('');
  sel.value = connById(tracker?.connectionId) ? tracker.connectionId : '';
  $('#pdScope').value = tracker?.scope || '';
  syncScopeField();
}

async function syncScopeField() {
  const conn = connById($('#pdConn').value);
  const type = conn && state.cfg.trackerTypes[conn.provider];
  const hint = $('#spaceHint');
  $('#pdScope').disabled = !conn;
  $('#pdScopeLabel').textContent = type ? type.scopeLabel : 'Space / project';
  $('#pdScope').placeholder = type ? type.scopeHint : 'Pick a ticket source first';
  $('#scopeOptions').innerHTML = '';
  if (!conn) {
    hint.innerHTML = (state.cfg.connections || []).length ? '' : 'No ticket systems connected yet: add one in <a href="#/settings">Settings → Ticket connections</a>.';
    return;
  }
  if (!conn.ready) { hint.textContent = `${conn.name} is missing credentials, so suggestions are not available.`; return; }
  if (!state.scopeCache[conn.id]) {
    hint.textContent = `Loading from ${conn.name}…`;
    try { state.scopeCache[conn.id] = (await api(`/api/connections/${conn.id}/scopes`)).scopes; }
    catch (e) { hint.textContent = `Could not load suggestions: ${e.message}. You can still type the ${type.scopeLabel.toLowerCase()}.`; return; }
  }
  if ($('#pdConn').value !== conn.id) return; // changed while loading
  const list = state.scopeCache[conn.id];
  $('#scopeOptions').innerHTML = list.map((x) => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join('');
  hint.textContent = list.length ? `${list.length} available from ${conn.name}: start typing to pick one.` : `Type the ${type.scopeLabel.toLowerCase()} (${type.scopeHint}).`;
}
$('#pdConn').onchange = () => { $('#pdScope').value = ''; syncScopeField(); };

const PROJECT_COLORS = ['#c2410c', '#2563eb', '#16a34a', '#9333ea', '#db2777', '#0891b2', '#ca8a04', '#4f46e5'];
function openProjectDialog(p) {
  state.editingProject = p ? p.id : null;
  const f = $('#projectForm');
  f.reset();
  $('#pdTitle').textContent = p ? `Edit project: ${p.name}` : 'New project';
  const d = p || { name: '', repoPath: '', color: PROJECT_COLORS[projects().length % PROJECT_COLORS.length],
    mode: 'direct', permissionMode: 'acceptEdits', model: '', tracker: null, webhook: { mode: 'direct', permissionMode: 'plan', autoStart: false, action: 'develop' }, notes: '' };
  f.name.value = d.name; f.repoPath.value = d.repoPath; f.color.value = d.color;
  syncRepoMode(p);
  fillConnPicker(d.tracker); f.mode.value = d.mode; f.permissionMode.value = d.permissionMode; f.model.value = d.model;
  f.w_mode.value = d.webhook.mode; f.w_permissionMode.value = d.webhook.permissionMode; f.w_autoStart.checked = d.webhook.autoStart; syncPermDanger();
  f.notes.value = d.notes || ''; syncNotesCount();
  renderActionPicker($('#pdWebhookActions'), d.webhook.action || 'develop', syncWebhookAction); syncWebhookAction();
  $('#pdWebhook').classList.toggle('hidden', !p);
  $('#pdWebhookNew').classList.toggle('hidden', Boolean(p));
  if (p) $('#pdWebhookUrl').value = maskedWebhook(p);
  f.s_run.checked = !p;
  f.s_useDefault.checked = !p?.setupFlow;
  renderSetupFlowOpts($('#pdSetupFlow'), p?.setupFlow || state.cfg.setupDefaults);
  syncSetupFlowDefault();
  f.s_useDefault.onchange = syncSetupFlowDefault;
  $('#pdSetup h3').textContent = p ? 'Project setup (optional)' : 'Project setup';
  $('#pdSetup b').textContent = p ? 'Run setup again after saving:' : 'Set up now:';
  mountProjectGit(p);
  mountProjectDb(p);
  renderProjectDeploy(p);
  $('#projectDialog').showModal();
  (p ? f.repoPath : f.name).focus();
}
/** Deployment section of Edit project: default deployment, auto-deploy, and the project's own deployments. */
function renderProjectDeploy(p) {
  const box = $('#pdDeploy');
  const all = state.cfg.deployTargets || [];
  const usable = all.filter((t) => !t.projectId || (p && t.projectId === p.id));
  const own = p ? all.filter((t) => t.projectId === p.id) : [];
  const cur = p?.deploy || { targetId: '', auto: false };
  const opt = (t) => `<option value="${esc(t.id)}"${t.id === cur.targetId ? ' selected' : ''}>${esc(`${t.icon} ${t.name} · ${t.typeLabel}${t.projectId ? '' : ' (any project)'}${t.ready ? '' : ' ⚠ secret missing'}`)}</option>`;
  const last = (l) => (l ? `<span class="${l.ok ? 'ok-text' : 'warn-text'}">${l.ok ? '✔' : '✗'} ${esc(fmtAgo(l.at))}</span>` : '<span class="muted">never deployed</span>');
  box.innerHTML = `
    <div class="row">
      <label class="grow2">Default deployment
        <select id="pdDeployTarget"><option value="">None: choose each time</option>${usable.map(opt).join('')}</select>
        <span class="hint">Preselected when you click 🚀 Deploy in a chat of this project.</span></label>
    </div>
    <label class="check"><input type="checkbox" id="pdDeployAuto"${cur.auto ? ' checked' : ''}> <b>Deploy automatically</b> when a multi-agent or workflow chat of this project finishes with no open problems
      <span class="muted">(skipped when the workflow has its own 🚀 Deploy step)</span></label>
    <div class="pd-deploy-list">
      ${own.length ? own.map((t) => `<div class="pd-dep"><span class="pd-dep-ico" aria-hidden="true">${esc(t.icon)}</span>
          <span class="pd-dep-t"><b>${esc(t.name)}</b><small>${esc(t.typeLabel)}${t.ready ? '' : ' · <span class="warn-text">secret missing</span>'} · ${last(t.last)}</small></span>
          <button type="button" class="ghost small" data-pdedit="${esc(t.id)}">Edit</button></div>`).join('')
        : `<p class="muted small">${p ? 'No deployments belong only to this project yet.' : 'Save the project first to add deployments that belong to it.'}${usable.length ? ' Deployments for "any project" can still be picked above.' : ''}</p>`}
    </div>
    <div class="pd-deploy-actions">
      ${p ? '<button type="button" class="secondary small" id="pdDeployNew">＋ New deployment for this project</button>' : ''}
      <button type="button" class="ghost small" id="pdDeployManage">Manage all deployments →</button>
    </div>`;
  const sel = $('#pdDeployTarget'), auto = $('#pdDeployAuto');
  const sync = () => { auto.disabled = !sel.value; if (!sel.value) auto.checked = false; };
  sel.onchange = sync; sync();
  const go = (opts) => { $('#projectDialog').close(); window.Deployments?.open(opts); };
  for (const b of $$('[data-pdedit]', box)) b.onclick = () => go({ id: b.dataset.pdedit });
  if ($('#pdDeployNew')) $('#pdDeployNew').onclick = () => go({ newFor: p.id });
  $('#pdDeployManage').onclick = () => go(null);
}
/** Git settings of the project (remote, base branch, branch per chat): built by git-ui.js when it is loaded. */
function mountProjectGit(p) {
  const box = $('#pdGit');
  box.innerHTML = '';
  if (!window.GitUI?.mountProject) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  if (!p) { box.innerHTML = '<h3>Git</h3><p class="hint">Remote, base branch and a branch per chat can be set after the project is saved (Edit project → Git).</p>'; return; }
  box.insertAdjacentHTML('beforeend', '<h3>Git</h3>');
  try {
    window.GitUI.mountProject(box, p, { onSaved: (cfg) => {
      if (cfg && Array.isArray(cfg.projects)) { state.cfg = cfg; renderProjectPickers(); }
      refreshVisibleView();
    } });
  } catch (e) { console.warn('GitUI.mountProject failed', e); box.classList.add('hidden'); }
}
$('#pdCancel').onclick = () => $('#projectDialog').close();
/** Repository setup in the project dialog: existing folder, clone a remote into a new folder, or create a new repository. */
const REPO_HINT = {
  existing: 'Use a folder that already holds the code (a git repository or not).',
  clone: 'The folder is created (or must be empty) and the remote repository is cloned into it. Credentials come from your git credential helper.',
  new: 'git init in the folder (created when missing); its files are committed as "Initial commit". With a remote URL (a new, empty repository), the branch is pushed there.',
};
function syncRepoMode(p) {
  const f = $('#projectForm');
  $('#pdRepo').classList.toggle('hidden', Boolean(p));
  const mode = p ? 'existing' : (f.querySelector('input[name="repoMode"]:checked')?.value || 'existing');
  $('#pdRepoExtra').classList.toggle('hidden', mode === 'existing');
  $('#pdRemoteLabel').textContent = mode === 'clone' ? 'Remote URL to clone' : 'Remote URL (optional, empty repository)';
  f.r_remote.required = mode === 'clone';
  $('#pdRepoHint').textContent = p ? '' : REPO_HINT[mode];
  // Editing a project whose folder is not a git repository yet: offer to initialise one there.
  $('#pdRepoInit').classList.add('hidden');
  if (p) post('/api/repo/setup', { mode: 'existing', repoPath: p.repoPath }).then((r) => {
    if (state.editingProject === p.id && !r.isRepo) $('#pdRepoInit').classList.remove('hidden');
  }).catch(() => {});
  for (const l of $$('.pd-repo-mode .seg-btn')) l.classList.toggle('on', l.querySelector('input').checked);
}
for (const r of $$('#projectForm input[name="repoMode"]')) r.onchange = () => syncRepoMode(null);
$('#pdRepoInitBtn').onclick = async () => {
  const f = $('#projectForm');
  const p = projectById(state.editingProject);
  if (!p || !confirm('Initialise a git repository in ' + p.repoPath + '? Its files are committed as "Initial commit".')) return;
  try {
    const r = await post('/api/repo/setup', { mode: 'new', repoPath: p.repoPath, remoteUrl: f.i_remote.value, branch: f.i_branch.value });
    $('#pdRepoInit').classList.add('hidden');
    $('#pdRepoHint').textContent = (r.notes || []).join(' ');
    if (r.git) state.cfg = await api('/api/projects/' + encodeURIComponent(p.id), { method: 'PUT', body: JSON.stringify({ git: r.git }) });
    toast('Repository initialised');
  } catch (err) { fail(err); }
};

// ---------- Edit project → Sandbox database (project.config.json "database": one connection for checking and testing) ----------
/** "Key=Value; …" → lower-cased keys (quoted values unquoted). */
function parseConnString(s) {
  const out = {};
  for (const m of String(s || '').matchAll(/\s*([^=;]+?)\s*=\s*("(?:[^"]|"")*"|[^;]*)\s*(?:;|$)/g)) {
    const v = m[2].trim();
    out[m[1].trim().toLowerCase()] = /^".*"$/.test(v) ? v.slice(1, -1).replace(/""/g, '"') : v;
  }
  return out;
}
function dbFormBody(f) {
  return { connectionString: f.db_conn.value.trim(), server: f.db_server.value.trim(), database: f.db_database.value.trim(),
    user: f.db_user.value.trim(), password: f.db_password.value, clearPassword: f.db_clearPassword.checked, allowLiveName: f.db_allowLive.checked };
}
function setDbOut(text, ok) {
  const out = $('#pdDbOut');
  out.textContent = text;
  out.classList.toggle('bad', !ok);
  out.classList.toggle('hidden', !text);
}
/** The saved settings and whether agents can use them now. */
function showDbState(d) {
  const st = d.status || {};
  const el = $('#pdDbState');
  el.className = st.summary && !st.warning ? 'pd-db-state-ok' : 'pd-db-state-warn';
  el.textContent = st.error ? `✗ Agents get no database: ${st.error}`
    : st.summary ? `✔ Agents use ${st.summary} (${st.source})${st.warning ? ` · ⚠ ${st.warning}` : ''}`
    : '⚠ Not set: agents cannot check data or start KDBE.';
  $('#pdDbPassword').placeholder = d.passwordSet ? '•••••••• saved (leave empty to keep it)' : d.passwordEnv ? `from the server variable ${d.passwordEnv}` : 'password';
}
async function mountProjectDb(p) {
  state.dbDirty = false;
  state.tlDirty = false;
  setDbOut('', true);
  $('#pdDb').classList.toggle('hidden', !p);
  if (!p) return;
  const f = $('#projectForm');
  $('#pdDbState').textContent = 'Loading…';
  try {
    const d = await api(`/api/projects/${p.id}/database`);
    if (state.editingProject !== p.id) return; // the dialog moved on
    f.db_conn.value = d.connectionString; f.db_server.value = d.server; f.db_database.value = d.database; f.db_user.value = d.user;
    f.db_password.value = ''; f.db_clearPassword.checked = false; f.db_allowLive.checked = Boolean(d.allowLiveName);
    showDbState(d);
    renderTl(d.testLogin);
  } catch (err) { $('#pdDbState').textContent = `✗ ${err.message}`; }
}
const isTlField = (el) => ['pdTlUser', 'pdTlPassword', 'pdTlClear'].includes(el.id);
$('#pdDb').addEventListener('input', (e) => { if (isTlField(e.target)) state.tlDirty = true; else state.dbDirty = true; });
$('#pdTlClear').addEventListener('change', () => { state.tlDirty = true; });
// Test login (project.config.json "testLogin"): one user + password; an empty password keeps the saved one, no user = from the database.
function renderTl(t) {
  $('#pdTlUser').value = t?.user || '';
  $('#pdTlPassword').value = '';
  $('#pdTlPassword').placeholder = t?.passwordSet ? '•••••• saved (empty = keep)' : 'Password';
  $('#pdTlClear').checked = false;
  $('#pdTlState').textContent = t?.user && t.passwordSet ? 'Login saved' : 'Not set: the tester takes a login from the sandbox database.';
}
const tlBody = () => ({ user: $('#pdTlUser').value.trim(), password: $('#pdTlPassword').value, clearPassword: $('#pdTlClear').checked });
// A pasted connection string fills the fields (its password goes to the password field, so it is stored encrypted).
$('#pdDbConn').addEventListener('change', () => {
  const f = $('#projectForm');
  const c = parseConnString(f.db_conn.value);
  if (c.server || c['data source']) f.db_server.value = c.server || c['data source'];
  if (c.database || c['initial catalog']) f.db_database.value = c.database || c['initial catalog'];
  if (c['user id'] || c.uid) f.db_user.value = c['user id'] || c.uid;
  const pw = c.password ?? c.pwd;
  if (pw && pw !== '<password>') {
    f.db_password.value = pw;
    f.db_conn.value = f.db_conn.value.replace(/((?:^|;)\s*(?:password|pwd)\s*=\s*)("(?:[^"]|"")*"|[^;]*)/i, '$1<password>');
  }
  state.dbDirty = true;
  // A database named like "…_Live" saves only with "Not production" ticked: offer it right away instead of failing on Save.
  if (/_live\b|^live$/i.test(f.db_database.value.trim()) && !f.db_allowLive.checked && confirmLiveCopy()) f.db_allowLive.checked = true;
});
// Ticking "Not production" is a deliberate choice: confirm it once.
const confirmLiveCopy = () => confirm('This database name contains "Live". Is it your OWN non-production copy?\n\nAgents start KDBE against it and the tester clicks through the app, so data in it can change. The production server 192.168.10.23 stays blocked.\n\nOK = mark it "Not production" and allow it.');
$('#projectForm').db_allowLive.addEventListener('change', (e) => {
  if (e.target.checked && !confirmLiveCopy()) e.target.checked = false;
});
$('#pdDbTest').onclick = async () => {
  const btn = $('#pdDbTest');
  btn.disabled = true;
  setDbOut('Testing with KD.DbReader (the first run builds the tool, up to a minute)…', true);
  try {
    const r = await post(`/api/projects/${state.editingProject}/database/test`, dbFormBody($('#projectForm')));
    setDbOut(`${r.ok ? '✔' : '✗'} ${r.summary ? `${r.summary}\n` : ''}${r.output}${r.ok && state.dbDirty ? '\n\nNot saved yet: click Save.' : ''}`, r.ok);
  } catch (err) { setDbOut(`✗ ${err.message}`, false); }
  finally { btn.disabled = false; }
};

$('#projectForm').onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target;
  // New project with "clone" or "new repository": prepare the folder first, then save the project with its git settings.
  let repoGit;
  const repoMode = state.editingProject ? 'existing' : (f.querySelector('input[name="repoMode"]:checked')?.value || 'existing');
  if (repoMode !== 'existing') {
    $('#pdRepoHint').textContent = repoMode === 'clone' ? 'Cloning…' : 'Creating the repository…';
    try {
      const r = await post('/api/repo/setup', { mode: repoMode, repoPath: f.repoPath.value, remoteUrl: f.r_remote.value, branch: f.r_branch.value });
      f.repoPath.value = r.repoPath;
      repoGit = r.git || undefined;
      // The folder is ready now: a second Save must not clone / init again.
      f.querySelector('input[name="repoMode"][value="existing"]').checked = true;
      syncRepoMode(null);
      $('#pdRepoHint').textContent = (r.notes || []).join(' ');
      toast((r.notes || [])[0] || 'Repository ready');
    } catch (err) { $('#pdRepoHint').textContent = '✗ ' + err.message; return fail(err); }
  }
  // Sandbox database first: a wrong value keeps the dialog open with the reason.
  if (state.editingProject && state.dbDirty) {
    try {
      showDbState(await api(`/api/projects/${state.editingProject}/database`, { method: 'PUT', body: JSON.stringify(dbFormBody(f)) }));
      state.dbDirty = false;
    } catch (err) { setDbOut(`✗ ${err.message}`, false); $('#pdDb').scrollIntoView({ block: 'center' }); return fail(err); }
  }
  if (state.editingProject && state.tlDirty) {
    try {
      renderTl((await api(`/api/projects/${state.editingProject}/database/test-login`, { method: 'PUT', body: JSON.stringify(tlBody()) })).testLogin);
      state.tlDirty = false;
    } catch (err) { $('#pdTlState').textContent = `✗ ${err.message}`; $('#pdTlState').scrollIntoView({ block: 'center' }); return fail(err); }
  }
  const body = {
    name: f.name.value, repoPath: f.repoPath.value, color: f.color.value,
    tracker: f.connectionId.value ? { connectionId: f.connectionId.value, scope: f.scope.value } : null,
    mode: f.mode.value, permissionMode: f.permissionMode.value, model: f.model.value,
    webhook: { mode: f.w_mode.value, permissionMode: f.w_permissionMode.value, autoStart: f.w_autoStart.checked, action: actionOf($('#pdWebhookActions')) },
    notes: f.notes.value,
    deploy: { targetId: $('#pdDeployTarget')?.value || '', auto: Boolean($('#pdDeployAuto')?.checked) },
    ...(repoGit ? { git: repoGit } : {}),
  };
  if (body.deploy.auto && !confirm('Deploy automatically every time a multi-agent or workflow chat of this project finishes without open problems?')) return;
  body.setupFlow = f.s_useDefault.checked ? null : readSetupFlowOpts($('#pdSetupFlow'));
  const setup = { run: f.s_run.checked };
  if (!state.editingProject) body.setup = setup;
  try {
    const isNew = !state.editingProject;
    state.cfg = isNew ? await post('/api/projects', body)
      : await api(`/api/projects/${state.editingProject}`, { method: 'PUT', body: JSON.stringify(body) });
    $('#projectDialog').close();
    renderProjectPickers();
    if (isNew) setProjectFilter(state.cfg.createdId || projects().at(-1).id);
    else { fillFromProject(); renderSidebar(); refreshVisibleView(); const r = currentRun(); if (r) renderRunHeader(r); }
    toast(isNew ? `Project ${body.name} created${state.cfg.setupRunId ? ': setting it up with parallel agents…' : ''}` : 'Project saved');
    if (isNew && state.cfg.setupRunId) location.hash = '#/run/' + state.cfg.setupRunId;
    if (!isNew && setup.run) runSetup(projectById(state.editingProject), setup);
  } catch (err) { fail(err); }
};
$('#pdCopyWebhook').onclick = () => webhookUrlOf(projectById(state.editingProject)).then((u) => navigator.clipboard.writeText(u)).then(() => toast('Webhook URL copied'), fail);
$('#pdRotate').onclick = async () => {
  if (!confirm('Create a new webhook token for this project? The old URL will stop working.')) return;
  try {
    state.cfg = await post(`/api/projects/${state.editingProject}/rotate-webhook-token`);
    $('#pdWebhookUrl').value = maskedWebhook(projectById(state.editingProject));
    toast('New webhook URL created');
  } catch (e) { fail(e); }
};

// ---------- settings ----------
function renderSecurity() {
  const sec = state.cfg.security || {};
  const warn = sec.warnings || [];
  $('#secBadge').textContent = warn.length ? 'Needs attention' : 'Encrypted';
  $('#secBadge').className = `badge ${warn.length ? 'stopped' : 'waiting'}`;
  $('#securityInfo').innerHTML = `<dl class="kv">
      <dt>Secrets at rest</dt><dd>${esc(sec.encryption || '')}: API keys, tokens, passwords and webhook tokens in <code>data/settings.json</code></dd>
      <dt>Master key</dt><dd>${esc(sec.keySource || '')}</dd>
      <dt>In the browser</dt><dd>Secrets are never sent to this page. Webhook URLs are revealed one at a time when you copy them.</dd>
      <dt>Network</dt><dd>Local only (127.0.0.1), host-checked against DNS rebinding, same-origin writes, strict Content-Security-Policy</dd>
    </dl>${warn.map((w) => `<p class="callout warn">${esc(w)}</p>`).join('')}`;
  $('#secStatus').classList.toggle('warn', warn.length > 0);
  $('#secStatus span').textContent = warn.length ? 'Security: check settings' : 'Secrets encrypted';
}

function fillSettings() {
  const c = state.cfg, f = $('#settingsForm');
  $('#devShowCommands').checked = Boolean(c.dev?.showCommands);
  $('#devBadge').textContent = c.dev?.showCommands ? 'On' : 'Off';
  renderSecurity();
  renderConnections();
  renderFlowOpts($('#flowDefaults'), c.flowDefaults);
  renderSetupFlowOpts($('#setupDefaults'), c.setupDefaults);
  tok('tokFillSettings', c);
  $('#recentRepos').innerHTML = (c.recentRepos || []).map((r) => `<option value="${esc(r)}">`).join('');
}

// ---------- project settings (Projects page): ticket polling and PR watcher ----------
const PS_TABS = ['tickets', 'prs'];
const pq = (pid) => `project=${encodeURIComponent(pid)}`;
const projectsPageOpen = () => !$('#view-projects').classList.contains('hidden');
/** Project whose settings are shown: the one picked here, else the selected project, else the first. */
const psProject = () => projectById(state.psDetail) || null; // settings show only on /project/:id, for that project

/** Called on every Projects page render. Fills the forms only when the shown project changes (or the page opens),
 *  so a re-render while chats update never wipes what you are typing. */
function renderProjectSettings() {
  const p = psProject();
  if (!state.psDetail) { $('#projectSettings').classList.add('hidden'); return; } // only on /project/:id
  $('#projectSettings').classList.toggle('hidden', !p);
  if (!p) { state.psShown = null; clearInterval(pollTimer); clearInterval(prwTimer); return; }
  state.psProject = p.id;
  $('#psTitle').innerHTML = `<span class="dot" style="background:${esc(p.color)}"></span> Settings of ${esc(p.name)}`;
  renderConnections(); // the ticket connections list lives in this project's "Ticket connection" tab
  if (state.psShown === p.id) return;
  state.psShown = p.id;
  showPsTab(state.psTab || 'tickets');
  fillPolling(p);
  renderPrWatch(p.id);
}
function showPsTab(tab) {
  state.psTab = PS_TABS.includes(tab) ? tab : 'tickets';
  for (const b of $$('#projectSettings [data-pstab]')) {
    const on = b.dataset.pstab === state.psTab;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  }
  for (const pane of $$('#projectSettings [data-pspane]')) pane.classList.toggle('hidden', pane.dataset.pspane !== state.psTab);
}
for (const b of $$('#projectSettings [data-pstab]')) b.onclick = () => showPsTab(b.dataset.pstab);

// ---------- Settings: application level (no project picked) or only the picked project's settings ----------
const SET_TABS = ['general', 'git', 'setup', 'tokens', 'security'];
// ticket connections belong to the project level: listed at the top of the project's "Ticket connection" tab
$('#pollCard').prepend($('#connCard'));
function showSetTab(tab) {
  state.setTab = SET_TABS.includes(tab) ? tab : 'general';
  for (const b of $$('#appSettingsBox [data-settab]')) {
    const on = b.dataset.settab === state.setTab;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  }
  for (const c of $$('#appSettingsBox [data-setpane]')) c.classList.toggle('hidden', c.dataset.setpane !== state.setTab);
  $('#setSave').classList.toggle('hidden', !['general', 'setup', 'tokens'].includes(state.setTab));
  if (state.setTab === 'git') renderAppGit();
}
for (const b of $$('#appSettingsBox [data-settab]')) b.onclick = () => showSetTab(b.dataset.settab);
/** Application → Git: every project's git settings (remote, base branch, branch per chat), opened one at a time. */
function renderAppGit() {
  const box = $('#appGitList');
  const list = projects();
  if (!list.length) { box.innerHTML = '<p class="muted">No projects yet. Add one on the <a href="#/dashboard">Dashboard</a>.</p>'; return; }
  box.innerHTML = list.map((p) => `<details class="app-git" data-pid="${esc(p.id)}"><summary><span class="dot" style="background:${esc(p.color)}"></span> <b>${esc(p.name)}</b> <span class="muted">${esc(String(p.repoPath || '').split(/[\\/]/).filter(Boolean).pop() || '')}</span></summary><div class="app-git-body"></div></details>`).join('');
  for (const d of $$('#appGitList details.app-git')) {
    d.addEventListener('toggle', () => {
      const body = $('.app-git-body', d);
      if (!d.open || body.dataset.mounted) return;
      body.dataset.mounted = '1';
      const p = projectById(d.dataset.pid);
      if (!p || !window.GitUI?.mountProject) { body.innerHTML = '<p class="muted">Git settings are not available.</p>'; return; }
      try {
        window.GitUI.mountProject(body, p, { onSaved: (cfg) => { if (cfg && Array.isArray(cfg.projects)) { state.cfg = cfg; renderProjectPickers(); } } });
      } catch (e) { console.warn('GitUI.mountProject failed', e); body.innerHTML = '<p class="muted">Could not load the git settings.</p>'; }
    });
  }
}
/** Settings shows the application settings; the project's own settings are on the Dashboard. */
function renderSettingsScope(force) {
  const p = null;
  const key = p ? p.id : '';
  if (!force && state.setScopeKey === key) return;
  state.setScopeKey = key;
  $('#appSettingsBox').classList.toggle('hidden', Boolean(p));
  $('#projSettingsHost').classList.toggle('hidden', !p);
  $('#setH1').textContent = p ? 'Project settings' : 'Application settings';
  $('#setSub').textContent = p
    ? ''
    : 'Developer options, git, the default project setup flow, token optimization and security. The project\'s own settings (ticket polling, pull request watcher) are on the Dashboard.';
  if (p) {
    $('#projSettingsHost').appendChild($('#projectSettings'));
    if (state.psDetail !== p.id) state.psShown = null;
    state.psDetail = p.id;
    renderProjectSettings();
  } else showSetTab(state.setTab || 'general');
}

// ---------- ticket polling + ticket updates (Project settings → Ticket settings) ----------
let pollTimer = null;
/** Workflows that belong to this project (the server only accepts one of these for polling). */
const workflowsOf = (pid) => (state.cfg.workflows || []).filter((w) => w.projectId === pid);
function fillPolling(project) {
  const p = project.polling || {}, f = $('#pollForm');
  f.dataset.project = project.id;
  f.enabled.checked = Boolean(p.enabled);
  f.intervalSec.value = p.intervalSec || 30;
  f.maxParallel.value = String(p.maxParallel || 2);
  f.statuses.value = (p.statuses || []).join(', ');
  f.types.value = (p.types || []).join(', ');
  f.assignee.value = p.assignee || '';
  f.labels.value = (p.labels || []).join(', ');
  f.onlyNew.checked = p.onlyNew !== false;
  f.postComments.checked = Boolean(p.postComments);
  f.attachScreenshots.checked = Boolean(p.attachScreenshots);
  f.updateStatus.checked = Boolean(p.updateStatus);
  for (const k of ['started', 'devComplete', 'testing', 'prOpened', 'finished']) f[`st_${k}`].value = p.statusMap?.[k] || '';
  if ($('#pollStatusList').dataset.project !== project.id) { $('#pollStatusList').innerHTML = ''; $('#pollStatusList').dataset.project = project.id; }
  const wfs = workflowsOf(project.id);
  $('#pollWorkflow').innerHTML = '<option value="">The project’s own mode (one session / flow)</option>' + wfs.map((w) => `<option value="${esc(w.id)}">Workflow: ${esc(w.name)}</option>`).join('');
  f.workflowId.value = p.workflowId && wfs.some((w) => w.id === p.workflowId) ? p.workflowId : '';
  renderActionPicker($('#pollAction'), p.action || 'develop');
  $('#pollMsg').textContent = '';
  $('#pollStatus').innerHTML = '';
  refreshPollStatus(project.id);
  clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (!projectsPageOpen() || state.psShown !== project.id) clearInterval(pollTimer);
    else refreshPollStatus(project.id);
  }, 5000);
}
async function refreshPollStatus(pid, given) {
  let s = given;
  if (!s) { try { s = await api(`/api/polling?${pq(pid)}`); } catch { return; } }
  if (state.psShown !== pid) return; // another project is shown now
  const badge = $('#pollBadge');
  badge.textContent = s.enabled ? (s.polling ? 'Polling…' : `On · every ${s.intervalSec} s`) : 'Off';
  badge.className = 'badge ' + (s.enabled ? (s.lastError ? 'failed' : 'running') : '');
  const when = (t) => (t ? new Date(t).toLocaleTimeString() : '—');
  const project = projectById(pid);
  const p = project?.polling || {};
  const src = project ? trackerOfProject(project) : null;
  $('#pollStatus').innerHTML = `
    <div class="poll-grid">
      <div><div class="k">Ticket source</div><div class="v">${src ? `${esc(src.conn.name)} (${esc(src.type.label)}) · ${esc(src.scope || '?')}` : '<span class="danger-text">None: set the ticket source in Edit project</span>'}</div></div>
      <div><div class="k">Last check</div><div class="v">${when(s.lastPollAt)}</div></div>
      <div><div class="k">Next check</div><div class="v">${s.enabled ? when(s.nextPollAt) : '—'}</div></div>
      <div><div class="k">Matching now</div><div class="v">${Number(s.lastFound) || 0}</div></div>
      <div><div class="k">Started (since restart)</div><div class="v">${Number(s.startedTotal) || 0}</div></div>
      <div><div class="k">Working / queued</div><div class="v">${Number(s.working) || 0} / ${Number(s.queued) || 0}</div></div>
      <div><div class="k">Started by polling</div><div class="v">${Number(p.seenCount) || 0} ticket(s)</div></div>
      <div><div class="k">Waiting for a reply</div><div class="v" title="${esc((p.waitingFor || []).map((w) => w.id).join(', '))}">${Number(s.waitingForReply) || 0} ticket(s)</div></div>
    </div>
    ${p.onlyNew && p.baselineCount ? `<div class="callout">Only new tickets is on: ${Number(p.baselineCount)} ticket(s) already matched when polling started, so they are skipped. To work on them too, untick <b>Only new tickets</b> and save.</div>` : ''}
    ${s.lastError ? `<div class="callout warn">✗ ${esc(s.lastError)}</div>` : ''}
    ${s.note ? `<div class="callout">${esc(s.note)}</div>` : ''}
    `;
}
/** Reload the config (it holds every project's polling settings) and show the project's form again. */
async function reloadPollingOf(pid) {
  state.cfg = await api('/api/config');
  const p = projectById(pid);
  if (p && state.psShown === pid) fillPolling(p);
}
$('#pollForm').onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target, pid = f.dataset.project;
  if (!pid) return;
  try {
    const r = await api(`/api/polling?${pq(pid)}`, { method: 'PUT', body: JSON.stringify({
      enabled: f.enabled.checked, intervalSec: Number(f.intervalSec.value), maxParallel: Number(f.maxParallel.value),
      statuses: f.statuses.value, types: f.types.value, assignee: f.assignee.value, labels: f.labels.value,
      onlyNew: f.onlyNew.checked, action: actionOf($('#pollAction')), workflowId: f.workflowId.value, postComments: f.postComments.checked, attachScreenshots: f.attachScreenshots.checked, updateStatus: f.updateStatus.checked,
      statusMap: Object.fromEntries(['started', 'devComplete', 'testing', 'prOpened', 'finished'].map((k) => [k, f[`st_${k}`].value.trim()])),
    }) });
    await reloadPollingOf(pid);
    if (r.pollStatus) refreshPollStatus(pid, r.pollStatus);
    toast(`Ticket settings of ${projectById(pid)?.name || 'the project'} saved`);
  } catch (err) { fail(err); }
};
$('#pollLoadStatuses').onclick = async () => {
  const pid = $('#pollForm').dataset.project;
  if (!pid) return;
  try {
    const r = await api(`/api/polling/statuses?${pq(pid)}`);
    const list = r.statuses || [];
    $('#pollStatusList').innerHTML = list.map((s) => `<option value="${esc(s)}">`).join('');
    $('#pollStatusList').dataset.project = pid;
    toast(`${list.length} statuses from Jira: ${list.join(', ')}`);
  } catch (err) { fail(err); }
};
$('#pollNow').onclick = async () => {
  const pid = $('#pollForm').dataset.project;
  if (!pid) return;
  $('#pollMsg').textContent = 'Checking…';
  try {
    const r = await post(`/api/polling/run?${pq(pid)}`);
    const x = r.result || {};
    const msg = x.skipped ? x.skipped : x.baseline !== undefined ? `Baseline: ${x.baseline} existing ticket(s) recorded` : `${x.found} matching, ${x.started} new started`;
    state.cfg = await api('/api/config');
    if (state.psShown !== pid) return;
    $('#pollMsg').textContent = msg;
    refreshPollStatus(pid, r.pollStatus);
  } catch (err) { $('#pollMsg').textContent = `✗ ${err.message}`; }
};

// ---------- pull request watcher (Project settings → Pull request watcher) ----------
let prwTimer = null;
const PR_STATE_BADGE = { open: 'running', merged: 'completed', closed: 'failed', expired: 'stopped' };
const PR_REVIEW_LABEL = { approved: '👍 Approved', changes_requested: '✋ Changes requested', pending: 'Pending' };
const PR_CHECKS_LABEL = { passing: '🟢 Passing', failing: '🔴 Failing', pending: '⏳ Running' };
async function renderPrWatch(pid) {
  const box = $('#prwCard');
  box.innerHTML = `
    <div class="card-head"><h3>Pull request watcher</h3><span class="badge" id="prwBadge">…</span></div>
    <p class="hint">Follows every pull request this project's chats open until it is merged or closed. Changes (merged, closed, review, checks) show in the chat. The ticket is moved to the status below when <b>Update the ticket status</b> is on in Ticket settings, and gets a comment when this comment option and <b>Post comments on tickets</b> are both on. The watcher only reads: it never merges, approves or closes.</p>
    <form id="prwForm" class="poll-form">
      <div class="row">
        <label class="check"><input type="checkbox" name="enabled"> <b>Watcher on</b></label>
        <label>Check every <input type="number" name="intervalSec" min="30" max="3600" step="10" style="width:90px"> seconds</label>
        <label>Stop watching after <input type="number" name="stopAfterDays" min="1" max="365" step="1" style="width:80px"> days</label>
      </div>
      <div class="row">
        <label class="grow">Ticket status after merge <input name="mergedStatus" list="pollStatusList" maxlength="60" placeholder="Done"></label>
        <label class="grow">Ticket status after close without merge <input name="closedStatus" list="pollStatusList" maxlength="60" placeholder="(not changed)"></label>
      </div>
      <label class="check"><input type="checkbox" name="comment"> Comment on the ticket when its pull request is merged, closed, reviewed or its checks change</label>
      <div class="form-actions">
        <button type="submit" class="primary">Save watcher</button>
        <button type="button" class="ghost" id="prwNow">Check now</button>
        <span class="muted small" id="prwMsg"></span>
      </div>
    </form>
    <div id="prwStatus" class="poll-status"><p class="muted">Loading…</p></div>`;
  const f = $('#prwForm');
  f.onsubmit = async (e) => {
    e.preventDefault();
    const prWatch = { enabled: f.enabled.checked, intervalSec: Number(f.intervalSec.value), mergedStatus: f.mergedStatus.value.trim(),
      closedStatus: f.closedStatus.value.trim(), comment: f.comment.checked, stopAfterDays: Number(f.stopAfterDays.value) };
    try {
      state.cfg = await api(`/api/projects/${encodeURIComponent(pid)}`, { method: 'PUT', body: JSON.stringify({ prWatch }) });
      toast(`Pull request watcher of ${projectById(pid)?.name || 'the project'} saved`);
      await loadPrWatch(pid, false, true);
    } catch (err) { fail(err); }
  };
  $('#prwNow').onclick = async () => {
    $('#prwMsg').textContent = 'Checking…';
    try { await loadPrWatch(pid, true); if (state.psShown === pid) $('#prwMsg').textContent = `Checked at ${new Date().toLocaleTimeString()}`; }
    catch (err) { if (state.psShown === pid) $('#prwMsg').textContent = `✗ ${err.message}`; }
  };
  try { await loadPrWatch(pid, false, true); } catch (err) { if (state.psShown === pid) $('#prwStatus').innerHTML = `<div class="callout warn">✗ ${esc(err.message)}</div>`; }
  clearInterval(prwTimer);
  prwTimer = setInterval(() => {
    if (!projectsPageOpen() || state.psShown !== pid) clearInterval(prwTimer);
    else loadPrWatch(pid).catch(() => {});
  }, 15000);
}
/** GET (or POST = check now) the watcher; fillForm also puts the saved settings into the form. */
async function loadPrWatch(pid, checkNow = false, fillForm = false) {
  const w = checkNow ? await post(`/api/projects/${encodeURIComponent(pid)}/pr-watch`) : await api(`/api/projects/${encodeURIComponent(pid)}/pr-watch`);
  if (state.psShown !== pid || !$('#prwForm')) return;
  const f = $('#prwForm');
  if (fillForm) {
    f.enabled.checked = Boolean(w.enabled);
    f.intervalSec.value = w.intervalSec || 120;
    f.stopAfterDays.value = w.stopAfterDays || 30;
    f.mergedStatus.value = w.mergedStatus ?? 'Done';
    f.closedStatus.value = w.closedStatus || '';
    f.comment.checked = Boolean(w.comment);
  }
  const badge = $('#prwBadge');
  const open = (w.prs || []).filter((x) => x.state === 'open').length;
  badge.textContent = w.enabled ? `On · every ${w.intervalSec} s` : 'Off';
  badge.className = 'badge ' + (w.enabled ? 'running' : '');
  const when = (t) => (t ? new Date(t).toLocaleTimeString() : '—');
  const prs = w.prs || [];
  const row = (x) => {
    const url = /^https?:\/\//i.test(x.url || '') ? x.url : '';
    const num = `#${esc(x.number)}`;
    const events = (x.events || []).slice(-3).reverse();
    return `<tr>
      <td>${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${num}</a>` : num}<div class="muted small prw-title">${esc(x.title || '')}</div>${x.head ? `<div class="muted small prw-branch">${esc(x.head)} → ${esc(x.base || '')}</div>` : ''}</td>
      <td>${x.ticket?.key ? esc(x.ticket.key) : '<span class="muted">—</span>'}</td>
      <td><span class="badge ${PR_STATE_BADGE[x.state] || ''}">${esc(x.state || '?')}</span></td>
      <td>${esc(PR_REVIEW_LABEL[x.review] || x.review || '—')}</td>
      <td>${esc(PR_CHECKS_LABEL[x.checks] || x.checks || '—')}</td>
      <td class="prw-events">${x.lastError ? `<div class="danger-text small">✗ ${esc(x.lastError)}</div>` : ''}${events.map((ev) => `<div class="small"><span class="muted">${esc(ev.at ? fmtAgo(ev.at) : '')}</span> ${esc(ev.text)}</div>`).join('') || (x.lastChecked ? `<span class="muted small">checked ${esc(fmtAgo(x.lastChecked))}</span>` : '<span class="muted small">not checked yet</span>')}</td>
    </tr>`;
  };
  $('#prwStatus').innerHTML = `
    <div class="poll-grid">
      <div><div class="k">Watching now</div><div class="v">${open} open PR(s)</div></div>
      <div><div class="k">Last check</div><div class="v">${when(w.lastPollAt)}</div></div>
      <div><div class="k">Next check</div><div class="v">${w.enabled && open ? when(w.nextPollAt) : '—'}</div></div>
      <div><div class="k">Pull requests</div><div class="v">${prs.length}</div></div>
    </div>
    ${prs.length ? `<div class="prw-table"><table class="table"><thead><tr><th>PR</th><th>Ticket</th><th>State</th><th>Review</th><th>Checks</th><th>Last events</th></tr></thead><tbody>${prs.map(row).join('')}</tbody></table></div>`
      : '<p class="muted">No pull requests yet. When a chat of this project opens a pull request, it shows here and is followed until it is merged or closed.</p>'}`;
  return w;
}

$('#settingsForm').onsubmit = (e) => { e.preventDefault(); saveSettings().then(() => toast('Settings saved'), fail); };

async function saveSettings() {
  const f = $('#settingsForm');
  state.cfg = await api('/api/settings', { method: 'PUT', body: JSON.stringify({
    flowDefaults: readFlowOpts($('#flowDefaults')),
    setupDefaults: readSetupFlowOpts($('#setupDefaults')),
    ...(tok('tokReadSettings') || {}),
  }) });
  fillSettings(); applyDefaults();
}
// ---------- ticket connections (Settings) ----------
const authLabel = (type) => state.cfg.authTypes[type]?.label || type;

function renderConnections() {
  const list = state.cfg.connections || [];
  $('#connList').innerHTML = list.length ? list.map((c) => {
    const type = state.cfg.trackerTypes[c.provider];
    return `<div class="conn">
      <div class="grow"><div><b>${esc(c.name)}</b> <span class="badge src">${esc(type?.label || c.provider)}</span>
        ${c.ready ? '<span class="badge waiting">ready</span>' : '<span class="badge failed">needs credentials</span>'}</div>
        <div class="muted small">${esc(c.baseUrl)} · ${ico('key')}${esc(authLabel(c.auth.type))} · ${c.usedBy.length ? `used by ${esc(c.usedBy.join(', '))}` : 'not used by a project yet'}</div>
        <div class="muted small" data-status="${esc(c.id)}"></div></div>
      <button type="button" class="ghost small" data-test="${esc(c.id)}" ${c.ready ? '' : 'disabled'}>Test</button>
      <button type="button" class="ghost small" data-edit="${esc(c.id)}">Edit</button>
    </div>`;
  }).join('') : '<div class="empty">No ticket systems connected yet. Click <b>+ Add connection</b>.</div>';
  for (const b of $$('#connList [data-edit]')) b.onclick = () => openConnDialog(connById(b.dataset.edit));
  for (const b of $$('#connList [data-test]')) {
    b.onclick = async () => {
      const out = $(`#connList [data-status="${CSS.escape(b.dataset.test)}"]`);
      out.textContent = 'Testing…';
      out.textContent = await testConnection(b.dataset.test);
    };
  }
}

async function testConnection(id) {
  try {
    const r = await post(`/api/connections/${id}/test`);
    state.scopeCache[id] = r.scopes;
    const type = state.cfg.trackerTypes[connById(id)?.provider];
    const what = `${(type?.scopeLabel || 'project').toLowerCase()}(s)`;
    return `✔ Connected${r.scopes.length ? `: ${r.scopes.length} ${what} visible (${r.scopes.slice(0, 5).map((x) => x.id).join(', ')}${r.scopes.length > 5 ? ', …' : ''})` : ` (this system or token does not list ${what}: type it on the project)`}`;
  } catch (e) { return `✗ ${e.message}`; }
}

$('#newConnBtn').onclick = () => openConnDialog(null);

function openConnDialog(c) {
  state.editingConn = c ? c.id : null;
  const f = $('#connForm');
  f.reset();
  $('#cdTitle').textContent = c ? `Edit connection: ${c.name}` : 'Add ticket connection';
  $('#cdProvider').innerHTML = Object.entries(state.cfg.trackerTypes).map(([id, t]) => `<option value="${esc(id)}">${esc(t.label)}</option>`).join('');
  $('#cdProvider').value = c?.provider || 'jira';
  f.name.value = c?.name || '';
  f.baseUrl.value = c?.baseUrl || '';
  $('#cdDelete').classList.toggle('hidden', !c);
  $('#cdStatus').textContent = '';
  renderConnTls(c);
  renderConnProvider(c);
  $('#connDialog').showModal();
  (c ? f.name : $('#cdProvider')).focus();
}

/** Base URL, provider options and the auth methods the chosen ticket system supports. */
function renderConnProvider(c) {
  const f = $('#connForm');
  const type = state.cfg.trackerTypes[$('#cdProvider').value];
  const sameProvider = c && c.provider === $('#cdProvider').value;
  if (!f.baseUrl.value || Object.values(state.cfg.trackerTypes).some((t) => t.defaultBaseUrl === f.baseUrl.value)) f.baseUrl.value = sameProvider ? c.baseUrl : type.defaultBaseUrl;
  if (!f.name.value || Object.values(state.cfg.trackerTypes).some((t) => t.label === f.name.value)) f.name.value = sameProvider ? c.name : type.label;
  $('#cdBaseHint').textContent = `Default: ${type.defaultBaseUrl}`;
  $('#cdOptions').innerHTML = type.options.map((o) => {
    const val = sameProvider ? (c.options?.[o.key] ?? o.default) : o.default;
    if (o.type === 'select') {
      return `<label>${esc(o.label)} <select data-opt="${esc(o.key)}">${o.choices.map((ch) =>
        `<option value="${esc(ch.value)}" ${ch.value === val ? 'selected' : ''}>${esc(ch.label)}</option>`).join('')}</select></label>`;
    }
    return `<label>${esc(o.label)} <input data-opt="${esc(o.key)}" value="${esc(val || '')}" placeholder="${esc(o.default || '')}" autocomplete="off">${o.hint ? `<span class="hint">${esc(o.hint)}</span>` : ''}</label>`;
  }).join('');
  $('#cdOptions').classList.toggle('opt-grid', type.options.length > 2);
  const sel = $('#cdAuthType');
  sel.innerHTML = type.authTypes.map((a) => `<option value="${esc(a)}">${esc(authLabel(a))}</option>`).join('');
  sel.value = sameProvider && type.authTypes.includes(c.auth.type) ? c.auth.type : type.defaultAuth;
  $('#cdAuthHint').textContent = type.authHint || '';
  renderAuthFields(c);
}
$('#cdProvider').onchange = () => renderConnProvider(connById(state.editingConn));
$('#cdAuthType').onchange = () => renderAuthFields(connById(state.editingConn));

function renderAuthFields(c) {
  const provider = $('#cdProvider').value, type = $('#cdAuthType').value;
  const def = state.cfg.authTypes[type];
  const stored = c && c.provider === provider && c.auth.type === type ? c.auth : null;
  const presets = state.cfg.trackerTypes[provider].authDefaults?.[type] || {};
  $('#cdAuthFields').innerHTML = def.fields.map((fd) => {
    if (fd.secret) {
      const saved = stored?.[`${fd.key}Set`];
      return `<label>${esc(fd.label)} <input type="password" data-auth="${esc(fd.key)}" autocomplete="new-password"
        placeholder="${saved ? '•••••••• saved (leave blank to keep)' : 'required'}"></label>`;
    }
    const val = stored ? stored[fd.key] : presets[fd.key] ?? fd.default ?? '';
    return `<label>${esc(fd.label)}${fd.optional ? ' <span class="muted">(optional)</span>' : ''} <input data-auth="${esc(fd.key)}" value="${esc(val || '')}" autocomplete="off"${fd.json || fd.headerList ? ' spellcheck="false"' : ''}>${fd.hint ? `<span class="hint">${esc(fd.hint)}</span>` : ''}</label>`;
  }).join('') || '<p class="hint">No credentials needed: only public tickets will be visible.</p>';
}

function readConnForm() {
  const f = $('#connForm');
  const auth = { type: $('#cdAuthType').value };
  for (const i of $$('[data-auth]', f)) auth[i.dataset.auth] = i.value;
  const options = {};
  for (const i of $$('[data-opt]', f)) options[i.dataset.opt] = i.value;
  const body = { provider: $('#cdProvider').value, name: f.name.value, baseUrl: f.baseUrl.value, auth, options };
  const pem = $('#cdCaPem').value.trim();
  if (pem) body.tls = { caPem: pem };
  else if (state.removeCa) body.tls = { caPem: '' };
  return body;
}

// ----- custom CA (company servers / HTTPS-inspecting proxies) -----
const CERT_ERR_RE = /UNABLE_TO_|SELF_SIGNED|LEAF_SIGNATURE|CERT_HAS_EXPIRED|ALTNAME|certificate/i;
function renderConnTls(c) {
  state.removeCa = false;
  $('#cdCaPem').value = '';
  const certs = c?.tls?.certs || [];
  const sys = state.cfg.certificates;
  $('#cdSysCa').textContent = !sys ? '' : sys.loading ? '(still loading them…)' : `(${sys.systemCas} found on this computer)`;
  $('#cdTlsSum').textContent = certs.length ? `· trusting ${certs.length} custom certificate${certs.length > 1 ? 's' : ''}` : '';
  $('#cdCaInfo').innerHTML = certs.length ? `<ul>${certs.map((x) => `<li>✔ <b>${esc(x.subject.replace(/^.*CN=/, 'CN='))}</b> <span class="muted">· valid to ${esc(x.validTo)}${x.ca ? '' : ' · not a CA certificate'}</span></li>`).join('')}</ul>
    <button class="ghost small danger-text" type="button" id="cdRemoveCa">Remove custom certificate</button>` : '';
  $('#cdTls').open = Boolean(certs.length);
  const rm = $('#cdRemoveCa');
  if (rm) rm.onclick = () => { state.removeCa = true; $('#cdCaInfo').innerHTML = '<p class="hint">The custom certificate will be removed when you save.</p>'; $('#cdTlsSum').textContent = ''; };
}
$('#cdCaFile').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  if (file.size > 256 * 1024) return toast('That file is too large for a certificate', true);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const text = new TextDecoder().decode(bytes);
  if (text.includes('-----BEGIN')) { $('#cdCaPem').value = text.trim(); return; }
  // Binary (DER) .cer: wrap it as PEM. The server validates it.
  let bin = ''; for (const b of bytes) bin += String.fromCharCode(b);
  $('#cdCaPem').value = `-----BEGIN CERTIFICATE-----\n${btoa(bin).match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----`;
};
$('#cdReloadCa').onclick = async (e) => {
  e.target.disabled = true;
  try { const s = await post('/api/certificates/reload'); state.cfg.certificates = s; $('#cdSysCa').textContent = `(${s.systemCas} found on this computer)`; toast(`Windows certificates reloaded: ${s.systemCas}`); }
  catch (err) { fail(err); } finally { e.target.disabled = false; }
};

async function saveConnection() {
  const body = readConnForm();
  const isNew = !state.editingConn;
  state.cfg = isNew ? await post('/api/connections', body)
    : await api(`/api/connections/${state.editingConn}`, { method: 'PUT', body: JSON.stringify(body) });
  if (isNew) state.editingConn = state.cfg.createdId;
  delete state.scopeCache[state.editingConn]; // the credentials or URL may have changed
  renderConnections();
  return state.editingConn;
}

$('#connForm').onsubmit = async (e) => {
  e.preventDefault();
  try { await saveConnection(); $('#connDialog').close(); toast('Connection saved'); resetTickets(); }
  catch (err) { $('#cdStatus').textContent = `✗ ${err.message}`; }
};
$('#cdTest').onclick = async () => {
  if (!$('#connForm').reportValidity()) return;
  $('#cdStatus').textContent = 'Saving and testing…';
  try {
    const id = await saveConnection();
    const result = await testConnection(id);
    $('#cdStatus').textContent = result;
    $('#cdTitle').textContent = `Edit connection: ${connById(id).name}`;
    $('#cdDelete').classList.remove('hidden');
    renderAuthFields(connById(id));
    renderConnTls(connById(id));
    if (result.startsWith('✗') && CERT_ERR_RE.test(result)) $('#cdTls').open = true; // show where to fix it
  } catch (err) { $('#cdStatus').textContent = `✗ ${err.message}`; }
};
$('#cdCancel').onclick = () => $('#connDialog').close();
$('#cdDelete').onclick = async () => {
  const c = connById(state.editingConn);
  if (!c || !confirm(`Delete the connection "${c.name}" and its saved credentials?`)) return;
  try {
    state.cfg = await api(`/api/connections/${c.id}`, { method: 'DELETE' });
    $('#connDialog').close(); renderConnections(); toast('Connection deleted');
  } catch (err) { $('#cdStatus').textContent = `✗ ${err.message}`; }
};

// ---------- folder browser (project folder fields) ----------
const fb = { path: '', resolve: null, places: null };
const fbIco = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';

/** Open the picker; resolves with the chosen folder or null. */
function pickFolder(start) {
  return new Promise((resolve) => {
    fb.resolve = resolve;
    $('#folderDialog').showModal();
    fbLoadPlaces().then(() => fbOpen(start || fb.path || ''));
  });
}
async function fbLoadPlaces() {
  if (!fb.places) fb.places = await api('/api/folders').catch(() => ({ drives: [], places: [], recent: [] }));
  const P = fb.places;
  const item = (label, p, extra = '') => `<button type="button" class="fb-place" data-path="${esc(p)}" title="${esc(p)}">${fbIco}<span>${esc(label)}</span>${extra}</button>`;
  const base = (p) => p.split(/[\\/]/).filter(Boolean).pop() || p;
  $('#fbPlaces').innerHTML =
    (projects().length ? '<div class="fb-h">Projects</div>' + projects().map((p) => item(p.name, p.repoPath, `<span class="dot" style="background:${esc(p.color)}"></span>`)).join('') : '') +
    (P.recent?.length ? '<div class="fb-h">Recent</div>' + P.recent.slice(0, 6).map((r) => item(base(r), r)).join('') : '') +
    '<div class="fb-h">This computer</div>' + P.places.map((x) => item(x.name, x.path)).join('') + P.drives.map((d) => item(d, d)).join('');
  for (const b of $$('#fbPlaces .fb-place')) b.onclick = () => fbOpen(b.dataset.path);
}
async function fbOpen(dir) {
  const status = $('#fbStatus');
  if (!dir) { // start screen: no folder yet
    fb.path = '';
    $('#fbPath').value = ''; $('#fbCrumbs').innerHTML = ''; $('#fbUp').disabled = true; $('#fbChoose').disabled = true;
    $('#fbList').innerHTML = '<div class="empty">Pick a place on the left, or type a path above.</div>';
    status.textContent = '';
    return;
  }
  $('#fbList').innerHTML = '<div class="empty"><span class="mini-spin"></span> Loading…</div>';
  try {
    const r = await api('/api/folders?path=' + encodeURIComponent(dir) + ($('#fbHidden').checked ? '&hidden=1' : ''));
    fb.path = r.path;
    $('#fbPath').value = r.path;
    $('#fbUp').disabled = !r.parent; $('#fbUp').dataset.path = r.parent || '';
    $('#fbChoose').disabled = false;
    // breadcrumbs
    const segs = r.path.split(/[\\/]/).filter(Boolean);
    const sep = r.path.includes('\\') ? '\\' : '/';
    let acc = r.path.startsWith('/') ? '' : '';
    $('#fbCrumbs').innerHTML = segs.map((s, i) => {
      acc = i === 0 ? (sep === '\\' ? s + '\\' : '/' + s) : acc + (acc.endsWith(sep) ? '' : sep) + s;
      return `<button type="button" data-path="${esc(acc)}">${esc(s)}</button>`;
    }).join('<span class="sep">›</span>');
    for (const b of $$('#fbCrumbs button')) b.onclick = () => fbOpen(b.dataset.path);
    $('#fbList').innerHTML = r.dirs.length ? r.dirs.map((d) => `<button type="button" class="fb-row" role="option" data-path="${esc(d.path)}">${fbIco}<span class="n">${esc(d.name)}</span>${d.git ? '<span class="badge git">git</span>' : ''}</button>`).join('') +
      (r.more ? '<div class="hint">Showing the first 400 folders. Type a path to go deeper.</div>' : '')
      : '<div class="empty">No sub-folders here. You can still use this folder.</div>';
    for (const b of $$('#fbList .fb-row')) b.onclick = () => fbOpen(b.dataset.path);
    status.innerHTML = [
      r.git ? '<span class="ok">✔ Git repository</span>' : '<span class="muted">Not a git repository: direct chats work; multi-agent runs one developer at a time.</span>',
      r.project ? `Belongs to project <b>${esc(r.project.name)}</b>: its knowledge and defaults are used.` : '',
      r.unsafe ? `<span class="warn">⚠ This is ${esc(r.unsafe)}: only Planning / Investigation (read-only) can run here.</span>` : '',
    ].filter(Boolean).join(' · ');
  } catch (err) {
    $('#fbList').innerHTML = `<div class="empty warn">✗ ${esc(err.message)}</div>`;
    $('#fbChoose').disabled = true;
  }
}
$('#fbUp').onclick = () => $('#fbUp').dataset.path && fbOpen($('#fbUp').dataset.path);
$('#fbGo').onclick = () => fbOpen($('#fbPath').value.trim());
$('#fbPath').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); fbOpen($('#fbPath').value.trim()); } });
$('#fbHidden').onchange = () => fb.path && fbOpen(fb.path);
$('#folderDialog').addEventListener('close', () => {
  const ok = $('#folderDialog').returnValue === 'ok' && fb.path;
  $('#folderDialog').returnValue = '';
  fb.resolve?.(ok ? fb.path : null); fb.resolve = null;
});

/** A "Browse…" button next to every folder field. */
for (const input of $$('input[name=repoPath]')) {
  const wrap = document.createElement('div');
  wrap.className = 'path-pick';
  input.replaceWith(wrap);
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'ghost'; btn.innerHTML = fbIco + ' Browse…'; btn.title = 'Pick any folder on this computer';
  wrap.append(input, btn);
  btn.onclick = async () => {
    const chosen = await pickFolder(input.value.trim());
    if (!chosen) return;
    input.value = chosen;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
}

/** New story: chats run in the project folder or one of its sub-folders. */
function projectOfFolder(dir) {
  const norm = (p) => String(p || '').replace(/[\\/]+$/, '').toLowerCase();
  const d = norm(dir);
  return projects().filter((p) => { const r = norm(p.repoPath); return d === r || d.startsWith(r + '\\') || d.startsWith(r + '/'); })
    .sort((a, b) => b.repoPath.length - a.repoPath.length)[0] || null;
}
function syncRepoHint() {
  const dir = $('#repoPath').value.trim();
  $('#repoHint').textContent = dir && !projectOfFolder(dir) ? '(outside the project folder: pick the project folder or a sub-folder)' : '(the project folder, or a sub-folder of it)';
}
$('#repoPath').addEventListener('change', syncRepoHint);
$('#repoPath').addEventListener('input', syncRepoHint);

/** Deep link: #/new?path=C:\some\folder (used by the Explorer "Ask Claude here" menu and the claude-here command). */
function applyPathLink() {
  const q = (location.hash.split('?')[1] || '');
  const dir = new URLSearchParams(q).get('path');
  if (!dir) return;
  const owner = projectOfFolder(dir);
  history.replaceState(null, '', '#/new');
  if (!owner) { toast(`${dir} is outside the project folder`); return; }
  fillFromProject();
  $('#repoPath').value = dir;
  $('#storyProjRow').classList.remove('hidden');
  syncRepoHint();
  toast(`Ready to work in ${dir}`);
  $('#storyForm').story.focus();
}

/** New-story form: take repo, mode, permissions and model from the chosen project. */
function fillFromProject() {
  // The project's folder; the folder row only shows for a #/new?path=<sub-folder> link.
  $('#storyProjRow').classList.add('hidden');
  const p = currentProject();
  if (!p) return;
  const f = $('#storyForm');
  f.repoPath.value = p.repoPath; f.mode.value = p.mode;
  f.permissionMode.value = p.permissionMode; f.model.value = p.model || '';
  f.permissionMode.dispatchEvent(new Event('change'));
  syncPermDanger();
  syncStoryAction();
}
$('#storyProject').onchange = fillFromProject;

function applyDefaults() {
  const c = state.cfg;
  renderProjectPickers();
  renderFlowOpts($('.flow-opts', $('#storyForm')), c.flowDefaults);
  renderActionPicker($('#storyActions'), actionOf($('#storyActions')), syncStoryAction);
  fillFromProject();
  $('#recentRepos').innerHTML = (c.recentRepos || []).map((r) => `<option value="${esc(r)}">`).join('');
}

// ---------- chats panel: hidden by default, the top-bar toggle slides it over the page ----------
/** Number of chats waiting for you, on the toggle (the panel is closed most of the time). */
function sideBadge() {
  const n = (state.runs || []).filter((r) => inScope(r) && needsYou(r)).length;
  const nav = $('#rail [data-nav="chats"]');
  if (nav) { nav.classList.toggle('has-need', n > 0); nav.title = n ? `Chats (${n} need${n === 1 ? 's' : ''} you)` : 'Chats'; }
  const btn = $('#sideToggle');
  if (!btn) return;
  let b = btn.querySelector('.side-badge');
  if (!n) { b?.remove(); btn.title = 'Show chats'; return; }
  if (!b) { b = document.createElement('span'); b.className = 'side-badge'; btn.appendChild(b); }
  b.textContent = n > 9 ? '9+' : String(n);
  btn.title = `Show chats (${n} need${n === 1 ? 's' : ''} you)`;
}
function closeSidebar() {
  document.body.classList.remove('side-open');
  $('#sideToggle')?.setAttribute('aria-expanded', 'false');
}
$('#sideToggle').onclick = () => {
  const open = !document.body.classList.contains('side-open');
  document.body.classList.toggle('side-open', open);
  $('#sideToggle').setAttribute('aria-expanded', String(open));
  if (open) setTimeout(() => $('#runSearch')?.focus(), 120);
};
$('#sideScrim').onclick = closeSidebar;
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && document.body.classList.contains('side-open')) closeSidebar(); });
window.addEventListener('hashchange', closeSidebar);

// Leaving the page (or the browser freezing it in its back/forward cache) closes both streams, so they never
// hold on to the browser's few connections per host; coming back from that cache reloads fresh state.
window.addEventListener('pagehide', () => { try { state.es?.close(); state.globalEs?.close(); } catch { /* ignore */ } });
window.addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });

// ---------- developer options: how the app runs the agents (exact claude commands, prompts, sub-agent calls) ----------
const devOn = () => Boolean(state.cfg?.dev?.showCommands);
function syncDevTab() {
  $('#devTabBtn')?.classList.toggle('hidden', !devOn());
  if (!devOn() && $('#devTabBtn')?.classList.contains('active')) selectTab('overview');
}
$('#devShowCommands')?.addEventListener('change', async (e) => {
  try {
    state.cfg = await api('/api/settings', { method: 'PUT', body: JSON.stringify({ dev: { showCommands: e.target.checked } }) });
    $('#devBadge').textContent = devOn() ? 'On' : 'Off';
    syncDevTab();
    toast(devOn() ? 'Developer options on: open a chat → Developer tab' : 'Developer options off');
  } catch (err) { fail(err); e.target.checked = !e.target.checked; }
});

/** One command line, split into readable parts: the binary, each flag with its value on its own line. */
function devCommandHtml(cmd) {
  // break before each --flag, but never inside a quoted value such as "Bash(npx tsc --noEmit:*)"
  const parts = [];
  let cur = '', quoted = false;
  for (const ch of String(cmd.line || '')) {
    if (ch === '"') quoted = !quoted;
    cur += ch;
    if (!quoted && / --$/.test(cur)) { parts.push(cur.slice(0, -3)); cur = '--'; }
  }
  parts.push(cur);
  return `<div class="dev-cmd"><div class="dev-cmd-h"><b>Command</b><button type="button" class="ghost small" data-copy="${esc(cmd.line)}">Copy</button></div>
    <pre>${parts.map((p) => esc(p)).join(' \\\n  ')}</pre>
    <div class="dev-meta"><span>📁 ${esc(cmd.cwd || '')}</span><span>⌨ ${esc(cmd.stdin || '')}</span></div></div>`;
}
const devDur = (a, b) => (a && b ? `${Math.round((b - a) / 1000)} s` : a ? 'running…' : '');

async function renderDev(run) {
  const box = $('#devPane');
  if (!box) return;
  box.innerHTML = '<p class="muted"><span class="mini-spin"></span> Loading…</p>';
  let d;
  try { d = await api(`/api/runs/${encodeURIComponent(run.id)}/dev`); } catch (e) { box.innerHTML = `<p class="muted">${esc(e.message)}</p>`; return; }
  const turnsOf = (stageId) => d.turns.filter((t) => t.stage === stageId);
  const stages = d.stages.length ? d.stages : [{ id: null, name: 'Claude', commands: [], subagentCalls: [] }];
  box.innerHTML = `<p class="hint">How this chat ran: each agent step is one or more <code>${esc(d.claudeBin)}</code> processes started by the server with the arguments below; the prompt goes on stdin. Sub-agents are not separate processes: the agent starts them with its Task tool inside its own session, and waits for them.</p>
    ${stages.map((st) => {
      const turns = st.id ? turnsOf(st.id) : d.turns.filter((t) => !t.stage);
      const subs = st.subagentCalls || [];
      return `<section class="dev-stage card">
        <div class="dev-stage-h"><b>${esc(st.name || 'Claude')}</b>${st.model ? `<span class="badge">${esc(st.model)}</span>` : ''}${st.effort ? `<span class="badge">effort ${esc(st.effort)}</span>` : ''}${st.permission ? `<span class="badge">${esc(st.permission)}</span>` : ''}</div>
        ${turns.map((t) => `<div class="dev-turn"><div class="muted small">Turn ${esc(t.turn)} · ${esc(fmtAgo ? fmtAgo(t.startedAt) : '')} · ${esc(devDur(t.startedAt, t.endedAt))}</div>${devCommandHtml(t.command)}
          <details class="dev-prompt" data-turn="${esc(t.turn)}"><summary>Prompt sent on stdin</summary><pre class="muted">Open to load…</pre></details></div>`).join('') || '<p class="muted small">No command recorded (started before developer logging existed).</p>'}
        ${subs.length ? `<div class="dev-subs"><b>Sub-agents started by ${esc(st.name)}</b>${(() => {
          // calls that overlap in time ran in parallel
          return subs.map((c) => {
            const par = subs.filter((o) => o !== c && o.startedAt < (c.endedAt || Infinity) && c.startedAt < (o.endedAt || Infinity)).length;
            return `<details class="dev-sub ${esc(c.status)}"><summary><span class="badge ${c.status === 'done' ? 'success' : c.status === 'failed' ? 'danger' : 'waiting'}">${esc(c.status)}</span> ${esc(c.description || c.type)} <span class="muted small">Task(${esc(c.type)})${c.model ? ` · ${esc(c.model)}` : ''} · ${esc(devDur(c.startedAt, c.endedAt))}${par ? ` · in parallel with ${par}` : ''}${c.background ? ' · ⚠ background' : ''}</span></summary>
              <div class="dev-sub-b"><b>Asked</b><pre>${esc(c.prompt || '')}</pre><b>Returned</b><pre>${esc(c.result || '(nothing yet)')}</pre></div></details>`;
          }).join('');
        })()}${st.subagentCheck?.missing?.length ? `<p class="wf-warn">⚠ Not started: ${esc(st.subagentCheck.missing.join(', '))}</p>` : ''}</div>` : ''}
      </section>`;
    }).join('')}`;
  for (const b of $$('#devPane [data-copy]')) b.onclick = () => navigator.clipboard?.writeText(b.dataset.copy).then(() => toast('Command copied'), () => toast('Copy not allowed here', true));
  for (const det of $$('#devPane .dev-prompt')) det.addEventListener('toggle', async () => {
    if (!det.open || det.dataset.loaded) return;
    det.dataset.loaded = '1';
    try { const p = await api(`/api/runs/${encodeURIComponent(run.id)}/dev/prompt/${encodeURIComponent(det.dataset.turn)}`); det.querySelector('pre').textContent = p.prompt; det.querySelector('pre').classList.remove('muted'); }
    catch (e) { det.querySelector('pre').textContent = e.message; }
  });
}

// ---------- init ----------
(async () => {
  try {
    state.cfg = await api('/api/config');
    fillPermSelects();
    applyDefaults();
    renderSecurity();
    state.runs = await api('/api/runs');
    renderSidebar();
    renderAgentCount();
    connectGlobalStream();
    route();
    syncDevTab();
    setInterval(renderSidebar, 60000); // keep "x min ago" fresh
  } catch (e) { fail(e); }
})();

// the app name in the top bar goes to the Dashboard (the project's card and settings)
for (const a of $$('.top-brand, .rail-logo')) a.addEventListener('click', (e) => { e.preventDefault(); toggleSwitch(false); if (location.hash === '#/dashboard') route(); else location.hash = '#/dashboard'; });

// ---------- header search: jump to a page, a project or a chat ----------
(function topSearch() {
  const input = $('#topSearchInput'), menu = $('#topSearchMenu');
  if (!input || !menu) return;
  let items = [], sel = 0;
  const PAGE_ORDER = ['dashboard', 'team', 'skills', 'workflows', 'memory', 'usage', 'overview', 'chats', 'new', 'tickets', 'agents', 'deployments', 'settings'];
  function results(q) {
    q = q.trim().toLowerCase();
    const has = (s) => String(s || '').toLowerCase().includes(q);
    const pages = PAGE_ORDER.filter((v) => !q || has(VIEW_TITLES[v]) || has(v))
      .map((v) => ({ kind: 'Page', label: VIEW_TITLES[v], sub: v === 'settings' ? 'Application' : 'Project', go: () => { location.hash = `#/${v}`; } }));
    const projs = projects().filter((p) => !q || has(p.name))
      .map((p) => ({ kind: 'Project', label: p.name, color: p.color, sub: 'Project overview', go: () => { if (location.hash === '#/overview') route(); else location.hash = '#/overview'; } }));
    const chats = q ? (state.runs || []).filter((r) => has(r.title)).slice(0, 8)
      .map((r) => ({ kind: 'Chat', label: r.title || 'Chat', sub: projectById(r.projectId)?.name || r.status || '', go: () => { location.hash = `#/run/${encodeURIComponent(r.id)}`; } })) : [];
    return [...pages.slice(0, q ? 6 : 13), ...projs.slice(0, 6), ...chats];
  }
  function draw() {
    items = results(input.value);
    sel = Math.min(sel, Math.max(items.length - 1, 0));
    if (!items.length) { menu.innerHTML = '<div class="ts-empty">No matches</div>'; return; }
    let last = '';
    menu.innerHTML = items.map((it, i) => {
      const head = it.kind !== last ? `<div class="ts-group">${it.kind === 'Page' ? 'Pages' : it.kind === 'Project' ? 'Projects' : 'Chats'}</div>` : '';
      last = it.kind;
      const dot = it.kind === 'Project' ? `<span class="ts-dot" style="background:${esc(it.color || '')}"></span>` : '';
      return `${head}<button type="button" class="ts-item${i === sel ? ' on' : ''}" role="option" aria-selected="${i === sel}" data-i="${i}">${dot}<span class="ts-label">${esc(it.label)}</span><span class="ts-sub">${esc(it.sub)}</span></button>`;
    }).join('');
  }
  function open(on) {
    menu.classList.toggle('hidden', !on);
    input.setAttribute('aria-expanded', String(on));
    if (on) draw();
  }
  function pick(i) {
    const it = items[i];
    if (!it) return;
    open(false);
    input.value = '';
    input.blur();
    it.go();
  }
  input.addEventListener('focus', () => { sel = 0; open(true); });
  input.addEventListener('input', () => { sel = 0; open(true); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!items.length) return;
      sel = (sel + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      draw();
      menu.querySelector('.ts-item.on')?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') { e.preventDefault(); pick(sel); }
    else if (e.key === 'Escape') { open(false); input.blur(); }
  });
  menu.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus while clicking a result
  menu.addEventListener('click', (e) => { const b = e.target.closest('[data-i]'); if (b) pick(Number(b.dataset.i)); });
  input.addEventListener('blur', () => setTimeout(() => open(false), 0));
  // "/" focuses the search (not while typing somewhere else)
  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    if (t.closest?.('input, textarea, select, [contenteditable]')) return;
    e.preventDefault();
    input.focus();
  });
})();
