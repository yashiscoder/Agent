/* Agents page (#/team). Left: the project's agents as compact cards (with a confidence badge) and the selected agent's
   details. Right, two tabs:
   - Sub-agent flow: the selected agent's sub-agents as an editable flow of STEPS. Sub-agents in the same step run in
     parallel; steps run one after another; the agent waits for every step and then combines the results. Saved as
     run.subagents[] with an integer `step` (1-based) via PUT /api/team-agents/<slug>?project=<id> { run }.
   - Test: runs the agent once on input you type, without changing files, and shows its answer, the handoff check, the
     skill check with a confidence per skill, and its overall confidence.
   "Edit agent…" still opens the agent dialog (workflows.js) for instructions, model and the other run options.
   Uses app.js globals at call time: $, $$, esc, api, post, toast, fail, state, LS. */
(function () {
  'use strict';
  const MAX_SUBS = 8; // lib/agent-config.js keeps at most 8 sub-agents
  let built = false, pid = null, testing = null, selected = null, tab = 'overview';
  const drafts = new Map();   // `${pid}/${slug}` -> { subs: [...], steps: n } (unsaved flow edits)
  const catalogs = new Map(); // pid -> [{ ref, name, description, source }] | 'loading'
  const stats = new Map();    // pid -> { agents: {...} } | null (not available) | 'loading'
  let saving = false;

  const cfg = () => state.cfg || {};
  const projects = () => cfg().projects || [];
  const agentsOf = (p) => ((cfg().projectAgents || {})[p] || []).filter((a) => a.team);
  const modelLabel = (id) => ((cfg().models || []).find((m) => m.id === id) || {}).label || id || 'project default';
  const plain = (a) => { const d = String(a.description || ''); return d.toLowerCase().startsWith(String(a.name).toLowerCase()) ? d.slice(a.name.length).replace(/^\s*[—–-]+\s*/, '') : d; };
  const human = (s) => { const t = String(s || '').replace(/_/g, ' ').trim(); return t.charAt(0).toUpperCase() + t.slice(1); };
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const LSget = (k) => { try { return LS.get(k); } catch { return null; } };
  const LSset = (k, v) => { try { LS.set(k, v); } catch { /* storage off */ } };
  const SAMPLE = 'JSPS-12 Add a "Feedback" tab on the Contact record page that shows the last 10 feedback entries with their star rating.\n\nAcceptance criteria:\n- Only users with the Support profile see the tab\n- Ratings show as 1-5 stars\n- Empty state when there is no feedback';

  function projectId() {
    if (pid && projects().some((p) => p.id === pid)) return pid;
    pid = window.Workflows?.projectId?.() || projects()[0]?.id || null;
    return pid;
  }
  const current = () => agentsOf(projectId()).find((a) => a.slug === selected) || null;

  // ---------- data: skill catalog + confidence stats ----------
  function loadCatalog(p) {
    if (!p || catalogs.has(p)) return;
    catalogs.set(p, 'loading');
    api(`/api/agent-skills?project=${encodeURIComponent(p)}`)
      .then((r) => catalogs.set(p, Array.isArray(r.skills) ? r.skills : []))
      .catch(() => catalogs.set(p, []))
      .finally(() => { if (p === projectId()) draw(); });
  }
  const catalog = () => { const c = catalogs.get(projectId()); return Array.isArray(c) ? c : []; };
  const skillName = (ref) => (catalog().find((s) => s.ref === ref) || {}).name || String(ref).replace(/^repo:/, '');

  function loadStats(p, force = false) {
    if (!p || (!force && stats.has(p))) return;
    if (!force) stats.set(p, 'loading');
    api(`/api/agent-stats?project=${encodeURIComponent(p)}`)
      .then((r) => stats.set(p, r && typeof r === 'object' ? r : null))
      .catch(() => stats.set(p, null))
      .finally(() => { if (p === projectId()) { drawList(); drawDetails(); } });
  }
  function statOf(slug) {
    const s = stats.get(projectId());
    return s && typeof s === 'object' ? (s.agents || {})[slug] || null : null;
  }
  const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
  const tone = (n) => (n >= 80 ? 'good' : n >= 60 ? 'mid' : 'bad');
  const fmtWhen = (t) => { if (!t) return ''; const d = new Date(t); return Number.isNaN(d.getTime()) ? '' : d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); };
  const fmtDay = (t) => { if (!t) return ''; const d = new Date(t); return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString([], { day: 'numeric', month: 'short' }); };
  /** The number the card shows: average confidence over real runs, else the last test score. */
  function confOf(slug) {
    const s = statOf(slug);
    if (!s) return { value: null, from: '' };
    if (s.runs > 0 && num(s.avgConfidence) !== null) return { value: num(s.avgConfidence), from: 'runs' };
    if (s.test && num(s.test.score) !== null) return { value: num(s.test.score), from: 'test' };
    return { value: null, from: '' };
  }
  function confTip(slug) {
    const s = statOf(slug);
    if (!stats.has(projectId()) || stats.get(projectId()) === 'loading') return 'Loading confidence…';
    if (!s) return 'No confidence data yet: run the agent on a ticket or test it';
    const parts = [`${plural(s.runs || 0, 'run')}`];
    if (num(s.avgConfidence) !== null) parts.push(`average ${num(s.avgConfidence)}%`);
    if (num(s.lastConfidence) !== null) parts.push(`last run ${num(s.lastConfidence)}%${s.lastRunAt ? ` (${fmtWhen(s.lastRunAt)})` : ''}`);
    parts.push(s.test && num(s.test.score) !== null ? `last test ${num(s.test.score)}%${s.test.at ? ` (${fmtWhen(s.test.at)})` : ''}` : 'not tested yet');
    return parts.join(' · ');
  }
  function confBadge(slug) {
    const { value, from } = confOf(slug);
    if (value === null) return `<span class="ap-conf none" title="${esc(confTip(slug))}"><b>–</b><small>no data</small></span>`;
    return `<span class="ap-conf ${tone(value)}" title="${esc(confTip(slug))}"><b>${value}%</b><small>${from === 'test' ? 'test' : 'confidence'}</small></span>`;
  }

  // ---------- flow draft ----------
  const key = (slug) => `${projectId()}/${slug}`;
  function fromRun(a) {
    const subs = (a.run?.subagents || []).map((x) => ({ name: x.name || '', description: x.description || '', model: x.model || '', skills: [...(x.skills || [])], step: Math.max(1, Math.round(Number(x.step) || 1)) }));
    // renumber steps 1..n in order, keeping the groups
    const used = [...new Set(subs.map((x) => x.step))].sort((p, q) => p - q);
    for (const x of subs) x.step = used.indexOf(x.step) + 1;
    return { subs, steps: Math.max(1, used.length) };
  }
  /** What would be saved: steps renumbered so empty steps disappear, sub-agents ordered by step. */
  function compact(d) {
    const used = [...new Set(d.subs.map((x) => x.step))].sort((p, q) => p - q);
    return d.subs.map((x, i) => ({ x, i })).sort((p, q) => p.x.step - q.x.step || p.i - q.i)
      .map(({ x }) => ({ name: x.name.trim(), description: x.description.trim(), skills: x.skills, model: x.model, step: used.indexOf(x.step) + 1 }));
  }
  const sig = (subs) => JSON.stringify(subs.map((x) => [x.name, x.description, x.skills, x.model || '', x.step]));
  function draftOf(a) {
    if (!drafts.has(key(a.slug))) drafts.set(key(a.slug), fromRun(a));
    return drafts.get(key(a.slug));
  }
  const isDirty = (a) => drafts.has(key(a.slug)) && sig(compact(drafts.get(key(a.slug)))) !== sig(compact(fromRun(a)));

  // ---------- layout ----------
  function build() {
    const root = $('#view-team');
    root.innerHTML = `
      <div class="page-head"><div><h1>Agents</h1></div>
        <div class="page-actions"><label class="ap-proj">Project <select id="apProject"></select></label><button type="button" class="primary" id="apNew">+ New agent</button></div></div>
      <div class="ap-grid">
        <div class="ap-left"><div class="ap-list" id="apList" aria-label="Agents"></div></div>
        <section class="ap-right card">
          <div class="tabs ap-tabs" role="tablist"><button type="button" class="tab" role="tab" data-tab="overview">Overview</button><button type="button" class="tab" role="tab" data-tab="flow">Sub-agent flow</button><button type="button" class="tab" role="tab" data-tab="test">Test</button></div>
          <section id="apDetail" class="ap-pane ap-detail" role="tabpanel" aria-live="polite"></section>
          <div id="apFlow" class="ap-pane" role="tabpanel"></div>
          <div id="apTest" class="ap-pane ap-test" role="tabpanel"></div>
        </section>
      </div>`;
    $('#apProject').onchange = (e) => { pid = e.target.value; window.Workflows?.setProject?.(pid); selected = null; draw(); };
    $('#apNew').onclick = () => { window.Workflows?.setProject?.(projectId()); window.Workflows?.openAgentDialog(null); };
    for (const b of $$('#view-team [data-tab]')) b.onclick = () => { tab = b.dataset.tab; LSset('cc.agents.tab', tab); drawRight(); };
    $('#apList').addEventListener('click', (e) => { const c = e.target.closest('[data-slug]'); if (c) select(c.dataset.slug); });
    $('#apList').addEventListener('keydown', (e) => {
      const c = e.target.closest('[data-slug]');
      if (!c) return;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(c.dataset.slug); }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const cards = $$('#apList [data-slug]'); const k = cards.indexOf(c); cards[k + (e.key === 'ArrowDown' ? 1 : -1)]?.focus(); }
    });
    wireFlow();
    window.addEventListener('cc:agents-changed', () => { if (built) draw(); });
    tab = ['overview', 'flow', 'test'].includes(LSget('cc.agents.tab')) ? LSget('cc.agents.tab') : 'overview';
    selected = LSget('cc.agents.sel') || null;
    built = true;
  }

  function select(slug) {
    if (slug === selected) return;
    selected = slug;
    LSset('cc.agents.sel', slug);
    drawList(); drawDetails(); drawRight();
  }

  function draw() {
    if (!built) return;
    const ps = projects();
    $('#apProject').innerHTML = ps.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('') || '<option value="">No project yet</option>';
    $('#apProject').value = projectId() || '';
    loadCatalog(projectId());
    loadStats(projectId());
    const list = agentsOf(projectId());
    if (!list.some((a) => a.slug === selected)) selected = list[0]?.slug || null;
    drawList(); drawDetails(); drawRight();
  }

  // ---------- left: cards + details ----------
  function card(a) {
    const subs = a.run?.subagents || [];
    const on = selected === a.slug;
    // Short card: the rest (skills, read-only, template, …) is in the Overview tab.
    const badges = [
      `<span class="wf-badge model">◆ ${esc(modelLabel(a.model))}</span>`,
      subs.length ? `<span class="wf-badge" title="${esc(subs.map((x) => x.name).join(', '))}">${plural(subs.length, 'sub-agent')}</span>` : '',
      isDirty(a) ? '<span class="wf-badge ap-unsaved">unsaved</span>' : '',
    ].filter(Boolean).join('');
    return `<article class="ap-card${on ? ' on' : ''}" data-slug="${esc(a.slug)}" role="button" aria-pressed="${on}" tabindex="${on ? 0 : -1}">
      <div class="ap-head"><span class="ap-ico" aria-hidden="true">${esc(a.icon || '🤖')}</span>
        <div class="grow"><b>${esc(a.name)}</b><small class="ap-one">${esc(plain(a) || 'No description yet')}</small></div>
        ${confBadge(a.slug)}</div>
      <div class="wf-badges ap-short">${badges}</div>
    </article>`;
  }

  function drawList() {
    if (!built) return;
    const list = agentsOf(projectId());
    $('#apList').innerHTML = list.map(card).join('') || '<div class="card muted">No agents in this project yet. Run project setup (it installs the agent team), or click <b>+ New agent</b>.</div>';
    if (list.length && !list.some((a) => a.slug === selected)) $('#apList [data-slug]')?.setAttribute('tabindex', '0');
  }

  function drawDetails() {
    const box = $('#apDetail');
    if (!box) return;
    const a = current();
    if (!a) { box.innerHTML = '<p class="hint">Pick an agent on the left to see its overview.</p>'; return; }
    // Human effort vs AI over this agent's finished steps (framework rubric estimate vs its real run time).
    const effLine = (st) => {
      if (!st?.estimates) return '';
      const h = (x) => (x >= 10 ? `${Math.round(x)} h` : x >= 1 ? `${Math.round(x * 10) / 10} h` : `${Math.max(1, Math.round(x * 60))} min`);
      const ai = (st.aiMs || 0) / 3600000;
      return `<p class="ap-eff">⏱ <b>${h(st.humanHours)}</b> of human work done in <b>${h(ai)}</b> of AI time${ai > 0 ? ` · <b>${Math.max(1, Math.round(st.humanHours / ai))}×</b> faster` : ''} <span class="muted">(${st.estimates} step${st.estimates > 1 ? 's' : ''}, before review)</span></p>`;
    };
    const r = a.run || {};
    const fields = r.handoff?.fields || [];
    const all = agentsOf(projectId());
    const fixer = r.check?.fixAgent ? (all.find((x) => x.slug === r.check.fixAgent) || {}).name || r.check.fixAgent : '';
    const s = statOf(a.slug);
    const statsState = stats.get(projectId());
    const confRows = statsState === 'loading' || !stats.has(projectId()) ? '<p class="muted">Loading…</p>'
      : !s ? '<p class="muted">– No confidence data yet. It appears after the agent runs on a ticket or after a test.</p>'
      : `<div class="ap-confgrid">
          <div><span>Average</span><b class="${num(s.avgConfidence) !== null ? tone(num(s.avgConfidence)) : ''}">${num(s.avgConfidence) !== null ? `${num(s.avgConfidence)}%` : '–'}</b><small>${plural(s.runs || 0, 'run')}</small></div>
          <div><span>Last run</span><b class="${num(s.lastConfidence) !== null ? tone(num(s.lastConfidence)) : ''}">${num(s.lastConfidence) !== null ? `${num(s.lastConfidence)}%` : '–'}</b><small title="${esc(fmtWhen(s.lastRunAt))}">${esc(fmtDay(s.lastRunAt) || 'never')}</small></div>
          <div><span>Last test</span><b class="${num(s.test?.score) !== null ? tone(num(s.test.score)) : ''}">${num(s.test?.score) !== null ? `${num(s.test.score)}%` : '–'}</b><small title="${esc(s.test ? fmtWhen(s.test.at) : '')}">${esc(s.test ? fmtDay(s.test.at) : 'not tested')}</small></div>
        </div>${effLine(s)}`;
    box.innerHTML = `
      <div class="ap-dhead"><span class="ap-ico big" aria-hidden="true">${esc(a.icon || '🤖')}</span><div class="grow"><h2>${esc(a.name)}</h2><small class="muted">${esc(modelLabel(a.model))} · ${a.canEdit ? 'changes code' : 'read-only'}${a.check ? ' · checks work' : ''}</small></div></div>
      <p class="ap-desc">${esc(plain(a) || 'No description yet.')}</p>
      <dl class="ap-dl">
        <dt>Sub-agents</dt><dd>${(r.subagents || []).length ? `<div class="ad-chips">${r.subagents.map((x) => `<span class="ad-chip ap-chip" title="${esc(x.description || '')}">${esc(x.name)}</span>`).join('')}</div>` : '<span class="muted">None: it works alone</span>'}${a.project ? '' : '<span class="muted"> · still the framework template (the first save copies it into this project)</span>'}</dd>
        <dt>Skills</dt><dd>${r.skills?.length ? `<div class="ad-chips">${r.skills.map((x) => `<span class="ad-chip ap-chip">${esc(skillName(x))}</span>`).join('')}</div>` : '<span class="muted">None of its own</span>'}</dd>
        <dt>Passes on</dt><dd>${fields.length ? fields.map((f) => `${esc(human(f.name))}${f.required ? '' : ' <span class="muted">(optional)</span>'}`).join(', ') : '<span class="muted">Its answer only (no fixed fields)</span>'}${r.handoff?.ticketSummary !== false ? '<span class="muted"> · plus a ticket summary</span>' : ''}</dd>
        <dt>Asks on the ticket</dt><dd>${r.ticket?.clarify ? 'Yes, it can ask questions on the ticket and wait for an answer' : 'No'}</dd>
        <dt>Its findings are fixed by</dt><dd>${a.check ? (fixer ? esc(fixer) : '<span class="muted">Nobody set</span>') : '<span class="muted">Not a checking agent</span>'}</dd>
        <dt>Confidence</dt><dd>${confRows}</dd>
      </dl>
      <div class="ap-actions"><button type="button" class="secondary small" id="apEdit">Edit agent…</button><button type="button" class="secondary small" id="apGoTest">Test it</button></div>`;
    $('#apEdit').onclick = () => { window.Workflows?.setProject?.(projectId()); window.Workflows?.openAgentDialog(a); };
    $('#apGoTest').onclick = () => { tab = 'test'; LSset('cc.agents.tab', tab); drawRight(); $('#apInput')?.focus(); };
  }

  // ---------- right: tabs ----------
  function drawRight() {
    if (!built) return;
    for (const b of $$('#view-team [data-tab]')) { const on = b.dataset.tab === tab; b.classList.toggle('active', on); b.setAttribute('aria-selected', String(on)); }
    $('#apDetail').hidden = tab !== 'overview';
    $('#apFlow').hidden = tab !== 'flow';
    $('#apTest').hidden = tab !== 'test';
    if (tab === 'overview') drawDetails(); else if (tab === 'flow') drawFlow(); else drawTest(current());
  }

  // ---------- sub-agent flow ----------
  const modelOptions = (sel, a) => `<option value="">Same as the agent (${esc(modelLabel(a.model))})</option>${(cfg().models || []).map((m) => `<option value="${esc(m.id)}"${m.id === sel ? ' selected' : ''}>${esc(m.label)}</option>`).join('')}${sel && !(cfg().models || []).some((m) => m.id === sel) ? `<option value="${esc(sel)}" selected>${esc(sel)}</option>` : ''}`;

  /** A sub-agent in the flow: a compact card. Its fields are changed in a modal (openSub). */
  function subBox(x, i, d, a) {
    const last = x.step === d.steps;
    const desc = String(x.description || '').trim();
    return `<div class="ap-sub ap-sub-card" data-i="${i}">
      <button type="button" class="ap-sub-open" data-act="edit" title="Edit ${esc(x.name || 'this sub-agent')}">
        <span class="ap-sub-t"><b>${esc(x.name || 'Unnamed sub-agent')}</b><span class="ap-sub-edit" aria-hidden="true">✎</span></span>
        <small class="${desc ? '' : 'muted'}">${esc(desc ? (desc.length > 110 ? `${desc.slice(0, 110)}…` : desc) : 'No description yet: click to edit')}</small>
        <span class="ap-sub-tags"><span class="ap-tag">◆ ${esc(x.model ? modelLabel(x.model) : 'same model')}</span>${x.skills.length ? `<span class="ap-tag">🧠 ${plural(x.skills.length, 'skill')}</span>` : ''}</span>
      </button>
      <div class="ap-sub-move">
        <button type="button" class="small secondary" data-act="prev"${x.step === 1 && d.subs.filter((y) => y.step === 1).length === 1 ? ' disabled' : ''} title="${x.step === 1 ? 'Put it in a new step before this one' : 'Move to the previous step'}" aria-label="Move earlier">↑</button>
        <button type="button" class="small secondary" data-act="next"${last && d.subs.filter((y) => y.step === x.step).length === 1 ? ' disabled' : ''} title="${last ? 'Put it in a new step after this one' : 'Move to the next step'}" aria-label="Move later">↓</button>
        <button type="button" class="small secondary ap-x" data-act="remove" title="Remove this sub-agent" aria-label="Remove ${esc(x.name || 'sub-agent')}">✕</button>
      </div>
    </div>`;
  }

  // ---------- sub-agent editor (modal) ----------
  let editing = null; // { slug, i } of the sub-agent open in the modal
  function subDlg() {
    let dlg = document.getElementById('apSubDlg');
    if (dlg) return dlg;
    dlg = document.createElement('dialog');
    dlg.id = 'apSubDlg';
    dlg.className = 'ap-sub-dlg';
    dlg.setAttribute('aria-labelledby', 'apSubDlgT');
    document.body.appendChild(dlg);
    const sub = () => { const a = current(); return a && editing && editing.slug === a.slug ? draftOf(a).subs[editing.i] || null : null; };
    dlg.addEventListener('input', (e) => {
      const f = e.target.dataset.f, x = sub();
      if (!x || !f || f === 'model') return;
      x[f] = e.target.value;
      if (f === 'name') $('#apSubDlgT').textContent = e.target.value.trim() || 'New sub-agent';
      touch();
    });
    dlg.addEventListener('change', (e) => {
      const x = sub();
      if (!x) return;
      if (e.target.dataset.f === 'model') { x.model = e.target.value; touch(); }
      if (e.target.dataset.act === 'skill' && e.target.value) { if (!x.skills.includes(e.target.value)) x.skills.push(e.target.value); drawSub(); touch(); }
    });
    dlg.addEventListener('click', (e) => {
      if (e.target === dlg) { dlg.close(); return; } // backdrop
      const b = e.target.closest('button[data-act]');
      const a = current(), x = sub();
      if (!b || !a || !x || b.disabled) return;
      if (b.dataset.act === 'done') { dlg.close(); return; }
      if (b.dataset.act === 'unskill') { x.skills = x.skills.filter((r) => r !== b.dataset.ref); drawSub(); touch(); return; }
      if (b.dataset.act === 'remove') {
        if ((x.name || x.description) && !window.confirm(`Remove the sub-agent "${x.name || 'unnamed'}"?`)) return;
        const d = draftOf(a);
        d.subs.splice(editing.i, 1);
        tidy(d);
        dlg.close();
      }
    });
    dlg.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); dlg.close(); } });
    dlg.addEventListener('close', () => { editing = null; drawFlow(); touch(); });
    return dlg;
  }
  function drawSub() {
    const dlg = subDlg(), a = current();
    const x = a && editing ? draftOf(a).subs[editing.i] : null;
    if (!x) { if (dlg.open) dlg.close(); return; }
    const free = catalog().filter((s) => !x.skills.includes(s.ref));
    const focused = document.activeElement && dlg.contains(document.activeElement) ? document.activeElement.dataset.f : null;
    dlg.innerHTML = `<form method="dialog" class="ap-sub-form" data-i="${editing.i}">
      <div class="ap-sub-dlg-head"><div class="grow"><small class="muted">${esc(a.icon || '🤖')} ${esc(a.name)} · step ${x.step}</small><h2 id="apSubDlgT">${esc(x.name.trim() || 'New sub-agent')}</h2></div>
        <button type="button" class="icon-btn" data-act="done" title="Close" aria-label="Close">✕</button></div>
      <label>Name <input data-f="name" value="${esc(x.name)}" placeholder="e.g. Security checker" maxlength="40"></label>
      <label>What it does <textarea data-f="description" rows="4" maxlength="300" placeholder="What this sub-agent checks or builds, and what it hands back">${esc(x.description)}</textarea></label>
      <label>Model <select data-f="model">${modelOptions(x.model, a)}</select></label>
      <div class="ap-sub-skills-field"><span class="field-label">Skills</span>
        <div class="ap-sub-skills">
          ${x.skills.map((r) => `<span class="ad-chip ap-chip" title="${esc((catalog().find((s) => s.ref === r) || {}).description || r)}">${esc(skillName(r))}<button type="button" data-act="unskill" data-ref="${esc(r)}" aria-label="Remove skill ${esc(skillName(r))}">✕</button></span>`).join('') || '<span class="muted">No skills yet.</span>'}
          ${x.skills.length < 10 ? `<select class="ap-addskill" data-act="skill" aria-label="Add a skill"><option value="">+ add a skill</option>${free.map((s) => `<option value="${esc(s.ref)}">${esc(s.name)}${s.source ? ` · ${esc(s.source)}` : ''}</option>`).join('')}</select>` : ''}
        </div></div>
      <div class="ap-sub-dlg-foot"><button type="button" class="ghost danger-text" data-act="remove">Remove sub-agent</button><span class="grow"></span>
        <span class="muted small-note">Changes apply to the flow; click “Save flow” to keep them.</span>
        <button type="button" class="primary" data-act="done">Done</button></div>
    </form>`;
    if (focused) dlg.querySelector(`[data-f="${focused}"]`)?.focus();
  }
  function openSub(i) {
    const a = current();
    if (!a || !draftOf(a).subs[i]) return;
    editing = { slug: a.slug, i };
    const dlg = subDlg();
    drawSub();
    if (!dlg.open) dlg.showModal();
    const name = dlg.querySelector('[data-f="name"]');
    (name && !name.value.trim() ? name : dlg.querySelector('[data-f="description"]'))?.focus();
  }

  function explain(d, a) {
    const groups = [];
    for (let s = 1; s <= d.steps; s++) groups.push(d.subs.filter((x) => x.step === s).map((x) => x.name.trim() || 'an unnamed sub-agent'));
    const filled = groups.filter((g) => g.length);
    if (!filled.length) return `${esc(a.name)} works alone: it has no sub-agents. Add one to split its work.`;
    const list = (g) => (g.length === 1 ? `<b>${esc(g[0])}</b>` : `${g.slice(0, -1).map((n) => `<b>${esc(n)}</b>`).join(', ')} and <b>${esc(g[g.length - 1])}</b>`);
    const out = filled.map((g, k) => {
      const prev = filled[k - 1];
      const start = k === 0 ? 'Step 1:' : `Step ${k + 1} starts when ${prev.length === 1 ? 'that one is' : prev.length === 2 ? 'both are' : `all ${prev.length} are`} done:`;
      return `${start} ${list(g)} ${g.length === 1 ? 'works' : 'work at the same time'}.`;
    });
    out.push(`Then ${esc(a.name)} combines their results.`);
    return out.join(' ');
  }

  function drawFlow() {
    const box = $('#apFlow');
    const a = current();
    if (!a) { box.innerHTML = '<p class="hint">Pick an agent on the left to see its sub-agents.</p>'; return; }
    const d = draftOf(a);
    const dirty = isDirty(a);
    const lanes = [];
    for (let s = 1; s <= d.steps; s++) {
      const members = d.subs.map((x, i) => ({ x, i })).filter(({ x }) => x.step === s);
      lanes.push(`<div class="ap-arrow" aria-hidden="true"></div>
        <section class="ap-step" data-step="${s}" aria-label="Step ${s}">
          <header><span class="ap-stepno">Step ${s}</span><span class="muted">${members.length > 1 ? `${members.length} sub-agents in parallel` : members.length ? '1 sub-agent' : 'empty step'}</span>
            ${members.length || d.steps === 1 ? '' : `<button type="button" class="small secondary" data-act="dropstep" data-step="${s}">Remove step</button>`}</header>
          <div class="ap-lane">${members.map(({ x, i }) => subBox(x, i, d, a)).join('')}
            ${d.subs.length < MAX_SUBS ? `<button type="button" class="ap-add" data-act="add" data-step="${s}">+ Add sub-agent${members.length ? ' in parallel' : ''}</button>` : ''}</div>
        </section>`);
    }
    box.innerHTML = `
      <div class="ap-flowhead"><div><h2>${esc(a.icon || '🤖')} ${esc(a.name)}: sub-agent flow</h2>
        <p class="ap-explain">${explain(d, a)}</p></div></div>
      <div class="ap-flow">
        <div class="ap-node"><span class="ap-ico" aria-hidden="true">${esc(a.icon || '🤖')}</span><div><b>${esc(a.name)}</b><small>gets the ticket and hands work to its sub-agents</small></div></div>
        ${lanes.join('')}
        <div class="ap-addstep-wrap"><button type="button" class="small secondary" data-act="addstep"${d.subs.length >= MAX_SUBS ? ' disabled title="At most 8 sub-agents"' : ''}>+ Add a step</button></div>
        <div class="ap-arrow" aria-hidden="true"></div>
        <div class="ap-node end"><span class="ap-ico" aria-hidden="true">🧩</span><div><b>${esc(a.name)} combines the results</b><small>waits for every step, then writes its answer and handoff</small></div></div>
      </div>
      <div class="ap-savebar${dirty ? ' dirty' : ''}">
        <span class="ap-savestate">${dirty ? '● Unsaved changes' : 'All changes saved'}</span>
        <span class="muted small-note">${d.subs.length}/${MAX_SUBS} sub-agents</span>
        <span class="grow"></span>
        <button type="button" class="secondary small" data-act="revert"${dirty ? '' : ' disabled'}>Discard</button>
        <button type="button" class="primary small" data-act="save"${dirty && !saving ? '' : ' disabled'}>${saving ? 'Saving…' : 'Save flow'}</button>
      </div>`;
  }

  /** Light refresh after typing: the explanation, the save bar and the card's "unsaved" badge, without re-rendering inputs. */
  function touch() {
    const a = current();
    if (!a) return;
    const d = draftOf(a);
    const ex = $('#apFlow .ap-explain');
    if (ex) ex.innerHTML = explain(d, a);
    const dirty = isDirty(a);
    const bar = $('#apFlow .ap-savebar');
    if (bar) {
      bar.classList.toggle('dirty', dirty);
      bar.querySelector('.ap-savestate').textContent = dirty ? '● Unsaved changes' : 'All changes saved';
      bar.querySelector('[data-act="revert"]').disabled = !dirty;
      bar.querySelector('[data-act="save"]').disabled = !dirty || saving;
    }
    drawList();
  }

  function wireFlow() {
    const box = $('#apFlow');
    box.addEventListener('input', (e) => {
      const f = e.target.dataset.f;
      const el = e.target.closest('[data-i]');
      const a = current();
      if (!f || !el || !a || f === 'model') return;
      draftOf(a).subs[Number(el.dataset.i)][f] = e.target.value;
      touch();
    });
    box.addEventListener('change', (e) => {
      const el = e.target.closest('[data-i]');
      const a = current();
      if (!el || !a) return;
      const x = draftOf(a).subs[Number(el.dataset.i)];
      if (e.target.dataset.f === 'model') { x.model = e.target.value; touch(); }
      if (e.target.dataset.act === 'skill' && e.target.value) { if (!x.skills.includes(e.target.value)) x.skills.push(e.target.value); drawFlow(); touch(); }
    });
    box.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-act]');
      const a = current();
      if (!b || !a || b.disabled) return;
      const d = draftOf(a);
      const i = b.closest('[data-i]') ? Number(b.closest('[data-i]').dataset.i) : -1;
      const x = d.subs[i];
      const act = b.dataset.act;
      if (act === 'save') { save(a); return; }
      if (act === 'edit') { openSub(i); return; }
      if (act === 'revert') { drafts.delete(key(a.slug)); drawFlow(); touch(); return; }
      if (act === 'add') {
        if (d.subs.length >= MAX_SUBS) { toast(`An agent can have at most ${MAX_SUBS} sub-agents`, true); return; }
        d.subs.push({ name: '', description: '', model: '', skills: [], step: Number(b.dataset.step) });
        drawFlow(); touch();
        openSub(d.subs.length - 1); // a new sub-agent opens straight in the editor
        return;
      }
      if (act === 'addstep') { d.steps += 1; drawFlow(); return; }
      if (act === 'dropstep') {
        const s = Number(b.dataset.step);
        for (const y of d.subs) if (y.step > s) y.step -= 1;
        d.steps = Math.max(1, d.steps - 1);
        drawFlow(); touch(); return;
      }
      if (!x) return;
      if (act === 'remove') {
        if ((x.name || x.description) && !window.confirm(`Remove the sub-agent "${x.name || 'unnamed'}"?`)) return;
        d.subs.splice(i, 1);
      } else if (act === 'unskill') {
        x.skills = x.skills.filter((r) => r !== b.dataset.ref);
      } else if (act === 'prev') {
        if (x.step === 1) { for (const y of d.subs) if (y !== x) y.step += 1; d.steps += 1; } else x.step -= 1;
      } else if (act === 'next') {
        if (x.step === d.steps) { d.steps += 1; }
        x.step += 1;
      }
      // drop steps that a move left empty (steps the user added on purpose stay until they remove them)
      if (act === 'prev' || act === 'next' || act === 'remove') tidy(d);
      drawFlow(); touch();
    });
  }
  function tidy(d) {
    const used = [...new Set(d.subs.map((x) => x.step))].sort((p, q) => p - q);
    for (const x of d.subs) x.step = used.indexOf(x.step) + 1;
    d.steps = Math.max(1, used.length);
  }

  async function save(a) {
    const d = draftOf(a);
    const subs = compact(d);
    const unnamed = subs.findIndex((x) => !x.name);
    if (unnamed >= 0) { toast('Give every sub-agent a name before saving', true); openSub(d.subs.findIndex((x) => !String(x.name || '').trim())); return; }
    const names = subs.map((x) => x.name.toLowerCase());
    if (new Set(names).size !== names.length) { toast('Two sub-agents have the same name: give each one its own name', true); return; }
    saving = true; touch();
    try {
      const run = { ...(a.run || {}), subagents: subs };
      const res = await api(`/api/team-agents/${encodeURIComponent(a.slug)}?project=${encodeURIComponent(projectId())}`, { method: 'PUT', body: JSON.stringify({ run }) });
      state.cfg = res;
      drafts.delete(key(a.slug));
      const saved = agentsOf(projectId()).find((x) => x.slug === a.slug);
      const lostSteps = subs.some((x) => x.step > 1) && saved && !(saved.run?.subagents || []).some((x) => Number(x.step) > 1);
      if (lostSteps) toast('Saved, but the server did not keep the step order yet (all sub-agents now share step 1)', true);
      else toast(`Saved the sub-agent flow of ${a.name}`);
      saving = false;
      window.dispatchEvent(new CustomEvent('cc:agents-changed'));
    } catch (e) { fail(e); } finally { saving = false; if (tab === 'flow') touch(); }
  }

  // ---------- test (unchanged behaviour) ----------
  function drawTest(a) {
    const box = $('#apTest');
    if (!a) { box.innerHTML = '<h2>Test an agent</h2><p class="hint">Pick an agent on the left, type an input (for example a ticket), and see how it answers, which skills it applied and how confident it is. Nothing in the project is changed.</p>'; return; }
    const models = cfg().models || [];
    box.innerHTML = `<h2>Test ${esc(a.icon || '')} ${esc(a.name)}</h2>
      <p class="hint">Runs the agent once on your input. Nothing in the project is changed.</p>
      <label>Input <textarea id="apInput" rows="8" placeholder="Paste a ticket or a request">${esc(LSget(`cc.test.${a.slug}`) || SAMPLE)}</textarea></label>
      <div class="row"><label class="grow">Model <select id="apModel"><option value="">${esc(modelLabel(a.model))} (its own)</option>${models.map((m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('')}</select></label>
        <label class="check ap-read"><input type="checkbox" id="apRead"> May read the project files (read-only)</label></div>
      <div class="form-actions"><button type="button" class="primary" id="apRun">▶ Run test</button><span class="muted" id="apState"></span></div>
      <div id="apResult"></div>`;
    $('#apRun').onclick = () => runTest(a);
    $('#apInput').oninput = (e) => LSset(`cc.test.${a.slug}`, e.target.value);
    if (testing?.slug === a.slug && testing.result) showResult(testing.result);
  }

  async function runTest(a) {
    const input = $('#apInput').value.trim();
    if (input.length < 5) { toast('Write an input to test with', true); return; }
    const p = projectId();
    $('#apRun').disabled = true;
    $('#apState').innerHTML = '<span class="spinner small" aria-hidden="true"></span> Running… (usually 20–90 s)';
    $('#apResult').innerHTML = '';
    try {
      const r = await post(`/api/team-agents/${encodeURIComponent(a.slug)}/test?project=${encodeURIComponent(p)}`, { input, model: $('#apModel').value, readRepo: $('#apRead').checked });
      testing = { slug: a.slug, result: r };
      if (selected === a.slug && tab === 'test') showResult(r);
    } catch (e) { fail(e); } finally {
      if ($('#apRun')) { $('#apRun').disabled = false; $('#apState').textContent = ''; }
      loadStats(p, true); // the test score feeds the confidence badge
    }
  }

  function showResult(r) {
    const box = $('#apResult');
    if (!box) return;
    if (!r.ok) { box.innerHTML = `<p class="wf-warn">⚠ The test did not finish: ${esc(r.note || 'unknown error')}</p>`; return; }
    const sk = r.skills;
    const conf = r.confidence?.score ?? null;
    const overall = r.overall !== undefined ? r.overall : sk ? (conf === null ? sk.score : Math.min(sk.score, conf)) : conf;
    const dev = Boolean(cfg().dev?.showCommands);
    const cmd = r.command || null;
    const devHtml = !dev ? '' : `${cmd?.line ? `<div class="ap-cmd"><div class="ap-cmd-head"><b>Claude command</b><button type="button" class="secondary small" id="apCopyCmd">Copy</button></div>
        <pre>${esc(cmd.line)}</pre>
        ${cmd.cwd ? `<small>Folder: <code>${esc(cmd.cwd)}</code></small>` : ''}
        ${cmd.stdin ? `<small>Input: ${esc(typeof cmd.stdin === 'string' ? cmd.stdin : 'sent on standard input')}</small>` : ''}
        ${cmd.systemFile ? `<small>System prompt file: <code>${esc(cmd.systemFile)}</code></small>` : ''}</div>` : ''}
      ${r.system ? `<details class="ap-answer"><summary>System prompt sent</summary><pre>${esc(r.system)}</pre></details>` : ''}`;
    box.innerHTML = `
      <div class="ap-score ${overall === null ? '' : tone(overall)}"><b>${overall === null ? '–' : `${overall}%`}</b><span>overall confidence${r.verdict ? ` · verdict ${esc(r.verdict === 'APPROVED' ? 'approved' : 'changes needed')}` : ''} · ${esc(modelLabel(r.model))} · ${Math.round((r.ms || 0) / 1000)} s</span></div>
      ${sk ? `<h3>Skill check ${sk.ok ? '<span class="badge success">all applied</span>' : '<span class="badge warning">needs a look</span>'}</h3>
        <div class="ap-tablewrap"><table class="ap-skills"><thead><tr><th>Skill</th><th>By</th><th>Applied</th><th>Confidence</th></tr></thead><tbody>
        ${sk.report.map((x) => `<tr><td>${esc(x.skill)}</td><td>${esc(x.by)}</td><td>${esc(x.applied)}</td><td><span class="ap-bar ${tone(x.confidence)}"><i style="width:${Number(x.confidence) || 0}%"></i></span> ${x.applied === 'not relevant' ? 'n/a' : `${esc(x.confidence)}%`}${x.evidence ? `<small>${esc(x.evidence)}</small>` : ''}</td></tr>`).join('')}
        ${sk.missing.map((m) => `<tr class="miss"><td>${esc(m)}</td><td colspan="3">not reported</td></tr>`).join('')}</tbody></table></div>` : ''}
      <h3>Handoff</h3>
      ${r.handoff.fields.length ? `<div class="ad-chips">${r.handoff.fields.map((f) => `<span class="ad-chip ${f.present ? 'ok' : 'no'}">${f.present ? '✓' : '✗'} ${esc(f.name.replace(/_/g, ' '))}${f.required ? ' *' : ''}</span>`).join('')}</div>` : `<p class="muted">${r.handoff.found ? 'It handed over a JSON block.' : 'No handoff JSON found.'}</p>`}
      ${r.confidence?.reason ? `<p class="hint">Agent's own confidence: ${esc(r.confidence.score)}% — ${esc(r.confidence.reason)}</p>` : ''}
      <details class="ap-answer" open><summary>Full answer</summary><pre>${esc(r.text || '')}</pre></details>
      ${devHtml}`;
    const cp = $('#apCopyCmd');
    if (cp) cp.onclick = async () => { try { await navigator.clipboard.writeText(cmd.line); toast('Command copied'); } catch { toast('Could not copy: select the text and copy it', true); } };
  }

  function render() {
    if (!state.cfg) return;
    if (!built) build();
    draw();
  }
  window.AgentsPage = { render };
})();
