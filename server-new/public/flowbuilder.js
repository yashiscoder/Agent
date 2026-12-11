/* Agents as an auto-layout flow builder: a vertical flow from a green Start to a red End,
   elements shown as coloured icon tiles with "type / name" labels, a fork for agents that run in parallel and a
   decision for the fix loop.
   - FlowBuilder.team(fieldset, defaults): the agent-team editor (New story, ticket, batch dialogs, Settings).
     It keeps the same inputs readFlowOpts() reads ([data-agent], [data-flow=parallel|maxLoops|gate]).
   - FlowBuilder.runPath(run): the live path of one chat, used on the Live agents page.
   Uses esc / agentMeta / askSummary / fmtNum / totalTokens from app.js at call time. */
(function () {
  'use strict';

  // element colours by agent type
  const TILE = {
    planner: '#9050e9', developer: '#0176d3', tester: '#2e844a', reviewer: '#dd7a01', security: '#ba0517', integrator: '#06a59a',
    installer: '#706e6b', scout_stack: '#e3066a', scout_data: '#e3066a', scout_build: '#e3066a', scout_arch: '#e3066a', writer: '#3ba755', claude: '#c15f3c', deployer: '#032d60',
  };
  const TYPE = { planner: 'Plan', developer: 'Action', tester: 'Check', reviewer: 'Check', security: 'Check', integrator: 'Merge', installer: 'Setup',
    writer: 'Write', claude: 'Agent', deployer: 'Deploy' };
  const typeOf = (a) => TYPE[a] || (String(a).startsWith('scout') ? 'Scan' : String(a).startsWith('ca_') && agentMeta(a).check ? 'Check' : 'Agent');
  const tile = (a) => TILE[a] || (String(a).startsWith('ca_') ? '#0b827c' : '#5a6872');

  const start = (title, sub) => `<div class="sfb-start"><span class="sfb-pill go" aria-hidden="true">▶</span><div class="sfb-lbl"><small>Start</small><b>${esc(title)}</b>${sub ? `<span>${esc(sub)}</span>` : ''}</div></div>`;
  const end = (done = true, sub = '') => `<div class="sfb-end${done ? '' : ' pending'}"><span class="sfb-pill stop" aria-hidden="true">■</span><div class="sfb-lbl"><small>End</small>${sub ? `<span>${esc(sub)}</span>` : ''}</div></div>`;
  const link = (cls = '', inner = '') => `<div class="sfb-link ${cls}"><span class="sfb-plus" aria-hidden="true">+</span>${inner}</div>`;
  const gatePill = '<div class="sfb-gate" title="The flow pauses here until you click Continue"><span class="sfb-tile sm" aria-hidden="true">⏸</span><small>Screen</small> Your approval</div>';
  const vl = '<div class="sfb-vl" aria-hidden="true"></div>';

  // ---------------- team editor ----------------
  function team(fs, d = {}) {
    const agents = d.agents || [];
    const on = (id) => agents.includes(id) || id === 'developer';
    const info = (id) => (typeof AGENT_INFO !== 'undefined' && AGENT_INFO[id]) || agentMeta(id);
    const sw = (id) => `<label class="sfb-switch" title="${esc(info(id).tip || '')}"><input type="checkbox" data-agent="${id}" ${on(id) ? 'checked' : ''} ${id === 'developer' ? 'disabled' : ''}>
      <span class="sfb-track" aria-hidden="true"></span><span class="sr-only">${esc(info(id).name)}</span></label>`;
    const element = (id, typeLabel, desc, extra = '') => `<div class="sfb-el" data-el="${id}" style="--t:${tile(id)}">
      <span class="sfb-tile" aria-hidden="true">${esc(info(id).icon)}</span>
      <div class="sfb-lbl"><small>${esc(typeLabel)}</small><b>${esc(info(id).name)}</b><span class="sfb-desc">${esc(desc)}</span><span class="sfb-off">Skipped</span>${extra}</div>${sw(id)}</div>`;
    const branch = (id) => `<div class="sfb-branch" data-el="${id}" style="--t:${tile(id)}"><div class="sfb-bline" aria-hidden="true"></div>
      <span class="sfb-tile" aria-hidden="true">${esc(info(id).icon)}</span><b>${esc(info(id).name)}</b><span class="sfb-off">Skipped</span>${sw(id)}</div>`;
    fs.classList.add('sfb-team');
    const wfs = (typeof state !== 'undefined' && state.cfg?.workflows) || [];
    const picked = wfs.some((w) => w.id === d.workflowId) ? d.workflowId : '';
    fs.innerHTML = `<legend>Agent team</legend>
      <div class="sfb-pick">
        <label class="sfb-pick-l">Run with <select data-flow="workflow" aria-label="Which agents run">
          <option value="">Standard team (switch agents on or off below)</option>
          ${wfs.map((w) => `<option value="${esc(w.id)}" ${w.id === picked ? 'selected' : ''}>Workflow: ${esc(w.name)}${wfProj(w)}</option>`).join('')}
        </select></label>
        <label class="sfb-pick-l sfb-shots" title="The Tester takes screenshots of the screens it verified. Auto: only when the project setup found a user interface (web, mobile or desktop app).">📸 Tester screenshots <select data-flow="screenshots" aria-label="Tester screenshots">${[['auto', 'Auto (if the app has a UI)'], ['on', 'On'], ['off', 'Off']].map(([v, t]) => `<option value="${v}" ${(d.screenshots || 'auto') === v ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
        <a href="#/workflows" class="sfb-pick-a">${wfs.length ? 'Edit workflows' : '+ Build your own workflow'} →</a>
      </div>
      <div class="sfb-wf hidden"></div>
      <div class="sfb-std">
      <div class="sfb-bar">
        <span class="sfb-bar-t">Flow builder · <span class="muted">turn agents on or off; the flow runs top to bottom</span></span>
        <label class="sfb-switch inline" title="Pause for my approval between phases"><input type="checkbox" data-flow="gate" ${d.gate ? 'checked' : ''}><span class="sfb-track" aria-hidden="true"></span> Pause for my approval between phases</label>
      </div>
      <div class="sfb-canvas"><div class="sfb">
        ${start('Story or ticket received', 'New story, ticket, batch, schedule or webhook')}
        ${link()}
        ${element('planner', 'Plan', 'Read-only. Writes the plan and splits it into sub-tasks.')}
        ${link('gated', gatePill)}
        ${element('developer', 'Action', 'Implements the story, each in its own git worktree.',
          `<label class="sfb-num" title="The Planner splits the story into up to this many independent sub-tasks that run at the same time">Parallel developers <input type="number" data-flow="parallel" min="1" max="4" value="${Number(d.parallel) || 1}"></label>`)}
        ${link('gated', gatePill)}
        <div class="sfb-fork"><div class="sfb-el sfb-dec" style="--t:#ff538a"><span class="sfb-tile diamond" aria-hidden="true"><i>⑂</i></span>
          <div class="sfb-lbl"><small>Parallel paths</small><b>Verify the change</b><span class="sfb-desc">Checks that are on run at the same time</span><span class="sfb-none">No checks: the flow ends after the developers</span></div></div>
          ${vl}<div class="sfb-branches">${['tester', 'reviewer', 'security'].map(branch).join('')}</div>
          ${vl}
        </div>
        ${link('verify-only')}
        <div class="sfb-loop verify-only"><div class="sfb-el sfb-dec" style="--t:#ff9a3c"><span class="sfb-back" title="After a FAIL or a change request the work goes back to the Developer">↺ No → Developer</span><span class="sfb-tile diamond" aria-hidden="true"><i>?</i></span>
          <div class="sfb-lbl"><small>Decision</small><b>All checks passed?</b>
            <span class="sfb-desc"><span class="sfb-out yes">Yes</span> go to End · <span class="sfb-out no">No</span> back to Developer</span>
            <label class="sfb-num" title="How many times work may go back to the Developer after a Tester FAIL or a reviewer change request">Max fix loops <input type="number" data-flow="maxLoops" min="0" max="5" value="${Number(d.maxLoops) || 0}"></label></div></div>
        </div>
        ${link()}
        ${end()}
      </div></div>
      <span class="hint sfb-hint">Parallel developers need a git repo with at least one commit.</span>
      </div>`;
    const sel = fs.querySelector('[data-flow=workflow]');
    const sync = () => {
      const w = ((typeof state !== 'undefined' && state.cfg?.workflows) || []).find((x) => x.id === sel.value);
      fs.querySelector('.sfb-std').classList.toggle('hidden', Boolean(w));
      const box = fs.querySelector('.sfb-wf');
      box.classList.toggle('hidden', !w);
      box.innerHTML = w ? workflowPreview(w) : '';
    };
    sel.addEventListener('change', sync);
    sel.addEventListener('focus', () => syncWorkflows()); // workflows may have been added on the Workflows page meanwhile
    sel.syncPreview = sync;
    sync();
  }

  /** Refresh every workflow picker after workflows changed (keeps the choice; falls back to the standard team). */
  /** " · Project" after a workflow name when there are several projects (a workflow runs only in its own project). */
  function wfProj(w) {
    const ps = (typeof state !== 'undefined' && state.cfg?.projects) || [];
    return ps.length > 1 && w.projectId ? ` · ${esc(ps.find((p) => p.id === w.projectId)?.name || '')}` : '';
  }
  function syncWorkflows() {
    const wfs = (typeof state !== 'undefined' && state.cfg?.workflows) || [];
    for (const sel of document.querySelectorAll('select[data-flow=workflow]')) {
      const keep = sel.value;
      const html = '<option value="">Standard team (switch agents on or off below)</option>' + wfs.map((w) => `<option value="${esc(w.id)}">Workflow: ${esc(w.name)}${wfProj(w)}</option>`).join('');
      if (sel.dataset.opts !== html) { sel.dataset.opts = html; sel.innerHTML = html; sel.value = wfs.some((w) => w.id === keep) ? keep : ''; }
      sel.syncPreview?.();
    }
  }

  /** Steps of a saved workflow, like lib/workflows.js compile(): levels = longest path from the trigger. */
  function wfSteps(w) {
    const level = new Map(), indeg = new Map(w.nodes.map((n) => [n.id, 0]));
    for (const e of w.edges) indeg.set(e.to, (indeg.get(e.to) || 0) + 1);
    const q = w.nodes.filter((n) => !indeg.get(n.id)).map((n) => n.id);
    for (const id of q) level.set(id, 0);
    while (q.length) {
      const id = q.shift();
      for (const e of w.edges.filter((x) => x.from === id)) {
        level.set(e.to, Math.max(level.get(e.to) ?? 0, level.get(id) + 1));
        indeg.set(e.to, indeg.get(e.to) - 1);
        if (!indeg.get(e.to)) q.push(e.to);
      }
    }
    const steps = [];
    const max = Math.max(0, ...level.values());
    for (let l = 1; l <= max; l++) {
      const at = w.nodes.filter((n) => level.get(n.id) === l).sort((a, b) => a.y - b.y);
      const ag = at.filter((n) => n.type === 'agent');
      if (ag.length) steps.push({ label: ag.map((n) => agentMeta(n.agent).name).join(' + '), agents: ag.map((n) => n.agent) });
      const dep = at.filter((n) => n.type === 'deploy');
      const tname = (id) => ((typeof state !== 'undefined' && state.cfg?.deployTargets) || []).find((t) => t.id === id)?.name || 'deployment';
      if (dep.length) steps.push({ label: dep.map((n) => `Deploy: ${tname(n.target)}`).join(' + '), agents: dep.map(() => 'deployer'), deploy: true });
      const dec = at.filter((n) => n.type === 'decision');
      if (dec.length) steps.push({ label: dec.map((n) => `🔀 ${n.label || 'Decision'}`).join(' + '), agents: dec.map((n) => `dec_${n.id}`), decision: true });
      if (at.some((n) => n.type === 'approval')) steps.push({ gate: true, label: 'Your approval' });
    }
    while (steps.length && steps.at(-1).gate) steps.pop();
    return steps;
  }

  /** Read-only flow preview of a saved workflow (shown when it is picked for a new chat). */
  function workflowPreview(w) {
    const cfgNow = typeof state !== 'undefined' ? state.cfg : null;
    const custom = Object.fromEntries([...(cfgNow?.customAgents || []), ...(cfgNow?.frameworkAgents || [])].map((a) => [a.id, a]));
    const fake = { id: '', mode: 'flow', status: 'pending', source: { type: 'ui' },
      flow: { phases: [], stages: [], agents: [], done: false, awaiting: null, workflow: { name: w.name, steps: wfSteps(w) }, custom } };
    return `<div class="sfb-wf-head"><b>${esc(w.name)}</b>${w.description ? ` <span class="muted">· ${esc(w.description)}</span>` : ''}
      <span class="muted">· max fix loops ${w.maxLoops} · up to ${w.parallel} parallel developer(s)</span></div>${runPath(fake, { preview: true })}`;
  }

  // ---------------- live path of one chat (Live agents page) ----------------
  const BADGE = { running: ['run', 'Running'], input: ['need', 'Needs you'], done: ['ok', 'Done'], failed: ['bad', 'Failed'], interrupted: ['bad', 'Interrupted'], stopped: ['warn', 'Stopped'], queued: ['idle', 'Queued'], next: ['next', 'Waits for Continue'] };
  const badge = (st) => { const [c, t] = BADGE[st] || BADGE.queued; return `<span class="sfb-st ${c}">${st === 'running' ? '<span class="mini-spin"></span>' : ''}${t}</span>`; };

  function runEl(runId, n, typeLabel, compact = false, preview = false) {
    const agent = n.agent || 'claude';
    const href = n.stageId ? ` data-run="${esc(runId)}" data-stage="${esc(n.stageId)}" role="link" tabindex="0" title="Open this agent's log"` : '';
    return `<div class="sfb-el run st-${esc(n.status)}${compact ? ' compact' : ''}${n.stageId ? ' clickable' : ''}" style="--t:${tile(agent)}"${href}>
      <span class="sfb-tile" aria-hidden="true">${esc(n.icon)}</span>
      <div class="sfb-lbl"><small>${esc(typeLabel)}</small><b>${esc(n.name)}</b>${n.sub ? `<span class="sfb-desc${n.status === 'input' ? ' ask' : ''}">${esc(n.sub)}</span>` : ''}
        ${n.activity ? `<span class="sfb-act">${esc(n.activity)}</span>` : ''}<span class="sfb-row"${preview ? ' hidden' : ''}>${badge(n.status)}${n.verdict ? `<span class="sfb-st ${n.good ? 'ok' : 'bad'}">${esc(String(n.verdict).replace('_', ' '))}</span>` : ''}${n.meta ? `<span class="muted">${esc(n.meta)}</span>` : ''}</span></div></div>`;
  }

  function runPath(run, { preview = false } = {}) {
    const cols = FlowModel.columns(run);
    const out = [];
    const trig = cols[0].nodes[0];
    out.push(start(trig.name, trig.sub));
    for (const c of cols.slice(1, -1)) {
      out.push(c.gate ? link('gated on', gatePill) : link());
      if (c.gate && c.nodes.every((n) => !n.agent)) continue; // an Approval step is just the pause on the connector
      if (c.nodes.length === 1) out.push(runEl(run.id, c.nodes[0], c.label === c.nodes[0].name ? typeOf(c.nodes[0].agent) : c.label, false, preview));
      else {
        out.push(`<div class="sfb-fork run"><div class="sfb-el sfb-dec compact" style="--t:#ff538a"><span class="sfb-tile diamond" aria-hidden="true"><i>⑂</i></span>
          <div class="sfb-lbl"><small>Parallel paths</small><b>${esc(c.label)}</b><span class="sfb-desc">${c.nodes.length} agents at the same time</span></div></div>
          ${vl}<div class="sfb-branches">${c.nodes.map((n) => `<div class="sfb-branch run"><div class="sfb-bline" aria-hidden="true"></div>${runEl(run.id, n, typeOf(n.agent), true, preview)}</div>`).join('')}</div>
          ${vl}</div>`);
      }
    }
    const last = cols.at(-1).nodes[0];
    out.push(link());
    out.push(preview ? end(true) : end(last.status === 'done' || last.status === 'failed', last.status === 'queued' ? 'not reached yet' : `${last.name}${last.sub && last.sub !== 'finished' ? ` · ${last.sub}` : ''}`));
    return `<div class="sfb-canvas live${preview ? ' preview' : ''}"><div class="sfb">${out.join('')}</div></div>`;
  }

  /** Clicking an element on the Live agents page opens that chat with only this agent's log. */
  function bindRunPaths(root, openStage) {
    root.addEventListener('click', (e) => { const el = e.target.closest('.sfb-el.clickable[data-stage]'); if (el) openStage(el.dataset.run, el.dataset.stage); });
    root.addEventListener('keydown', (e) => {
      const el = e.target.closest?.('.sfb-el.clickable[data-stage]');
      if (el && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openStage(el.dataset.run, el.dataset.stage); }
    });
  }

  window.FlowBuilder = { team, runPath, bindRunPaths, syncWorkflows, wfSteps };
})();
