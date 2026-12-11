/* Project Overview (#/overview, project level): the selected project at a glance.
   - Numbers: chats, working now, waiting for you, tokens.
   - Workflows: editable. "Edit" opens the workflow in the editor; saving stores it in the project with the project
     name and the time (shown here as "Saved in <project> · <time>").
   - Agents and skills: view only (they are changed on the application-level Agents and Skills pages).
   - Recent chats.
   Uses app.js globals at call time: $, $$, esc, api, state, projects, currentProject, fmtNum, fmtAgo, totalTokens,
   statusBadge, needsOf, MODE_LABEL, LS. */
(function () {
  'use strict';
  const skills = new Map(); // pid -> [{ ref, name, description, source }] | 'loading' | 'error'
  let liveTimer = null;

  const cfg = () => state.cfg || {};
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const when = (t) => (t ? new Date(t).toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
  const box = () => $('#view-overview');

  function loadSkills(pid) {
    if (!pid || skills.has(pid)) return;
    skills.set(pid, 'loading');
    api(`/api/agent-skills?project=${encodeURIComponent(pid)}`)
      .then((r) => skills.set(pid, Array.isArray(r.skills) ? r.skills : []))
      .catch(() => skills.set(pid, 'error'))
      .finally(() => { if (currentProject()?.id === pid) drawSkills(); });
  }

  function render() {
    const p = currentProject();
    if (!p || !state.cfg) { box().innerHTML = '<div class="empty">Pick a project at the top left.</div>'; return; }
    loadSkills(p.id);
    box().innerHTML = `
      <div class="page-head po-head" style="--pc:${esc(p.color)}">
        <div><div class="po-kicker"><span class="dot" style="background:${esc(p.color)}"></span>Project overview</div><h1>${esc(p.name)}</h1>
          <p class="po-path" title="Repository">${esc(p.repoPath)}</p></div>
        <div class="page-actions">
          <a class="btn-like secondary" href="#/project/${encodeURIComponent(p.id)}">Project settings</a>
          <a class="btn-like primary" href="#/new"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg> New story</a>
        </div>
      </div>
      <div class="tiles po-tiles" id="poTiles"></div>
      <div class="po-grid">
        <section class="card po-sec po-wide" aria-labelledby="poWfH">
          <div class="card-head"><h2 id="poWfH">Workflows</h2><span class="muted" id="poWfN"></span><span class="spacer"></span>
            <button type="button" class="secondary small" data-wf-new>+ New workflow</button></div>
          <div id="poWf"></div>
        </section>
        <section class="card po-sec" aria-labelledby="poAgH">
          <div class="card-head"><h2 id="poAgH">Agents</h2><span class="po-ro">view only</span></div>
          <div id="poAgents"></div>
        </section>
        <section class="card po-sec" aria-labelledby="poSkH">
          <div class="card-head"><h2 id="poSkH">Skills</h2><span class="po-ro">view only</span></div>
          <div id="poSkills"></div>
        </section>
        <section class="card po-sec po-wide" aria-labelledby="poChH">
          <div class="card-head"><h2 id="poChH">Recent chats</h2><span class="spacer"></span><a href="#/chats" class="small">All chats →</a></div>
          <ul class="live-list" id="poChats"></ul>
        </section>
      </div>`;
    box().onclick = onClick;
    drawLive(); drawWorkflows(); drawAgents(); drawSkills();
  }

  function onClick(e) {
    const p = currentProject();
    const ed = e.target.closest('[data-wf-edit]');
    if (ed && p) { if (window.Workflows?.openWorkflow?.(p.id, ed.dataset.wfEdit) !== false) location.hash = '#/workflows'; return; }
    if (e.target.closest('[data-wf-new]') && p) { if (window.Workflows?.openWorkflow?.(p.id, '') !== false) location.hash = '#/workflows'; return; }
    const ch = e.target.closest('[data-open]');
    if (ch) location.hash = `#/run/${ch.dataset.open}`;
  }

  /** Numbers and recent chats: redrawn on chat updates (live), at most every 500 ms. */
  function live() { clearTimeout(liveTimer); liveTimer = setTimeout(drawLive, 500); }
  function drawLive() {
    const p = currentProject();
    if (!p || !$('#poTiles')) return;
    const rs = state.runs.filter((r) => r.projectId === p.id);
    const tok = rs.reduce((n, r) => n + totalTokens(r.usage), 0);
    const working = rs.reduce((n, r) => n + (r.runningAgents || (r.status === 'running' ? 1 : 0)), 0);
    const need = rs.filter((r) => needsOf(r)).length;
    const tile = (k, v, cls = '', href = '') => `<${href ? `a href="${href}"` : 'div'} class="tile ${cls}"><div class="k">${k}</div><div class="v">${v}</div></${href ? 'a' : 'div'}>`;
    $('#poTiles').innerHTML = tile('Chats', rs.length, '', '#/chats') + tile('Agents working now', working, working ? 'live' : '', '#/agents')
      + tile('Waiting for you', need, need ? 'need' : '', '#/chats') + tile('Tokens used', fmtNum(tok), '', '#/usage');
    const recent = rs.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 6);
    $('#poChats').innerHTML = recent.length ? recent.map((r) => `<li class="live-row${needsOf(r) ? ' needs-input' : ''}" data-open="${esc(r.id)}" tabindex="0" role="link">
        <span class="lr-main"><b class="lr-title">${esc(r.title)}</b><span class="lr-sub muted">${esc(MODE_LABEL[r.mode] || r.mode)} · ${fmtNum(totalTokens(r.usage))} tok · ${esc(fmtAgo(r.updatedAt))}</span></span>
        ${statusBadge(r)}<span class="lr-go" aria-hidden="true">›</span></li>`).join('')
      : '<li class="empty">No chats yet. Start one with <b>New story</b> or from a ticket.</li>';
  }

  function drawWorkflows() {
    const p = currentProject();
    const list = (cfg().workflows || []).filter((w) => w.projectId === p.id).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    $('#poWfN').textContent = list.length ? plural(list.length, 'workflow') : '';
    const agentName = (id) => ((cfg().projectAgents || {})[p.id] || []).find((a) => a.id === id)?.name || (cfg().customAgents || []).find((a) => a.id === id)?.name || id;
    $('#poWf').innerHTML = list.length ? `<div class="po-wf-list">${list.map((w) => {
      const steps = (w.nodes || []).filter((n) => n.type !== 'trigger');
      const agents = [...new Set(steps.filter((n) => n.type === 'agent').map((n) => agentName(n.agent)))];
      return `<article class="po-wf">
        <div class="po-wf-main"><b>${esc(w.name)}</b>${w.description ? `<small>${esc(w.description)}</small>` : ''}
          <div class="po-wf-path">${agents.slice(0, 6).map((a) => `<span class="ap-tag">${esc(a)}</span>`).join('<span class="po-arrow" aria-hidden="true">→</span>')}${agents.length > 6 ? `<span class="muted">+${agents.length - 6}</span>` : ''}</div>
          <div class="po-saved muted">💾 Saved in <b>${esc(w.projectName || p.name)}</b>${w.updatedAt ? ` · ${esc(when(w.updatedAt))}` : ''}${w.file ? ` · <code>${esc(w.file)}</code>` : ''}</div></div>
        <button type="button" class="secondary small" data-wf-edit="${esc(w.id)}" title="Open ${esc(w.name)} in the workflow editor">✎ Edit</button>
      </article>`;
    }).join('')}</div>` : '<p class="muted">No workflows in this project yet. Click <b>+ New workflow</b> to build one.</p>';
  }

  function drawAgents() {
    const p = currentProject();
    const list = ((cfg().projectAgents || {})[p.id] || []).filter((a) => a.team);
    const model = (id) => ((cfg().models || []).find((m) => m.id === id) || {}).label || id || 'project default';
    $('#poAgents').innerHTML = list.length ? `<ul class="po-items">${list.map((a) => {
      const subs = a.run?.subagents || [];
      return `<li><span class="ap-ico" aria-hidden="true">${esc(a.icon || '🤖')}</span><span class="po-item-main"><b>${esc(a.name)}</b>
        <small class="muted">◆ ${esc(model(a.model))} · ${a.canEdit ? 'changes code' : 'read-only'}${subs.length ? ` · ${plural(subs.length, 'sub-agent')}` : ''}</small></span></li>`;
    }).join('')}</ul>` : '<p class="muted">No agents in this project yet. Run project setup from the project settings.</p>';
  }

  function drawSkills() {
    const p = currentProject();
    const el = $('#poSkills');
    if (!p || !el) return;
    const s = skills.get(p.id);
    if (s === 'loading' || s === undefined) { el.innerHTML = '<p class="muted"><span class="mini-spin"></span> Loading…</p>'; return; }
    if (s === 'error') { el.innerHTML = '<p class="muted">Skills could not be loaded.</p>'; return; }
    el.innerHTML = s.length ? `<ul class="po-items">${s.map((x) => `<li><span class="ap-ico" aria-hidden="true">🧠</span><span class="po-item-main"><b>${esc(x.name)}</b>
        <small class="muted" title="${esc(x.description || '')}">${esc(x.source || '')}${x.description ? `${x.source ? ' · ' : ''}${esc(String(x.description).slice(0, 90))}${String(x.description).length > 90 ? '…' : ''}` : ''}</small></span></li>`).join('')}</ul>`
      : '<p class="muted">No skills for this project yet.</p>';
  }

  /** Config changed (workflow saved, agents edited): skills may have changed too. */
  function refresh() { const p = currentProject(); if (p) skills.delete(p.id); render(); }

  window.ProjectOverview = { render: () => { if (!box().classList.contains('hidden')) render(); }, live, refresh };
})();
