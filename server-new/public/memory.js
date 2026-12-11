/* Memory page: the lessons every agent learned, per project. Agents write lessons at the end of each task in a
   workflow; the best ones go into the agent's next prompt. Here you can read them, pin the important ones (always
   used first), fix or delete wrong ones, add your own, or make an agent forget everything for a project.
   Uses app.js globals at call time: $, $$, esc, api, post, toast, fail, state, fmtAgo, LS, projects. */
(function () {
  'use strict';

  const BUILTIN = [
    { id: 'planner', name: 'Planner', icon: '🧭' }, { id: 'developer', name: 'Developer', icon: '🛠' },
    { id: 'integrator', name: 'Integrator', icon: '🔗' }, { id: 'tester', name: 'Tester', icon: '🧪' },
    { id: 'reviewer', name: 'Reviewer', icon: '🔍' }, { id: 'security', name: 'Security', icon: '🛡' },
  ];
  let built = false;
  let projectId = null;
  let agentId = null;
  let data = null;     // GET /api/memory/:project
  let editing = null;  // note id being edited
  let loading = 0;

  const cfg = () => state.cfg || {};
  // The agent team first (the agents your pipeline uses), then the built-in agents and your own.
  const agentsFor = (pid) => [...(cfg().frameworkAgents || []).filter((a) => a.team).map((a) => ({ id: a.id, name: a.name, icon: a.icon || '🤝', team: true })), ...BUILTIN, ...(cfg().customAgents || []).filter((a) => !a.projectId || a.projectId === pid)
    .map((a) => ({ id: a.id, name: a.name, icon: a.icon || '🤖', custom: true, own: Boolean(a.projectId) }))];
  const notes = () => data?.agents?.[agentId] || [];

  function build() {
    $('#view-memory').innerHTML = `
      <div class="page-head"><div><h1>Agent memory</h1></div>
        <div class="page-actions hidden"><label class="mem-proj">Project <select id="memProject"></select></label></div></div>
      <div class="mem-projtabs" id="memProjTabs" role="tablist" aria-label="Project"></div>
      <div class="dp-page mem-page">
        <aside class="dp-side"><ul class="dp-list" id="memAgents"></ul></aside>
        <section class="dp-main card" id="memMain"></section>
      </div>`;
    $('#memProject').onchange = (e) => { projectId = e.target.value; LS.set('cc.memProject', projectId); editing = null; drawProjTabs(); load(); };
    // project-wise: one tab per project
    $('#memProjTabs').addEventListener('click', (e) => {
      const b = e.target.closest('[data-mp]');
      if (!b || b.dataset.mp === projectId) return;
      projectId = b.dataset.mp; LS.set('cc.memProject', projectId); editing = null;
      $('#memProject').value = projectId;
      drawProjTabs(); load();
    });
    built = true;
  }

  function fromHash() {
    const q = new URLSearchParams((location.hash.split('?')[1] || ''));
    return { agent: q.get('agent'), project: q.get('project') };
  }

  function render() {
    if (!state.cfg) return;
    if (!built) build();
    const projs = projects();
    const h = fromHash();
    const valid = (id) => projs.some((p) => p.id === id);
    projectId = [h.project, projectId, LS.get('cc.memProject'), state.projectFilter, projs[0]?.id].find(valid) || null;
    $('#memProject').innerHTML = projs.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    if (projectId) $('#memProject').value = projectId;
    if (h.agent) agentId = h.agent;
    drawProjTabs();
    load();
  }
  function drawProjTabs() {
    $('#memProjTabs').innerHTML = projects().map((p) => `<button type="button" role="tab" class="mem-ptab${p.id === projectId ? ' on' : ''}" data-mp="${esc(p.id)}" aria-selected="${p.id === projectId}">
      <span class="dot" style="background:${esc(p.color)}" aria-hidden="true"></span>${esc(p.name)}</button>`).join('');
  }
  /** Config changed elsewhere (an agent was added or renamed): redraw the agent list. */
  function refresh() { if (built && data) renderAgents(); }

  async function load() {
    if (!projectId) { $('#memAgents').innerHTML = ''; $('#memMain').innerHTML = '<p class="muted">Create a project first.</p>'; return; }
    const ticket = ++loading;
    try {
      const res = await api(`/api/memory/${encodeURIComponent(projectId)}`);
      if (ticket !== loading) return;
      data = res;
      renderAll();
    } catch (e) { fail(e); }
  }
  function renderAll() {
    const list = agentsFor(projectId);
    if (!list.some((a) => a.id === agentId)) agentId = list.find((a) => data.agents[a.id]?.length)?.id || 'developer';
    renderAgents(); renderMain();
  }

  function renderAgents() {
    const list = agentsFor(projectId);
    const row = (a) => {
      const n = data.agents[a.id]?.length || 0;
      return `<li><button type="button" class="dp-row${a.id === agentId ? ' on' : ''}" data-mem-agent="${esc(a.id)}">
        <span class="dp-tile" aria-hidden="true">${esc(a.icon)}</span>
        <span class="dp-row-t"><b>${esc(a.name)}</b><small>${n ? `${n} lesson${n > 1 ? 's' : ''}` : 'nothing learned yet'}</small>
          ${a.own ? '<span class="dp-row-m"><span class="dp-badge">this project only</span></span>' : ''}</span></button></li>`;
    };
    const mine = list.filter((a) => a.custom);
    $('#memAgents').innerHTML = '<li class="dp-group">Built-in agents</li>' + list.filter((a) => !a.custom).map(row).join('') +
      '<li class="dp-group">Your agents</li>' + (mine.map(row).join('') || '<li class="muted dp-empty">No agents of your own for this project. Create one on the <a href="#/workflows">Workflows</a> page.</li>');
    for (const b of $$('#memAgents [data-mem-agent]')) b.onclick = () => { agentId = b.dataset.memAgent; editing = null; renderAgents(); renderMain(); };
  }

  function renderMain() {
    const a = agentsFor(projectId).find((x) => x.id === agentId);
    if (!a) return;
    const list = notes();
    const proj = projects().find((p) => p.id === projectId);
    const max = data.limits?.perAgent || 60;
    const meta = (n) => [n.pinned ? '<b>📌 pinned</b>' : '', n.source === 'user' ? 'written by you' : n.source === 'check' ? `<b>⚠ learned from ${esc(n.from || 'a failed check')}</b>` : 'learned by the agent',
      (n.seen || 1) > 1 ? `confirmed ${n.seen}×` : '', n.uses ? `used in ${n.uses} prompt${n.uses > 1 ? 's' : ''}` : 'not used yet',
      n.runId ? `<a href="#/run/${esc(n.runId)}">from a chat</a>` : '', fmtAgo(n.updatedAt)].filter(Boolean).join(' · ');
    $('#memMain').innerHTML = `
      <div class="dp-head"><span class="dp-tile big" aria-hidden="true">${esc(a.icon)}</span>
        <div class="grow"><h2>${esc(a.name)} in ${esc(proj?.name || 'this project')}</h2>
        <p class="muted">${list.length} of ${max} lessons · the top ${data.limits?.inPrompt || 20} go into its prompt</p></div>
        ${list.length ? '<button type="button" class="ghost danger-text small" id="memClear">Forget all</button>' : ''}</div>
      <form class="mem-add" id="memAdd">
        <textarea id="memText" rows="2" maxlength="300" placeholder="Teach ${esc(a.name)} something about this project, e.g. &quot;Run tests with npm run test:unit; the e2e suite needs a database.&quot;"></textarea>
        <button type="submit" class="primary">Add lesson</button>
      </form>
      <p class="hint">Never write passwords, keys or customer data here. Emails, phone numbers and things that look like keys are masked automatically.</p>
      ${list.length ? `<ol class="mem-list">${list.map((n) => `<li class="mem-note${n.pinned ? ' pinned' : ''}" data-note="${esc(n.id)}">
        ${editing === n.id
          ? `<textarea class="mem-edit" rows="2" maxlength="300">${esc(n.text)}</textarea>
             <div class="mem-actions"><button type="button" class="primary small" data-act="save">Save</button><button type="button" class="ghost small" data-act="cancel">Cancel</button></div>`
          : `<div class="mem-text">${esc(n.text)}</div><div class="mem-meta muted">${meta(n)}</div>
             <div class="mem-actions">
               <button type="button" class="ghost small" data-act="pin" aria-pressed="${n.pinned}" title="${n.pinned ? 'Unpin' : 'Pin: always use this lesson first and never drop it'}">${n.pinned ? 'Unpin' : '📌 Pin'}</button>
               <button type="button" class="ghost small" data-act="edit">Edit</button>
               <button type="button" class="ghost small danger-text" data-act="delete">Delete</button></div>`}
        </li>`).join('')}</ol>`
        : `<div class="mem-empty muted"><p><b>${esc(a.name)} has not learned anything in this project yet.</b></p><p>Run a workflow with this agent in ${esc(proj?.name || 'this project')}: after each task it writes down what it learned, and the lessons show up here.</p></div>`}`;

    $('#memAdd').onsubmit = async (e) => {
      e.preventDefault();
      const text = $('#memText').value.trim();
      if (text.length < 8) { toast('Write the lesson (at least a few words)', true); return; }
      await call('POST', `/${enc(agentId)}`, { text }, 'Lesson added');
    };
    if ($('#memClear')) $('#memClear').onclick = () => {
      if (confirm(`Make ${a.name} forget all ${list.length} lessons for ${proj?.name || 'this project'}? This cannot be undone.`)) call('DELETE', `/${enc(agentId)}`, null, 'Memory cleared');
    };
    for (const li of $$('#memMain [data-note]')) {
      const id = li.dataset.note;
      const n = list.find((x) => x.id === id);
      for (const b of $$('[data-act]', li)) b.onclick = () => {
        const act = b.dataset.act;
        if (act === 'edit') { editing = id; renderMain(); $('#memMain .mem-edit')?.focus(); }
        if (act === 'cancel') { editing = null; renderMain(); }
        if (act === 'save') { const t = $('.mem-edit', li).value.trim(); editing = null; call('PUT', `/${enc(agentId)}/${enc(id)}`, { text: t }, 'Lesson saved'); }
        if (act === 'pin') call('PUT', `/${enc(agentId)}/${enc(id)}`, { pinned: !n.pinned });
        if (act === 'delete' && confirm('Delete this lesson?')) call('DELETE', `/${enc(agentId)}/${enc(id)}`, null, 'Lesson deleted');
      };
    }
  }
  const enc = encodeURIComponent;

  async function call(method, suffix, body, done) {
    try {
      data = await api(`/api/memory/${enc(projectId)}${suffix}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
      renderAgents(); renderMain();
      if (done) toast(done);
    } catch (e) { fail(e); }
  }

  window.Memory = { render, refresh };
})();
