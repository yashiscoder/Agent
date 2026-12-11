/* Workflows page: a visual editor for saved agent workflows, plus "My agents"
   (custom agents written as plain instructions). Nodes: one trigger, agents (built-in or custom), approvals and 🚀 deploys,
   joined by connectors. The server runs a workflow level by level (longest path from the trigger).
   Uses app.js globals at call time: $, $$, esc, api, post, toast, fail, state, agentMeta, LS, fmtAgo. */
(function () {
  'use strict';

  const BUILTIN = ['planner', 'developer', 'tester', 'reviewer', 'security'];
  const TILE = { planner: '#9050e9', developer: '#0176d3', tester: '#2e844a', reviewer: '#dd7a01', security: '#ba0517' };
  const CUSTOM_TILES = ['#0891b2', '#db2777', '#4f46e5', '#ca8a04', '#16a34a', '#c2410c', '#7c3aed', '#0d9488'];
  const NODE = 64, GRID = 20, COLW = 200, ROWH = 150;
  const EMOJIS = ['🤖', '📝', '🧭', '🛠', '🧪', '🔍', '🛡', '♿', '⚡', '📦', '🗄', '🌐', '📊', '🧹', '🚀', '📣'];
  // Starting points for a new agent: pick one and everything (instructions, switches, what it passes on) is filled in.
  const F = (name, type = 'text') => ({ name, type, required: false, description: '' });
  const AGENT_TEMPLATES = [
    { name: 'Documentation writer', icon: '📝', canEdit: true, check: false, description: 'Updates the README and docs to match the change.', fields: [F('summary'), F('files_updated', 'list')],
      instructions: 'Update the README and the docs so they describe what changed in this story. Keep the existing style and structure. Do not change application code.' },
    { name: 'Accessibility checker', icon: '♿', canEdit: false, check: true, description: 'Checks the changed screens for accessibility problems and sends them back.', fields: [F('summary'), F('findings', 'list')],
      instructions: 'Check the changed UI for accessibility problems: labels for inputs, keyboard access, focus order, colour contrast, alt text and ARIA use. List each problem with the file and the fix. Report FAIL if any real problem is found.' },
    { name: 'Performance reviewer', icon: '⚡', canEdit: false, check: true, description: 'Looks for slow code in the change and sends real problems back.', fields: [F('summary'), F('findings', 'list')],
      instructions: 'Review the changed code for performance problems: needless loops or queries, N+1 database access, large payloads, missing pagination, blocking calls. List concrete issues with the fix. Report FAIL only for real problems.' },
    { name: 'Release notes writer', icon: '📣', canEdit: true, check: false, description: 'Writes a short release note for users in CHANGELOG.md.', fields: [F('release_note')],
      instructions: 'Write a short user-facing release note for this story in CHANGELOG.md (create it if missing): what changed and why it matters, in plain language. No internal details.' },
    { name: 'Database migration reviewer', icon: '🗄', canEdit: false, check: true, description: 'Checks database changes are safe and sends unsafe ones back.', fields: [F('summary'), F('findings', 'list')],
      instructions: 'Review database migrations and schema changes in this story: reversible, safe on large tables, no data loss, indexes for new queries, matching model changes. Report FAIL for anything unsafe.' },
  ];
  /** Model names people understand. */
  const MODEL_FRIENDLY = (m) => (/haiku/i.test(m.id + m.label) ? `${m.label} · fast and cheap` : /sonnet/i.test(m.id + m.label) ? `${m.label} · balanced` : /opus/i.test(m.id + m.label) ? `${m.label} · most capable` : m.label);
  const WF_TEMPLATES = [
    { name: 'Plan → Build → Test', description: 'Planner writes the plan, the developer builds it, the tester checks it.', levels: [['planner'], ['developer'], ['tester']] },
    { name: 'Build with parallel reviews', description: 'The developer builds, then the reviewer and the security reviewer check it at the same time.', levels: [['developer'], ['reviewer', 'security']] },
    { name: 'Plan, approve, build, check', description: 'You approve the plan before anything is built.', levels: [['planner'], ['approval'], ['developer'], ['tester']] },
    { name: 'Build, review & deploy', description: 'Plan, build, test and review, then deploy after your OK.', levels: [['planner'], ['developer'], ['tester', 'reviewer'], ['approval'], ['deploy']] },
  ];

  let built = false, draft = null, savedJson = '', onPage = false;
  let sel = null;                 // { kind: 'node'|'edge', id }
  let panel = null;               // { mode: 'add', from } | { mode: 'node', id }
  let view = { x: 40, y: 40, k: 1 };
  let drag = null, lastDown = { id: null, t: 0 }, hoverEdge = -1, addAfterAgentSave = null, editingAgent = null;

  // ---------- data helpers ----------
  const cfg = () => state.cfg || {};
  // Everything on this page belongs to ONE project (picked at the top of the sidebar): its workflows are files in
  // <repo>/.claude/workflows and its agents are <repo>/.claude/agents/*.md. Nothing is shared between projects.
  let pickedProject = null;
  const projects = () => cfg().projects || [];
  function projectId() {
    if (pickedProject && projects().some((p) => p.id === pickedProject)) return pickedProject;
    let want = null;
    try { want = LS.get('cc.wfProject'); } catch { /* storage off */ }
    pickedProject = (projects().find((p) => p.id === want) || projects()[0])?.id || null;
    return pickedProject;
  }
  const project = () => projects().find((p) => p.id === projectId()) || null;
  const workflows = () => (cfg().workflows || []).filter((w) => !w.projectId || w.projectId === projectId());
  const customAgents = () => (cfg().customAgents || []).filter((a) => !a.projectId || a.projectId === projectId());
  /** The project's agents (<repo>/.claude/agents) plus the framework skill agents; the framework template without a project. */
  const fwAgents = () => (projectId() && cfg().projectAgents?.[projectId()]) || cfg().frameworkAgents || [];
  const teamAgents = () => fwAgents().filter((a) => a.team);
  const DECISION_COLOR = '#d97706';
  const RUN_DEFAULTS = () => ({ inputs: { story: true, discussion: true, handoffs: 'all', from: [], projectContext: true, changedFiles: true }, handoff: { fields: [], ticketSummary: true },
    ticket: { comment: true, clarify: false, statusOnStart: '', statusOnDone: '' }, check: { fixAgent: '' }, tools: { allow: [], deny: [] }, limits: { effort: '', maxTurns: 0 }, screenshots: 'auto', memory: true });
  const AD_LIMIT = { custom: 20000, team: 100000 };
  const FW_COLOR = '#0f766e';
  const DRAG_TYPE = 'application/x-wf-step';
  const targets = () => cfg().deployTargets || [];
  const target = (id) => targets().find((t) => t.id === id) || null;
  const DEPLOY_COLOR = '#7c3aed';
  const catalog = () => cfg().agentCatalog || BUILTIN.map((id) => ({ id, ...agentMeta(id), readOnly: ['planner', 'reviewer', 'security'].includes(id), check: ['tester', 'reviewer', 'security'].includes(id), builtin: true }));
  const firstLine = (t) => String(t || '').split('\n')[0].slice(0, 120);
  const hashColor = (s) => CUSTOM_TILES[[...String(s)].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % CUSTOM_TILES.length];
  function agentInfo(id) {
    const b = catalog().find((a) => a.id === id);
    if (b) return { id, name: b.name, icon: b.icon || agentMeta(id)?.icon || '🤖', tip: b.tip || '', check: Boolean(b.check), canEdit: !b.readOnly, custom: false, color: TILE[id] || '#5a6872' };
    const fw = fwAgents().find((a) => a.id === id);
    if (fw) return { id, name: fw.name, icon: fw.icon || '🧩', tip: fw.description || firstLine(fw.instructions), check: Boolean(fw.check), canEdit: Boolean(fw.canEdit), custom: false, framework: true, color: FW_COLOR };
    const c = customAgents().find((a) => a.id === id);
    if (c) return { id, name: c.name, icon: c.icon || '🤖', tip: firstLine(c.instructions), check: Boolean(c.check), canEdit: Boolean(c.canEdit), custom: true, color: hashColor(id) };
    return { id, name: 'Missing agent', icon: '⚠️', tip: 'This agent was deleted: remove the step or pick another agent.', check: false, canEdit: false, custom: true, missing: true, color: '#dc2626' };
  }
  function nodeInfo(n) {
    if (n.type === 'trigger') return { name: 'When a story or ticket arrives', icon: '⚡', sub: 'story, ticket, schedule or webhook', color: '#ff6d5a' };
    if (n.type === 'approval') return { name: 'Approval', icon: '⏸', sub: 'pauses for your OK', color: '#1b96ff' };
    if (n.type === 'decision') {
      const outs = draft ? draft.edges.filter((e) => e.from === n.id) : [];
      const open = outs.filter((e) => !String(e.condition || '').trim()).length;
      return { name: n.label || 'Decision', icon: '🔀', sub: `${modelLabel(n.model || 'haiku')} · ${n.mode === 'first' ? 'first match' : 'all matches'}`, color: DECISION_COLOR,
        missing: open > 1, tip: open > 1 ? 'Write a condition on each output (at most one may stay empty: "otherwise")' : '' };
    }
    if (n.type === 'deploy') {
      const t = target(n.target);
      if (!t) return { name: 'Deploy', icon: '🚀', sub: n.target ? 'deployment deleted' : 'pick a deployment', color: '#dc2626', missing: true, tip: n.target ? 'This deployment was deleted: pick another one.' : 'Pick where to deploy.' };
      return { name: 'Deploy', icon: t.icon || '🚀', sub: t.name, color: DEPLOY_COLOR, notReady: !t.ready, tip: `${t.typeLabel}${t.ready ? '' : ' · a secret is missing'}` };
    }
    const a = agentInfo(n.agent);
    return { ...a, sub: a.missing ? 'deleted agent' : `${a.canEdit ? 'edits files' : 'read-only'}${a.check ? ' · PASS/FAIL' : ''}` };
  }
  const syncPickers = () => { try { window.FlowBuilder?.syncWorkflows?.(); } catch { /* the pickers refresh on focus too */ } };
  const uid = (p) => `${p}${Math.random().toString(36).slice(2, 8)}`;
  const snap = (v) => Math.round(v / GRID) * GRID;
  const byId = (id) => draft.nodes.find((n) => n.id === id);
  const modelLabel = (id) => ((cfg().models || []).find((m) => m.id === id) || {}).label || id;
  const isDecision = (id) => byId(id)?.type === 'decision';
  const toJson = (d) => JSON.stringify({ name: d.name, description: d.description || '',
    nodes: d.nodes.map(({ id, type, agent, target: tg, note, x, y, label, prompt, model, mode }) => ({ id, type, ...(agent ? { agent } : {}), ...(type === 'deploy' ? { target: tg || '' } : {}), ...(note ? { note } : {}),
      ...(type === 'decision' ? { label: label || 'Decision', prompt: prompt || '', model: model || 'haiku', mode: mode === 'first' ? 'first' : 'all' } : {}), x, y })),
    edges: d.edges.map((e) => (d.nodes.find((n) => n.id === e.from)?.type === 'decision' ? { from: e.from, to: e.to, condition: e.condition || '' } : { from: e.from, to: e.to })),
    maxLoops: d.maxLoops, parallel: d.parallel, turbo: d.turbo === true });
  const dirty = () => Boolean(draft) && toJson(draft) !== savedJson;

  function newDraft(tpl) {
    const trigger = { id: 'trigger', type: 'trigger', x: 80, y: 200 };
    const d = { id: null, name: tpl?.name || 'Untitled workflow', description: tpl?.description || '', nodes: [trigger], edges: [], maxLoops: 2, parallel: 1 };
    if (tpl) {
      let prev = [trigger];
      tpl.levels.forEach((lvl) => {
        const cur = lvl.map((a) => (a === 'approval' ? { id: uid('n'), type: 'approval', x: 0, y: 0 } : a === 'deploy' ? { id: uid('n'), type: 'deploy', target: targets()[0]?.id || '', x: 0, y: 0 } : { id: uid('n'), type: 'agent', agent: a, x: 0, y: 0 }));
        d.nodes.push(...cur);
        for (const p of prev) for (const c of cur) d.edges.push({ from: p.id, to: c.id });
        prev = cur;
      });
      tidy(d);
    }
    return d;
  }
  function loadDraft(w) {
    draft = w ? JSON.parse(JSON.stringify({ id: w.id, name: w.name, description: w.description || '', nodes: w.nodes, edges: w.edges, maxLoops: w.maxLoops ?? 2, parallel: w.parallel ?? 1, turbo: w.turbo === true })) : newDraft();
    savedJson = toJson(draft); // a blank new workflow has nothing to lose yet
    sel = null; panel = null;
    try { if (w) LS.set('cc.workflow', w.id); } catch { /* storage off */ }
  }

  // ---------- graph ----------
  /** Level of each node = longest path from the trigger (unreachable nodes: no level). */
  function levels(d = draft) {
    const lv = new Map();
    const trig = d.nodes.find((n) => n.type === 'trigger');
    if (!trig) return lv;
    const indeg = new Map(d.nodes.map((n) => [n.id, 0]));
    for (const e of d.edges) indeg.set(e.to, (indeg.get(e.to) || 0) + 1);
    const reach = new Set([trig.id]);
    const stack = [trig.id];
    while (stack.length) { const id = stack.pop(); for (const e of d.edges) if (e.from === id && !reach.has(e.to)) { reach.add(e.to); stack.push(e.to); } }
    // Kahn's order over reachable nodes, longest path
    const inR = new Map([...reach].map((id) => [id, d.edges.filter((e) => e.to === id && reach.has(e.from)).length]));
    const queue = [trig.id];
    lv.set(trig.id, 0);
    while (queue.length) {
      const id = queue.shift();
      for (const e of d.edges.filter((x) => x.from === id && reach.has(x.to))) {
        lv.set(e.to, Math.max(lv.get(e.to) || 0, lv.get(id) + 1));
        inR.set(e.to, inR.get(e.to) - 1);
        if (!inR.get(e.to)) queue.push(e.to);
      }
    }
    return lv;
  }
  const reaches = (from, to) => { const seen = new Set(); const st = [from]; while (st.length) { const id = st.pop(); if (id === to) return true; if (seen.has(id)) continue; seen.add(id); for (const e of draft.edges) if (e.from === id) st.push(e.to); } return false; };
  function connectError(from, to) {
    const a = byId(from), b = byId(to);
    if (!a || !b) return 'Unknown step';
    if (from === to) return 'A step cannot connect to itself';
    if (b.type === 'trigger') return 'Nothing can run before the trigger';
    if (draft.edges.some((e) => e.from === from && e.to === to)) return 'These steps are already connected';
    if (reaches(to, from)) return 'That connection would make a loop. Fix loops happen automatically after a PASS/FAIL agent.';
    if (draft.edges.length >= 100) return 'A workflow can have at most 100 connections';
    return '';
  }
  function validate(d = draft) {
    const name = String(d.name || '').trim();
    if (!name) return 'Give the workflow a name';
    if (name.length > 60) return 'The name can be at most 60 characters';
    if (d.nodes.filter((n) => n.type === 'trigger').length !== 1) return 'A workflow needs exactly one trigger';
    if (!d.nodes.some((n) => n.type === 'agent' || n.type === 'deploy')) return 'Add at least one agent step';
    if (d.nodes.length > 40) return 'A workflow can have at most 40 steps';
    const lv = levels(d);
    const loose = d.nodes.filter((n) => !lv.has(n.id));
    if (loose.length) return `Connect every step to the flow: ${loose.map((n) => nodeInfo(n).name).join(', ')} ${loose.length > 1 ? 'are' : 'is'} not connected`;
    const missing = d.nodes.filter((n) => n.type === 'agent' && agentInfo(n.agent).missing);
    if (missing.length) return 'Some steps use an agent that was deleted: remove them first';
    if (d.nodes.some((n) => n.type === 'deploy' && !target(n.target))) return 'Pick a deployment for every 🚀 Deploy step (double-click it)';
    for (const n of d.nodes.filter((x) => x.type === 'decision')) {
      const outs = d.edges.filter((e) => e.from === n.id);
      if (!d.edges.some((e) => e.to === n.id)) return `The decision "${n.label || 'Decision'}" needs at least one input`;
      if (!outs.length) return `The decision "${n.label || 'Decision'}" needs at least one output`;
      if (outs.filter((e) => !String(e.condition || '').trim()).length > 1) return `The decision "${n.label || 'Decision'}": write a condition on each output (at most one may stay empty: "otherwise")`;
    }
    if (!projectId()) return 'Add a project first: workflows are saved in the project (.claude/workflows)';
    if (workflows().some((w) => w.id !== d.id && w.name.toLowerCase() === name.toLowerCase())) return `A workflow named "${name}" already exists`;
    return '';
  }
  function tidy(d = draft) {
    const lv = levels(d);
    const groups = new Map();
    for (const n of d.nodes) { const l = lv.has(n.id) ? lv.get(n.id) : -1; if (!groups.has(l)) groups.set(l, []); groups.get(l).push(n); }
    for (const [l, list] of groups) {
      list.forEach((n, i) => {
        if (l < 0) { n.x = 80 + i * COLW; n.y = 200 + 2 * ROWH; return; }
        n.x = 80 + l * COLW; n.y = snap(200 + (i - (list.length - 1) / 2) * ROWH);
      });
    }
  }

  // ---------- page ----------
  function build() {
    const root = $('#view-workflows');
    root.innerHTML = `
      <div class="page-head"><div><h1>Workflows</h1></div></div>
      <div class="wf-page">
        <aside class="wf-side">
          <label class="wf-proj">Project <select id="wfProject" aria-label="Project"></select></label>
          <p class="hint wf-proj-hint" id="wfProjHint"></p>
          <div class="wf-side-h"><h2>Workflows</h2><button type="button" class="primary small" id="wfNew">+ New</button></div>
          <ul class="wf-list" id="wfList"></ul>
          <details class="wf-tpl" id="wfTplBox"><summary class="wf-tpl-h" id="wfTplHead">Ready-made for this project</summary><div id="wfTemplates"></div></details>
          <div class="wf-side-h"><h2>Agents</h2><span class="wf-side-links"><a href="#/team" title="Edit agents, skills and sub-agents">Manage</a><button type="button" class="ghost small" id="wfNewAgent">+ New</button></span></div>
          <p class="hint wf-agents-hint">Drag onto the canvas, or click +.</p>
          <ul class="wf-list wf-agents" id="wfFwAgents"></ul>
          <div id="wfMineWrap"><div class="wf-side-h"><h2>Other agents</h2></div>
          
          <ul class="wf-list wf-agents" id="wfAgents"></ul></div>
        </aside>
        <section class="wf-main card">
          <div class="wf-bar">
            <span class="wf-dot" id="wfDirty" title="Unsaved changes" hidden></span>
            <input class="wf-name" id="wfName" maxlength="60" aria-label="Workflow name" placeholder="Workflow name">
            <input class="wf-desc" id="wfDesc" hidden maxlength="300" aria-label="Description" placeholder="What is this workflow for? (optional)">
            <label class="wf-num" title="When a Planner splits the work, up to this many developers run at the same time">Parallel developers <input type="number" id="wfParallel" min="1" max="4"></label>
            <label class="wf-num" title="How many times work may go back for fixes after a PASS/FAIL agent reports FAIL">Max fix loops <input type="number" id="wfLoops" min="0" max="5"></label>
            <label class="wf-num" title="Every run of this workflow runs unattended: no permission prompts, Approval steps skipped, agent questions answered automatically. Deployments marked 'ask first' still ask."><input type="checkbox" id="wfTurbo"> ⚡ Turbo (run without pauses)</label>
            <span class="spacer"></span>
            <label class="sfb-switch wf-sugg-switch" title="Suggest steps and improvements while you connect or add steps (Haiku, then Sonnet)"><input type="checkbox" id="wfSuggOn"><span class="sfb-track" aria-hidden="true"></span> 💡 Suggestions</label>
            <button type="button" class="wf-describe-btn small" id="wfDescribe" title="Write the flow in your own words; it is built on the canvas for you">✨ Describe a flow</button>
            <button type="button" class="ghost small" id="wfTidy" title="Arrange the steps by run order">Tidy up</button>
            <button type="button" class="secondary small" id="wfRun" title="Start a story with this workflow">▶ Run…</button>
            <button type="button" class="danger small" id="wfDelete">Delete</button>
            <button type="button" class="primary small" id="wfSave" title="Save (Ctrl+S)">Save</button>
          </div>
          <div class="wf-stage">
            <div class="wf-canvas" id="wfCanvas" tabindex="0" aria-label="Workflow canvas: drag steps to move them, drag from a step's right handle to connect">
              <div class="wf-world" id="wfWorld"></div>
              <button type="button" class="wf-addbtn" id="wfAdd" title="Add a step" aria-label="Add a step">+</button>
              <div class="wf-ctls" role="toolbar" aria-label="Zoom">
                <button type="button" class="wf-ctl" data-z="fit" title="Zoom to fit">⤢</button>
                <button type="button" class="wf-ctl" data-z="in" title="Zoom in (Ctrl + wheel)">+</button>
                <button type="button" class="wf-ctl" data-z="out" title="Zoom out">−</button>
                <span class="wf-zoom" id="wfZoom"></span>
              </div>
            </div>
            <aside class="wf-panel hidden" id="wfPanel" aria-label="Step panel"></aside>
            <aside class="wf-sugg hidden" id="wfSugg" aria-live="polite" aria-label="Suggestions"></aside>
          </div>
          <div class="wf-foot" id="wfFoot"></div>
        </section>
      </div>`;
    $('#wfNew').onclick = () => guard() && (loadDraft(null), renderAll(true));
    $('#wfNewAgent').onclick = () => openAgentDialog(null);
    $('#wfProject').onchange = (e) => {
      if (!guard()) { e.target.value = projectId(); return; }
      pickedProject = e.target.value;
      try { LS.set('cc.wfProject', pickedProject); } catch { /* storage off */ }
      templates = null;
      loadDraft(workflows()[0] || null);
      renderAll(true);
    };
    $('#wfName').oninput = (e) => { draft.name = e.target.value; markDirty(); };
    $('#wfDesc').oninput = (e) => { draft.description = e.target.value; markDirty(); };
    $('#wfParallel').oninput = (e) => { draft.parallel = Math.max(1, Math.min(4, Number(e.target.value) || 1)); markDirty(); };
    $('#wfLoops').oninput = (e) => { draft.maxLoops = Math.max(0, Math.min(5, Number(e.target.value) || 0)); markDirty(); };
    $('#wfTurbo').onchange = (e) => {
      if (e.target.checked && !confirm('Turbo: every run of this workflow goes through without stopping: no permission prompts, Approval steps skipped, the agents’ questions answered automatically. Outward steps (push, PR, messages) then happen without your OK.\n\nTurn Turbo on?')) { e.target.checked = false; return; }
      draft.turbo = e.target.checked; markDirty();
    };
    $('#wfTidy').onclick = () => { tidy(); drawCanvas(); fit(); markDirty(); };
    $('#wfDescribe').onclick = () => openDescribe();
    $('#wfSuggOn').checked = suggOn();
    $('#wfSuggOn').onchange = (e) => {
      try { LS.set('cc.wfSuggest', e.target.checked ? 'on' : 'off'); } catch { /* storage off */ }
      if (e.target.checked) { toast('Suggestions on: they appear when you connect or add steps'); suggestSoon(panel?.mode === 'add' ? { adding: panel.from || null } : null, 200); }
      else { clearTimeout(suggTimer); suggSeq++; $('#wfSugg').classList.add('hidden'); }
    };
    $('#wfSave').onclick = () => save();
    $('#wfRun').onclick = () => runWorkflow();
    $('#wfDelete').onclick = () => removeWorkflow();
    $('#wfAdd').onclick = () => openPanel({ mode: 'add', from: null });
    bindCanvas($('#wfCanvas'));
    bindAgentDialog();
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', () => {
      const here = (location.hash || '').startsWith('#/workflows');
      if (onPage && !here && dirty() && !confirm('This workflow has unsaved changes. Leave without saving?')) { location.hash = '#/workflows'; return; }
      onPage = here;
    });
    window.addEventListener('beforeunload', (e) => { if (onPage && dirty()) { e.preventDefault(); e.returnValue = ''; } });
    built = true;
  }

  function guard() { return !dirty() || confirm('This workflow has unsaved changes. Discard them?'); }

  // ---------- "Describe a flow": plain words → steps and connectors on the canvas (Sonnet), as an unsaved draft ----------
  let describeBusy = false;
  function describeDialog() {
    let d = $('#wfDescribeDlg');
    if (d) return d;
    d = document.createElement('dialog');
    d.id = 'wfDescribeDlg';
    d.className = 'wf-describe';
    d.innerHTML = `<form method="dialog" class="wfd-form" id="wfdForm">
        <div class="wfd-head"><span class="wfd-ico" aria-hidden="true">✨</span><div class="grow"><h2>Describe your flow</h2>
          <p class="muted">Write it any way you like: the order, what runs at the same time, where you want to approve, where to deploy. It is built on the canvas, and you can change anything before saving.</p></div></div>
        <textarea id="wfdText" rows="6" maxlength="4000" placeholder="e.g. When a ticket comes in, TaskPilot reads it and plans the work. Then the developer builds it. After that run the code review and the tests at the same time. If both pass, ask me before deploying to UAT."></textarea>
        <div class="wfd-examples"><span class="muted">Try:</span><span id="wfdEx"></span></div>
        <div class="wfd-agents"><span class="muted">Agents you can name:</span> <span id="wfdAgents"></span></div>
        <div class="wfd-status" id="wfdStatus" aria-live="polite"></div>
        <div class="form-actions"><button type="button" class="ghost" id="wfdCancel">Cancel</button><span class="spacer"></span>
          <button type="submit" class="primary" id="wfdGo">Build it on the canvas</button></div>
      </form>`;
    document.body.append(d);
    $('#wfdCancel', d).onclick = () => d.close();
    $('#wfdForm', d).onsubmit = (e) => { e.preventDefault(); buildFromText(); };
    $('#wfdText', d).onkeydown = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); buildFromText(); } };
    return d;
  }
  function openDescribe() {
    if (!projectId()) { toast('Add a project first: workflows are saved in the project', true); return; }
    const d = describeDialog();
    const team = fwAgents().filter((a) => a.team);
    const names = (team.length ? team : fwAgents()).concat(customAgents()).slice(0, 14);
    $('#wfdAgents').innerHTML = names.map((a) => `<button type="button" class="wf-chip" data-ins="${esc(a.name)}">${esc(a.icon || '🤖')} ${esc(a.name)}</button>`).join('') || '<span class="muted">none yet</span>';
    const n = (i) => names[i]?.name || ['the planner', 'the developer', 'the reviewer', 'the tester'][i] || 'the next agent';
    const examples = [
      `${n(0)} plans the ticket, then ${n(1)} builds it, then ${n(2)} and ${n(3)} check it at the same time.`,
      `${n(0)} plans, I approve the plan, ${n(1)} builds it, then ask me before deploying.`,
      `Build with ${n(1)}, then decide: if the change touches the UI run ${n(3)}, otherwise run ${n(2)}.`,
    ];
    $('#wfdEx').innerHTML = examples.map((x, i) => `<button type="button" class="wf-chip" data-ex="${i}" title="${esc(x)}">${['Plan → build → parallel checks', 'With my approval', 'With a decision'][i]}</button>`).join('');
    for (const b of $$('#wfdEx [data-ex]')) b.onclick = () => { $('#wfdText').value = examples[b.dataset.ex]; $('#wfdText').focus(); };
    for (const b of $$('#wfdAgents [data-ins]')) b.onclick = () => {
      const t = $('#wfdText'), s = t.selectionStart ?? t.value.length;
      t.setRangeText(`${s && !/\s$/.test(t.value.slice(0, s)) ? ' ' : ''}${b.dataset.ins} `, s, t.selectionEnd ?? s, 'end'); t.focus();
    };
    $('#wfdStatus').textContent = '';
    $('#wfdStatus').className = 'wfd-status';
    $('#wfdGo').disabled = false;
    d.showModal();
    $('#wfdText').focus();
  }
  async function buildFromText() {
    if (describeBusy) return;
    const text = $('#wfdText').value.trim();
    const st = $('#wfdStatus');
    if (text.length < 10) { st.textContent = 'Describe the flow in a sentence or two.'; st.className = 'wfd-status err'; return; }
    describeBusy = true;
    $('#wfdGo').disabled = true;
    st.className = 'wfd-status busy';
    st.innerHTML = '<span class="spinner small" aria-hidden="true"></span> Building your flow… (Sonnet, usually 10 to 30 seconds)';
    const pid = projectId();
    let r;
    try { r = await post('/api/workflows/from-text', { projectId: pid, text }); } catch (e) { r = { ok: false, note: e.message }; }
    describeBusy = false;
    $('#wfdGo').disabled = false;
    if (pid !== projectId()) return;
    if (!r.ok) { st.textContent = r.note || 'Could not build the flow.'; st.className = 'wfd-status err'; return; }
    if (!guard()) { st.textContent = 'Kept your unsaved workflow. Save it first, then try again.'; st.className = 'wfd-status err'; return; }
    const w = r.workflow;
    let name = w.name || 'New workflow';
    for (let i = 2; workflows().some((x) => x.name.toLowerCase() === name.toLowerCase()); i++) name = `${(w.name || 'New workflow').slice(0, 54)} (${i})`;
    draft = { id: null, name, description: w.description || text.slice(0, 300), nodes: w.nodes, edges: w.edges, maxLoops: 2, parallel: 1 };
    tidy(draft);
    savedJson = ''; sel = null; panel = null;
    $('#wfDescribeDlg').close();
    renderAll(true);
    const world = $('#wfWorld');
    world.classList.remove('wf-born'); void world.offsetWidth; world.classList.add('wf-born');
    [...$$('#wfWorld .wf-node')].forEach((el, i) => el.style.setProperty('--i', i));
    setTimeout(() => world.classList.remove('wf-born'), 2500);
    toast(`✨ Built "${name}" with ${w.nodes.length - 1} step(s). Check it, then click Save.`);
    // How the description was read (which agent stands for "code review", what was left out) in the side panel.
    const notes = r.notes || [];
    const box = $('#wfSugg');
    suggSeq++; // a suggestion run still going must not replace this
    box.innerHTML = `<div class="wf-sugg-h"><b>✨ How your description was built</b><span class="spacer"></span><button type="button" class="icon-btn" id="wfSuggClose" title="Close" aria-label="Close">✕</button></div>
      <div class="wf-sugg-sec"><p class="muted small">“${esc(text.length > 220 ? `${text.slice(0, 220)}…` : text)}”</p>
      ${notes.length ? `<ul>${notes.map((x) => `<li class="k-option"><span>${esc(x)}</span></li>`).join('')}</ul>` : '<p class="muted">Every part of the description was mapped to a step.</p>'}</div>
      <p class="hint">Drag steps, add or remove connectors, then Save. Nothing is saved yet.</p>`;
    box.classList.remove('hidden');
    $('#wfSuggClose').onclick = () => box.classList.add('hidden');
  }

  function render() {
    if (!state.cfg) return;
    if (!built) build();
    onPage = true;
    if (!draft) {
      let want = null;
      try { want = LS.get('cc.workflow'); } catch { /* ignore */ }
      loadDraft(workflows().find((w) => w.id === want) || workflows()[0] || null);
      renderAll(true);
    } else renderAll(false);
  }
  /** Config changed (agents renamed, workflow saved elsewhere): redraw, keep the draft. */
  function refresh() { if (built && draft) { renderSide(); drawCanvas(); renderPanel(); } }

  function renderAll(refit) {
    renderSide();
    $('#wfName').value = draft.name;
    $('#wfDesc').value = draft.description || '';
    $('#wfParallel').value = draft.parallel;
    $('#wfLoops').value = draft.maxLoops;
    $('#wfTurbo').checked = draft.turbo === true;
    $('#wfDelete').classList.toggle('hidden', !draft.id);
    drawCanvas();
    renderPanel();
    markDirty();
    if (refit) requestAnimationFrame(fit);
  }

  function markDirty() {
    const d = dirty();
    $('#wfDirty').hidden = !d;
    $('#wfSave').disabled = !d;
    $('#wfSave').textContent = draft.id ? 'Save' : 'Save workflow';
    renderFoot();
  }

  let templates = null; // ready-made workflows for the picked project (from the server)
  async function loadTemplates() {
    const pid = projectId();
    if (!pid) return;
    try { templates = { pid, ...(await api(`/api/workflow-templates?project=${encodeURIComponent(pid)}`)) }; } catch { templates = { pid, templates: [] }; }
    if (built) renderSide();
  }
  async function useTemplate(id) {
    if (!guard()) return;
    try {
      const res = await post(`/api/workflow-templates/${encodeURIComponent(id)}?project=${encodeURIComponent(projectId())}`, {});
      const createdId = res.createdId;
      delete res.createdId;
      state.cfg = res;
      loadDraft(workflows().find((w) => w.id === createdId) || null);
      renderAll(true); syncPickers();
      toast(`Workflow created in ${project()?.name || 'the project'}: ${workflows().find((w) => w.id === createdId)?.file || '.claude/workflows'}`);
    } catch (e) { fail(e); }
  }

  // Confidence of each agent (its past steps' CONFIDENCE lines, or its last test), shown where agents are picked.
  let stats = { pid: null, agents: {}, at: 0 };
  async function loadStats() {
    const pid = projectId();
    if (!pid || (stats.pid === pid && Date.now() - stats.at < 60000)) return;
    stats = { pid, agents: stats.pid === pid ? stats.agents : {}, at: Date.now() };
    try { stats.agents = (await api(`/api/agent-stats?project=${encodeURIComponent(pid)}`)).agents || {}; if (built) { renderSide(); if (panel?.mode === 'add') renderPanel(); } } catch { /* no stats */ }
  }
  const confOf = (slug) => { const s = stats.agents[slug]; return s ? (s.avgConfidence ?? s.test?.score ?? null) : null; };
  const confText = (slug) => { const c = confOf(slug); return c === null ? '' : `${c}% confidence · `; };
  const confBadge = (slug) => {
    const c = confOf(slug);
    if (c === null) return '';
    const s = stats.agents[slug];
    return `<span class="wf-badge conf ${c >= 80 ? 'good' : c >= 60 ? 'mid' : 'bad'}" title="${esc(`${s.runs ? `${s.runs} finished step(s), average ${s.avgConfidence ?? '–'}%` : 'no runs yet'}${s.test ? ` · last test ${s.test.score}%` : ''}`)}">✓ ${c}%</span>`;
  };

  function renderSide() {
    loadStats();
    const psel = $('#wfProject');
    psel.innerHTML = projects().map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('') || '<option value="">No project yet</option>';
    psel.value = projectId() || '';
    const p = project();
    $('#wfProjHint').innerHTML = p ? `<span title="${esc(p.repoPath)}\\.claude\\workflows">Saved in the project's <code>.claude/workflows</code></span>` : 'Add a project on the Projects page first.';
    const tb = $('#wfTplBox'); if (tb && !tb.dataset.touched) { tb.open = !workflows().length; tb.ontoggle = () => { tb.dataset.touched = '1'; }; }
    const list = workflows();
    const rows = list.map((w) => `<li><button type="button" class="wf-row${draft?.id === w.id ? ' on' : ''}" data-wf="${esc(w.id)}">
        <span class="wf-row-ico" aria-hidden="true">⛓</span><span class="wf-row-t"><b>${esc(w.name)}</b><small>${w.nodes.filter((n) => n.type !== 'trigger').length} steps${w.nodes.some((n) => n.type === 'deploy') ? ' · 🚀 deploys' : ''}</small></span>
        ${w.updatedAt && typeof fmtAgo === 'function' ? `<small class="muted">${esc(fmtAgo(w.updatedAt))}</small>` : ''}</button></li>`);
    if (draft && !draft.id) rows.unshift(`<li><button type="button" class="wf-row on draft"><span class="wf-row-ico" aria-hidden="true">✎</span><span class="wf-row-t"><b>${esc(draft.name || 'Untitled workflow')}</b><small>not saved yet</small></span></button></li>`);
    $('#wfList').innerHTML = rows.join('') || '<li class="muted wf-empty">No workflows yet. Start from a template below or click + New.</li>';
    for (const b of $$('#wfList [data-wf]')) b.onclick = () => { if (b.dataset.wf === draft?.id || !guard()) return; loadDraft(workflows().find((w) => w.id === b.dataset.wf)); renderAll(true); };
    if (!templates || templates.pid !== projectId()) { templates = { pid: projectId(), templates: [] }; loadTemplates(); }
    const kindName = { dotnet: 'the .NET workspace', web: 'web app', other: 'this project' }[templates.kind] || 'this project';
    $('#wfTplHead').textContent = `Ready-made for ${kindName}`;
    $('#wfTemplates').innerHTML = (templates.templates || []).map((t) => `<button type="button" class="wf-chip${t.recommended ? ' rec' : ''}" data-srvtpl="${esc(t.id)}" ${t.available ? '' : 'disabled'} title="${esc(t.available ? t.summary : t.missing)}">${t.recommended ? '★ ' : ''}${esc(t.title)}</button>`).join('')
      + `<div class="muted wf-tpl-h">Basic (built-in agents)</div>` + WF_TEMPLATES.map((t, i) => `<button type="button" class="wf-chip" data-tpl="${i}" title="${esc(t.description)}">${esc(t.name)}</button>`).join('');
    for (const b of $$('#wfTemplates [data-srvtpl]')) b.onclick = () => useTemplate(b.dataset.srvtpl);
    for (const b of $$('#wfTemplates [data-tpl]')) b.onclick = () => {
      if (!guard()) return;
      draft = newDraft(WF_TEMPLATES[b.dataset.tpl]); savedJson = ''; sel = null; panel = null; renderAll(true);
      const dep = draft.nodes.find((n) => n.type === 'deploy' && !n.target);
      if (dep) { sel = { kind: 'node', id: dep.id }; openPanel({ mode: 'node', id: dep.id }); drawCanvas(); toast('Create a deployment on the Deployments page, then pick it in the 🚀 Deploy step', true); }
    };
    const ags = customAgents();
    $('#wfAgents').innerHTML = ags.map((a) => `<li><div class="wf-row agent" draggable="true" data-drag="agent:${esc(a.id)}" title="Drag onto the canvas">
        <button type="button" class="wf-row-main" data-agent="${esc(a.id)}" title="${esc(a.instructions.slice(0, 400))}"><span class="wf-tile" style="--t:${hashColor(a.id)}" aria-hidden="true">${esc(a.icon || '🤖')}</span>
        <span class="wf-row-t"><b>${esc(a.name)}</b><small>${esc(firstLine(a.instructions))}</small>
        <span class="wf-badges">${projectBadge(a)}<span class="wf-badge model" title="Model this agent runs on">◆ ${esc(((cfg().models || []).find((m) => m.id === a.model) || {}).label || a.model || 'chat’s model')}</span><span class="wf-badge">${a.canEdit ? 'edits files' : 'read-only'}</span>${a.check ? '<span class="wf-badge check">PASS/FAIL</span>' : ''}${a.skills?.length ? `<span class="wf-badge" title="${esc((cfg().skills || []).filter((k) => a.skills.includes(k.id)).map((k) => k.name).join(', '))}">🧠 ${a.skills.length} skill${a.skills.length > 1 ? 's' : ''}</span>` : ''}</span></span></button>
        <button type="button" class="icon-btn wf-row-add" data-addagent="${esc(a.id)}" title="Add to this workflow" aria-label="Add ${esc(a.name)} to this workflow">+</button></div></li>`).join('')
      || '';
    $('#wfMineWrap').classList.toggle('hidden', !ags.length);
    for (const b of $$('#wfAgents [data-agent]')) b.onclick = () => openAgentDialog(customAgents().find((a) => a.id === b.dataset.agent));
    for (const b of $$('#wfAgents [data-addagent]')) b.onclick = () => addNode({ type: 'agent', agent: b.dataset.addagent }, null);
    const fws = teamAgents();
    $('#wfFwAgents').innerHTML = fws.map((a) => `<li><div class="wf-row agent compact" draggable="true" data-drag="agent:${esc(a.id)}" title="${esc(`${a.name}: ${String(a.description || '').replace(/^[^—]*—\s*/, '')}${a.model ? ` · ${a.model}` : ''} · ${a.canEdit ? 'edits files' : 'read-only'}${a.check ? ' · checks work' : ''}`)}">
        <button type="button" class="wf-row-main" data-team="${esc(a.id)}" title="Open the agent"><span class="wf-tile" style="--t:${FW_COLOR}" aria-hidden="true">${esc(a.icon || '🧩')}</span>
        <span class="wf-row-t"><b>${esc(a.name)}</b></span>${confBadge(a.slug)}${a.check ? '<span class="wf-badge check" title="Checks work and sends it back">✓✗</span>' : ''}</button>
        <button type="button" class="icon-btn wf-row-add" data-addagent="${esc(a.id)}" title="Add to this workflow" aria-label="Add ${esc(a.name)} to this workflow">+</button></div></li>`).join('')
      || '<li class="muted wf-empty">No agents in this project yet: run project setup (it installs the agent team into .claude/agents), or click + New agent.</li>';
    for (const b of $$('#wfFwAgents [data-addagent]')) b.onclick = () => addNode({ type: 'agent', agent: b.dataset.addagent }, null);
    for (const b of $$('#wfFwAgents [data-team]')) b.onclick = () => openAgentDialog(teamAgents().find((a) => a.id === b.dataset.team));
    bindDragSources($('#wfAgents'));
    bindDragSources($('#wfFwAgents'));
  }

  /** Rows with data-drag="agent:<id>" (or approval / deploy:<id>) can be dragged onto the canvas. */
  function bindDragSources(box) {
    for (const el of $$('[data-drag]', box)) {
      el.ondragstart = (e) => {
        e.dataTransfer.setData(DRAG_TYPE, el.dataset.drag);
        e.dataTransfer.setData('text/plain', el.dataset.drag);
        e.dataTransfer.effectAllowed = 'copy';
        el.classList.add('dragging');
      };
      el.ondragend = () => el.classList.remove('dragging');
    }
  }
  /** A step key from the panel or the sidebar → node fields. */
  function fieldsOf(k) {
    if (k === 'approval') return { type: 'approval' };
    if (k === 'decision') return { type: 'decision', label: 'Decision', prompt: '', model: 'haiku', mode: 'all' };
    if (k.startsWith('deploy:')) return { type: 'deploy', target: k.slice(7) };
    if (k.startsWith('agent:')) return { type: 'agent', agent: k.slice(6) };
    return null;
  }

  function renderFoot() {
    if (!draft) return;
    const lv = levels();
    const max = Math.max(0, ...lv.values());
    const steps = [];
    for (let l = 1; l <= max; l++) {
      const names = draft.nodes.filter((n) => lv.get(n.id) === l).map((n) => { const i = nodeInfo(n); return `${i.icon} ${n.type === 'deploy' ? `Deploy: ${i.sub}` : i.name}`; });
      steps.push(`<span class="wf-order"><b>${l}</b> ${esc(names.join(' ‖ '))}${names.length > 1 ? ' <small>at the same time</small>' : ''}</span>`);
    }
    const loose = draft.nodes.filter((n) => !lv.has(n.id)).length;
    const err = validate();
    $('#wfFoot').innerHTML = `<span class="muted">Run order:</span> ${steps.join('<span class="wf-arrow">→</span>') || '<span class="muted">add a step after the trigger</span>'}
      ${loose ? `<span class="wf-warn">⚠ ${loose} step${loose > 1 ? 's are' : ' is'} not connected</span>` : ''}
      ${!loose && err ? `<span class="wf-warn">⚠ ${esc(err)}</span>` : ''}
      <span class="wf-help muted">Steps on the same level run at the same time (a 🚀 Deploy runs after the agents of its level). ⏸ Approval waits for your Continue. A PASS/FAIL agent that reports FAIL sends the work back to the last agent that edits files (max ${draft.maxLoops} fix loop${draft.maxLoops === 1 ? '' : 's'}).</span>`;
  }

  // ---------- canvas ----------
  const curve = (x1, y1, x2, y2) => { const dx = Math.max(40, Math.abs(x2 - x1) / 2); return `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`; };
  const outPt = (n) => [n.x + NODE + 7, n.y + NODE / 2];
  const inPt = (n) => [n.x - 7, n.y + NODE / 2];

  function drawCanvas() {
    if (!draft) return;
    const lv = levels();
    const perLevel = new Map();
    for (const [id, l] of lv) perLevel.set(l, (perLevel.get(l) || 0) + 1);
    const hasOut = new Set(draft.edges.map((e) => e.from));
    const edges = draft.edges.map((e, i) => {
      const a = byId(e.from), b = byId(e.to);
      if (!a || !b) return '';
      const d = curve(...outPt(a), ...inPt(b));
      const on = sel?.kind === 'edge' && sel.id === i;
      return `<g class="wf-edge${on ? ' sel' : ''}" data-edge="${i}"><path class="hit" d="${d}"/><path class="line" d="${d}" marker-end="url(#wf-arrow${on ? '-sel' : ''})"/></g>`;
    }).join('');
    const dels = draft.edges.map((e, i) => {
      const a = byId(e.from), b = byId(e.to);
      if (!a || !b) return '';
      const [x1, y1] = outPt(a), [x2, y2] = inPt(b);
      const del = `<button type="button" class="wf-edge-del${(sel?.kind === 'edge' && sel.id === i) || hoverEdge === i ? ' show' : ''}" data-deledge="${i}" style="left:${(x1 + x2) / 2}px;top:${(y1 + y2) / 2}px" title="Delete connection" aria-label="Delete connection">🗑</button>`;
      // A decision's output shows its condition (click to edit it in the decision's panel).
      if (a.type !== 'decision') return del;
      const c = String(e.condition || '').trim();
      return `${del}<button type="button" class="wf-cond${c ? '' : ' other'}" data-cond="${esc(a.id)}" data-to="${esc(b.id)}" style="left:${(x1 + x2) / 2}px;top:${(y1 + y2) / 2 + 16}px" title="${esc(c || 'Otherwise: taken when no other condition holds')}">${esc(c ? (c.length > 38 ? `${c.slice(0, 36)}…` : c) : 'otherwise')}</button>`;
    }).join('');
    const nodes = draft.nodes.map((n) => {
      const info = nodeInfo(n);
      const l = lv.get(n.id);
      const par = l > 0 && perLevel.get(l) > 1;
      const on = sel?.kind === 'node' && sel.id === n.id;
      return `<div class="wf-node t-${n.type}${on ? ' sel' : ''}${info.missing ? ' missing' : ''}${l === undefined ? ' loose' : ''}${par ? ' par' : ''}" data-id="${esc(n.id)}" style="left:${n.x}px;top:${n.y}px;--c:${info.color}">
        ${l > 0 ? `<span class="wf-step" title="${par ? 'Runs at the same time as the other steps of this level' : 'Run order'}">Step ${l}${par ? ' ‖' : ''}</span>` : l === undefined ? '<span class="wf-step warn">not connected</span>' : ''}
        <div class="wf-tools">${n.type !== 'trigger' ? `<button type="button" data-act="settings" title="Settings (double click)" aria-label="Settings">⚙</button><button type="button" data-act="del" title="Delete step (Del)" aria-label="Delete step">🗑</button>` : ''}</div>
        <div class="wf-box"><span class="wf-ico" aria-hidden="true">${esc(info.icon)}</span>
          ${n.type !== 'trigger' ? '<i class="wf-h in" aria-hidden="true"></i>' : ''}<i class="wf-h out" data-out title="Drag to connect"></i>
          ${n.note ? '<span class="wf-noteflag" title="Has an extra instruction">📝</span>' : ''}${info.check ? '<span class="wf-checkflag" title="Reports PASS / FAIL">✓✗</span>' : ''}${n.type === 'deploy' ? `<span class="wf-depflag${info.missing || info.notReady ? ' warn' : ''}" title="${esc(info.missing || info.notReady ? info.tip : 'Deploy')}">${info.missing || info.notReady ? '⚠' : '🚀'}</span>` : ''}</div>
        ${!hasOut.has(n.id) ? `<button type="button" class="wf-plus" data-plus title="Add the next step" aria-label="Add a step after ${esc(info.name)}"><span class="wf-plus-line" aria-hidden="true"></span><span class="wf-plus-btn">+</span></button>` : ''}
        <div class="wf-label"><b>${esc(info.name)}</b></div><div class="wf-sub">${esc(info.sub || '')}</div>
      </div>`;
    }).join('');
    const onlyTrigger = draft.nodes.length === 1;
    const t = draft.nodes[0];
    const placeholder = onlyTrigger && t ? `<button type="button" class="wf-placeholder" data-plus-from="${esc(t.id)}" style="left:${t.x + COLW + 40}px;top:${t.y}px"><span>+</span>Add first step</button>` : '';
    const phEdge = onlyTrigger && t ? `<path class="wf-ph-edge" d="${curve(...outPt(t), t.x + COLW + 40, t.y + NODE / 2)}"/>` : '';
    $('#wfWorld').innerHTML = `<svg class="wf-edges" width="1" height="1" aria-hidden="true"><defs>
        <marker id="wf-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,1 L9,5 L0,9 z" class="wf-arrowhead"/></marker>
        <marker id="wf-arrow-sel" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,1 L9,5 L0,9 z" class="wf-arrowhead sel"/></marker></defs>
        ${phEdge}${edges}<path id="wfTemp" class="wf-temp" d=""/></svg>${dels}${nodes}${placeholder}`;
    applyView();
  }

  function applyView() {
    const c = $('#wfCanvas');
    $('#wfWorld').style.transform = `translate(${view.x}px,${view.y}px) scale(${view.k})`;
    c.style.backgroundPosition = `${view.x}px ${view.y}px`;
    c.style.backgroundSize = `${GRID * view.k}px ${GRID * view.k}px`;
    $('#wfZoom').textContent = `${Math.round(view.k * 100)}%`;
  }
  function fit() {
    const c = $('#wfCanvas');
    if (!c || !draft || !c.clientWidth) return;
    const xs = draft.nodes.map((n) => n.x), ys = draft.nodes.map((n) => n.y);
    const extra = draft.nodes.length === 1 ? COLW + 160 : 0;
    const minX = Math.min(...xs) - 90, maxX = Math.max(...xs) + NODE + 90 + extra, minY = Math.min(...ys) - 50, maxY = Math.max(...ys) + NODE + 60;
    const W = c.clientWidth, H = c.clientHeight;
    const k = Math.min(1.1, Math.max(0.45, Math.min(W / (maxX - minX), H / (maxY - minY))));
    view = { k, x: (W - (maxX - minX) * k) / 2 - minX * k, y: (H - (maxY - minY) * k) / 2 - minY * k };
    applyView();
  }
  function zoomAt(f, cx, cy) {
    const k = Math.min(2, Math.max(0.3, view.k * f));
    view.x = cx - ((cx - view.x) * k) / view.k; view.y = cy - ((cy - view.y) * k) / view.k; view.k = k;
    applyView();
  }
  const toWorld = (c, e) => { const r = c.getBoundingClientRect(); return [(e.clientX - r.left - view.x) / view.k, (e.clientY - r.top - view.y) / view.k]; };

  function bindCanvas(c) {
    c.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const t = e.target;
      if (t.closest('.wf-ctl, .wf-addbtn, .wf-tools, .wf-plus, .wf-edge-del, .wf-placeholder, .wf-cond')) return; // plain buttons: handled on click
      const nodeEl = t.closest('.wf-node');
      const edgeEl = t.closest('[data-edge]');
      if (t.closest('[data-out]') && nodeEl) {
        drag = { type: 'connect', from: nodeEl.dataset.id, sx: e.clientX, sy: e.clientY, moved: false };
      } else if (nodeEl) {
        const n = byId(nodeEl.dataset.id);
        const now = Date.now();
        if (lastDown.id === n.id && now - lastDown.t < 380 && n.type !== 'trigger') { lastDown = { id: null, t: 0 }; select({ kind: 'node', id: n.id }); openPanel({ mode: 'node', id: n.id }); return; }
        lastDown = { id: n.id, t: now };
        drag = { type: 'node', id: n.id, sx: e.clientX, sy: e.clientY, ox: n.x, oy: n.y, moved: false };
        select({ kind: 'node', id: n.id });
      } else if (edgeEl) {
        select({ kind: 'edge', id: Number(edgeEl.dataset.edge) });
        return;
      } else {
        drag = { type: 'pan', sx: e.clientX, sy: e.clientY, x: view.x, y: view.y, moved: false };
        if (sel) select(null);
      }
      try { c.setPointerCapture(e.pointerId); } catch { /* synthetic / already released pointer */ }
      c.classList.toggle('panning', drag.type === 'pan');
    });
    c.addEventListener('pointermove', (e) => {
      if (!drag) {
        const ed = e.target.closest?.('[data-edge]');
        const del = e.target.closest?.('[data-deledge]');
        const h = ed ? Number(ed.dataset.edge) : del ? Number(del.dataset.deledge) : -1;
        if (h !== hoverEdge) { hoverEdge = h; for (const b of $$('.wf-edge-del', c)) b.classList.toggle('show', Number(b.dataset.deledge) === h || (sel?.kind === 'edge' && sel.id === Number(b.dataset.deledge))); }
        return;
      }
      const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      if (drag.type === 'pan') { view.x = drag.x + dx; view.y = drag.y + dy; applyView(); }
      else if (drag.type === 'node' && drag.moved) {
        const n = byId(drag.id);
        n.x = snap(drag.ox + dx / view.k); n.y = snap(drag.oy + dy / view.k);
        drawCanvas();
      } else if (drag.type === 'connect') {
        const a = byId(drag.from);
        const [wx, wy] = toWorld(c, e);
        $('#wfTemp').setAttribute('d', curve(...outPt(a), wx, wy));
        const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('.wf-node');
        for (const el of $$('.wf-node.drop', c)) if (el !== over) el.classList.remove('drop');
        if (over && over.dataset.id !== drag.from) over.classList.add('drop');
      }
    });
    const end = (e) => {
      if (!drag) return;
      const d = drag;
      drag = null;
      c.classList.remove('panning');
      if (d.type === 'node' && d.moved) { markDirty(); drawCanvas(); }
      if (d.type === 'connect') {
        $('#wfTemp')?.setAttribute('d', '');
        const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('.wf-node');
        for (const el of $$('.wf-node.drop', c)) el.classList.remove('drop');
        if (over && over.dataset.id !== d.from) connect(d.from, over.dataset.id);
        else if (!over) openPanel({ mode: 'add', from: d.from }); // dropping a connector on empty canvas opens the step list
      }
    };
    c.addEventListener('pointerup', end);
    // Drag and drop from the sidebar / step panel: the step lands where it is dropped (connected after the panel's step, if any).
    c.addEventListener('dragover', (e) => {
      if (![...e.dataTransfer.types].includes(DRAG_TYPE)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      c.classList.add('dropping');
    });
    c.addEventListener('dragleave', (e) => { if (!c.contains(e.relatedTarget)) c.classList.remove('dropping'); });
    c.addEventListener('drop', (e) => {
      c.classList.remove('dropping');
      const fields = fieldsOf(e.dataTransfer.getData(DRAG_TYPE) || '');
      if (!fields) return;
      e.preventDefault();
      const [wx, wy] = toWorld(c, e);
      const from = panel?.mode === 'add' ? panel.from : null;
      addNode(fields, from, [wx - 90, wy - 30]);
    });
    c.addEventListener('pointercancel', () => { drag = null; c.classList.remove('panning'); $('#wfTemp')?.setAttribute('d', ''); });
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = c.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) zoomAt(e.deltaY < 0 ? 1.1 : 1 / 1.1, e.clientX - r.left, e.clientY - r.top);
      else { view.x -= e.shiftKey ? e.deltaY : e.deltaX; view.y -= e.shiftKey ? 0 : e.deltaY; applyView(); }
    }, { passive: false });
    c.addEventListener('click', (e) => {
      const z = e.target.closest('.wf-ctl');
      if (z) { const W = c.clientWidth / 2, H = c.clientHeight / 2; if (z.dataset.z === 'in') zoomAt(1.2, W, H); else if (z.dataset.z === 'out') zoomAt(1 / 1.2, W, H); else fit(); return; }
      const del = e.target.closest('[data-deledge]');
      if (del) { removeEdge(Number(del.dataset.deledge)); return; }
      const cond = e.target.closest('[data-cond]');
      if (cond) { select({ kind: 'node', id: cond.dataset.cond }); openPanel({ mode: 'node', id: cond.dataset.cond, focusTo: cond.dataset.to }); return; }
      const ph = e.target.closest('[data-plus-from]');
      if (ph) { openPanel({ mode: 'add', from: ph.dataset.plusFrom }); return; }
      const nodeEl = e.target.closest('.wf-node');
      if (!nodeEl) return;
      const id = nodeEl.dataset.id;
      if (e.target.closest('[data-plus]')) { openPanel({ mode: 'add', from: id }); return; }
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'del') removeNode(id);
      if (act === 'settings') { select({ kind: 'node', id }); openPanel({ mode: 'node', id }); }
    });
  }

  function select(s) {
    sel = s;
    drawCanvas();
  }
  function connect(from, to) {
    const err = connectError(from, to);
    if (err) { toast(err, true); return false; }
    draft.edges.push(isDecision(from) ? { from, to, condition: '' } : { from, to });
    drawCanvas(); markDirty();
    if (isDecision(from)) { select({ kind: 'node', id: from }); openPanel({ mode: 'node', id: from, focusTo: to }); toast('Write the condition for this branch (or leave one empty: "otherwise")'); }
    suggestSoon({ from, to });
    return true;
  }

  // ---------- suggestions: when nodes are connected, a fast model (Haiku) gives quick tips, then Sonnet a deeper look ----------
  let suggTimer = null, suggSeq = 0;
  const suggOn = () => { try { return LS.get('cc.wfSuggest') !== 'off'; } catch { return true; } };
  function suggestSoon(changed, delay = 1200) {
    if (!suggOn() || !draft || !projectId()) return;
    clearTimeout(suggTimer);
    suggTimer = setTimeout(() => runSuggestions(changed), delay); // wait until the user stops connecting
  }
  /** Human name of what a suggestion adds, for its button. */
  function addLabel(a) {
    if (a.type === 'agent') { const i = agentInfo(a.agent); return `${i.icon} ${i.name}`; }
    if (a.type === 'approval') return '⏸ Approval';
    return `🚀 Deploy${target(a.target) ? `: ${target(a.target).name}` : ''}`;
  }
  /** Apply a suggestion's "add": a new step after one node (and before another, replacing that direct link). */
  function applySuggestion(a) {
    if (!a || !byId(a.after)) { toast('That step is no longer on the canvas: the suggestion is out of date', true); return false; }
    if (a.type === 'agent' && agentInfo(a.agent).missing) { toast('That agent no longer exists', true); return false; }
    const before = a.before && byId(a.before) ? a.before : null;
    const fields = a.type === 'agent' ? { type: 'agent', agent: a.agent } : a.type === 'deploy' ? { type: 'deploy', target: a.target || '' } : { type: 'approval' };
    const count = draft.nodes.length;
    addNode(fields, a.after, null, { quiet: true });
    if (draft.nodes.length === count) return false;
    const n = draft.nodes.at(-1);
    if (before) {
      // insert between: after → new → before (the old direct link goes)
      const i = draft.edges.findIndex((e) => e.from === a.after && e.to === before);
      const cond = i >= 0 ? draft.edges[i].condition : undefined;
      if (i >= 0) draft.edges.splice(i, 1);
      if (cond !== undefined) { const e = draft.edges.find((x) => x.from === a.after && x.to === n.id); if (e) e.condition = cond; }
      if (!connectError(n.id, before)) draft.edges.push({ from: n.id, to: before });
      tidy(); fit();
    }
    if (panel?.mode === 'add') panel = null;
    drawCanvas(); renderPanel(); markDirty();
    const el = $(`#wfWorld .wf-node[data-id="${CSS.escape(n.id)}"]`);
    if (el) { el.classList.add('wf-new'); setTimeout(() => el.classList.remove('wf-new'), 1200); }
    toast(`Added ${addLabel(a)}${before ? ` between ${nodeInfo(byId(a.after)).name} and ${nodeInfo(byId(before)).name}` : ` after ${nodeInfo(byId(a.after)).name}`}`);
    return true;
  }
  async function runSuggestions(changed) {
    const seq = ++suggSeq;
    const box = $('#wfSugg');
    const wf = JSON.parse(toJson(draft));
    const res = { fast: { busy: true }, deep: { busy: true } };
    const draw = () => {
      if (seq !== suggSeq) return;
      const part = (k, title) => {
        const r = res[k];
        if (r.busy) return `<div class="wf-sugg-sec"><b>${title}</b> <span class="spinner small" aria-hidden="true"></span> <span class="muted">thinking…</span></div>`;
        if (!r.suggestions?.length) return `<div class="wf-sugg-sec"><b>${title}</b> <span class="muted">${esc(r.note || 'nothing to add')}</span></div>`;
        return `<div class="wf-sugg-sec"><b>${title}</b>${r.cached ? ' <span class="muted">(same as before)</span>' : ''}<ul>${r.suggestions.map((x, i) => `<li class="k-${esc(x.kind)}${x.add ? ' can-add' : ''}"${x.add ? ` data-sg="${k}:${i}" role="button" tabindex="0" title="Click to add this step"` : ''}><b>${esc(x.title)}</b><span>${esc(x.detail)}</span>${x.add ? `<span class="wf-sugg-add${x.applied ? ' done' : ''}">${x.applied ? '✓ Added' : `+ Add ${esc(addLabel(x.add))}`}</span>` : ''}</li>`).join('')}</ul></div>`;
      };
      box.innerHTML = `<div class="wf-sugg-h"><b>💡 Suggestions</b><span class="spacer"></span>
          <button type="button" class="icon-btn" id="wfSuggClose" title="Close (turn them off with the 💡 switch in the toolbar)" aria-label="Close">✕</button></div>
        ${part('fast', '⚡ Quick (Haiku)')}${part('deep', '◆ Deeper (Sonnet)')}
        <p class="hint">Click a suggestion with <b>+ Add</b> to put that step on the canvas. The others are advice only. The models see the step names, descriptions and conditions, not your code.</p>`;
      box.classList.remove('hidden');
      $('#wfSuggClose').onclick = () => { suggSeq++; box.classList.add('hidden'); };
      for (const li of $$('[data-sg]', box)) {
        const go = () => {
          const [k, i] = li.dataset.sg.split(':');
          const s = res[k]?.suggestions?.[Number(i)];
          if (!s?.add || s.applied) return;
          if (applySuggestion(s.add)) { s.applied = true; draw(); }
        };
        li.onclick = go;
        li.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } };
      }
    };
    draw();
    const ask = (level) => post('/api/workflows/suggest', { projectId: projectId(), workflow: wf, changed, level })
      .then((r) => { res[level] = r; }).catch((e) => { res[level] = { suggestions: [], note: e.message }; }).finally(draw);
    await ask('fast');
    await ask('deep');
  }
  function removeEdge(i) {
    if (!draft.edges[i]) return;
    draft.edges.splice(i, 1);
    sel = null; hoverEdge = -1;
    drawCanvas(); markDirty();
  }
  function removeNode(id) {
    const n = byId(id);
    if (!n || n.type === 'trigger') return;
    // keep the flow connected: link the step's inputs straight to its outputs
    const ins = draft.edges.filter((e) => e.to === id).map((e) => e.from), outs = draft.edges.filter((e) => e.from === id).map((e) => e.to);
    draft.nodes = draft.nodes.filter((x) => x.id !== id);
    draft.edges = draft.edges.filter((e) => e.from !== id && e.to !== id);
    for (const a of ins) for (const b of outs) if (!connectError(a, b)) draft.edges.push({ from: a, to: b });
    if (sel?.id === id) sel = null;
    if (panel?.id === id) panel = null;
    drawCanvas(); renderPanel(); markDirty();
  }
  function addNode(fields, from, at = null, { quiet = false } = {}) {
    if (draft.nodes.length >= 40) { toast('A workflow can have at most 40 steps', true); return; }
    const src = from ? byId(from) : null;
    let x, y;
    if (at) { [x, y] = at; } // dropped on the canvas: where it was dropped
    else if (src) { x = src.x + COLW; y = src.y; }
    else { x = Math.max(...draft.nodes.map((n) => n.x)) + COLW; y = draft.nodes[0]?.y ?? 200; }
    while (draft.nodes.some((n) => Math.abs(n.x - x) < 60 && Math.abs(n.y - y) < 60)) y += ROWH;
    const n = { id: uid('n'), ...fields, x: snap(x), y: snap(y) };
    draft.nodes.push(n);
    if (src) draft.edges.push(src.type === 'decision' ? { from: src.id, to: n.id, condition: '' } : { from: src.id, to: n.id });
    suggestSoon(src ? { from: src.id, to: n.id } : { added: n.id });
    sel = { kind: 'node', id: n.id };
    panel = n.type === 'decision' ? { mode: 'node', id: n.id } : null;
    drawCanvas(); renderPanel(); markDirty();
    // keep the new step in view
    const c = $('#wfCanvas'), sx = n.x * view.k + view.x, sy = n.y * view.k + view.y;
    if (sx < 0 || sy < 0 || sx > c.clientWidth - 80 || sy > c.clientHeight - 100) fit();
    if (!src && !quiet) toast('Step added: drag from a step\'s right handle to connect it');
  }

  // ---------- side panel ----------
  function openPanel(p) {
    panel = p; renderPanel(); $('#wfPanel input')?.focus();
    if (p?.mode === 'add') suggestSoon({ adding: p.from || null }, 300); // what to add here: suggestions while the user picks
  }
  function renderPanel() {
    const box = $('#wfPanel');
    if (!box) return;
    if (!panel || (panel.mode === 'node' && !byId(panel.id))) { panel = null; box.classList.add('hidden'); box.innerHTML = ''; return; }
    box.classList.remove('hidden');
    if (panel.mode === 'add') return renderAddPanel(box);
    const n = byId(panel.id), info = nodeInfo(n);
    const def = n.type === 'agent' ? (customAgents().find((a) => a.id === n.agent) || fwAgents().find((a) => a.id === n.agent)) : null;
    box.innerHTML = `<div class="wf-panel-h"><span class="wf-tile" style="--t:${info.color}" aria-hidden="true">${esc(info.icon)}</span><div class="grow"><b>${esc(info.name)}</b><small class="muted">${esc(info.sub || '')}</small></div>
        <button type="button" class="icon-btn" id="wfPanelClose" title="Close (Esc)" aria-label="Close">✕</button></div>
      ${n.type === 'deploy' ? deployPanel(n)
        : n.type === 'approval' ? '<p class="hint">The workflow pauses here. Nothing after this step starts until you click <b>Continue</b> in the chat. Use it to review a plan or a change before the next agents run.</p>'
        : n.type === 'decision' ? decisionPanel(n)
        : agentPanel(n, def, info)}
      <button type="button" class="danger small" id="wfPanelDel">Delete step</button>`;
    $('#wfPanelClose').onclick = () => { panel = null; renderPanel(); };
    $('#wfPanelDel').onclick = () => removeNode(n.id);
    if (n.type === 'decision') bindDecisionPanel(n);
    const note = $('#wfNote');
    if (note) note.oninput = () => { n.note = note.value.slice(0, 1000); markDirty(); drawCanvas(); };
    const tsel = $('#wfTarget');
    if (tsel) tsel.onchange = () => { n.target = tsel.value; markDirty(); drawCanvas(); renderPanel(); };
    const ed = $('#wfEditAgent');
    if (ed) ed.onclick = () => openAgentDialog(def);
  }

  /** An agent step: its COMPLETE instructions (role definition + the server's run-time rules), run options and note. */
  function agentPanel(n, def, info) {
    if (info.missing || !def) return `<p class="wf-tip">${esc(info.tip || 'Built-in agent')}</p>${noteField(n)}`;
    const r = def.run || null;
    const chips = r ? [
      r.inputs?.handoffs === 'selected' ? `reads: ${r.inputs.from.join(', ') || 'nothing'}` : r.inputs?.handoffs === 'none' ? 'reads no handoffs' : 'reads all handoffs',
      r.handoff?.fields?.length ? `hands over: ${r.handoff.fields.map((f) => f.name).join(', ')}` : '',
      r.ticket?.clarify ? 'may stop for clarification' : '', r.ticket?.statusOnDone ? `ticket → ${r.ticket.statusOnDone}` : '',
      def.check && r.check?.fixAgent ? `fixes go to ${r.check.fixAgent}` : '', r.limits?.effort ? `effort ${r.limits.effort}` : '', r.limits?.maxTurns ? `max ${r.limits.maxTurns} turns` : '',
      r.tools?.allow?.length ? `+${r.tools.allow.length} allowed tool rule(s)` : '', r.tools?.deny?.length ? `${r.tools.deny.length} blocked tool rule(s)` : '',
    ].filter(Boolean) : [];
    const full = def.team ? def.body || '' : def.instructions || '';
    return `<p class="wf-tip">${esc(def.description || firstLine(full))}</p>
      ${chips.length ? `<div class="wf-badges wf-runchips">${chips.map((c) => `<span class="wf-badge">${esc(c)}</span>`).join('')}</div>` : ''}
      <details class="wf-instr" open><summary>Complete instructions${def.file ? ` <span class="muted">(${esc(def.file)})</span>` : ''}</summary><pre>${esc(full)}</pre></details>
      ${def.adapter ? `<details class="wf-instr"><summary>Rules the server adds when it runs</summary><pre>${esc(def.adapter)}</pre></details>` : ''}
      ${def.custom === false || def.team || customAgents().some((a) => a.id === def.id) ? '<button type="button" class="secondary small" id="wfEditAgent">Edit agent, handoff and options…</button>' : ''}
      ${noteField(n)}`;
  }
  const noteField = (n) => `<label class="wf-note">Extra instruction for this step <span class="muted">(optional)</span>
      <textarea id="wfNote" rows="4" maxlength="1000" placeholder="e.g. Focus only on the API layer.">${esc(n.note || '')}</textarea></label>
    <p class="hint">Added to this agent's instructions only in this workflow.</p>`;

  /** A decision step: what to decide, its model (Haiku by default), first / all matches, and a condition per output. */
  function decisionPanel(n) {
    const outs = draft.edges.filter((e) => e.from === n.id);
    const ins = draft.edges.filter((e) => e.to === n.id).map((e) => nodeInfo(byId(e.from)).name);
    const models = cfg().models || [];
    return `<p class="hint">Starts a <b>new session</b> that reads the results of its inputs (${esc(ins.join(', ') || 'none yet')}) and checks each output's condition. Only branches whose condition holds run; steps only reachable through other branches are skipped.</p>
      <label class="wf-note">Name <input id="wfDecLabel" maxlength="60" value="${esc(n.label || 'Decision')}"></label>
      <label class="wf-note">What to decide <span class="muted">(optional guidance)</span>
        <textarea id="wfDecPrompt" rows="3" maxlength="2000" placeholder="e.g. Decide from TaskPilot's handoff how much work this ticket needs.">${esc(n.prompt || '')}</textarea></label>
      <div class="row">
        <label class="wf-note grow">Model <select id="wfDecModel">${models.map((m) => `<option value="${esc(m.id)}"${m.id === (n.model || 'haiku') ? ' selected' : ''}>${esc(m.label)}</option>`).join('')}${models.some((m) => m.id === (n.model || 'haiku')) ? '' : `<option value="${esc(n.model || 'haiku')}" selected>${esc(n.model || 'haiku')}</option>`}</select></label>
        <label class="wf-note grow">Take <select id="wfDecMode"><option value="all"${n.mode !== 'first' ? ' selected' : ''}>every matching branch</option><option value="first"${n.mode === 'first' ? ' selected' : ''}>only the first match</option></select></label>
      </div>
      <div class="wf-sec">Outputs: one condition each (a prompt)</div>
      ${outs.length ? outs.map((e) => `<label class="wf-note wf-cond-row${panel.focusTo === e.to ? ' focus' : ''}">→ <b>${esc(nodeInfo(byId(e.to)).name)}</b> when…
          <textarea data-condto="${esc(e.to)}" rows="2" maxlength="500" placeholder="e.g. A small, clear change with no open questions. Leave empty for &quot;otherwise&quot;.">${esc(e.condition || '')}</textarea></label>`).join('')
        : '<p class="wf-warn">⚠ Connect this decision to the steps it chooses between (drag from its right handle).</p>'}
      <p class="hint">Write each condition as a plain sentence. At most one output may stay empty: it is taken when no other condition holds.</p>`;
  }
  function bindDecisionPanel(n) {
    $('#wfDecLabel').oninput = (e) => { n.label = e.target.value.slice(0, 60); markDirty(); drawCanvas(); };
    $('#wfDecPrompt').oninput = (e) => { n.prompt = e.target.value.slice(0, 2000); markDirty(); };
    $('#wfDecModel').onchange = (e) => { n.model = e.target.value; markDirty(); drawCanvas(); };
    $('#wfDecMode').onchange = (e) => { n.mode = e.target.value; markDirty(); drawCanvas(); };
    for (const t of $$('#wfPanel [data-condto]')) {
      t.oninput = () => { const e = draft.edges.find((x) => x.from === n.id && x.to === t.dataset.condto); if (e) { e.condition = t.value.slice(0, 500); markDirty(); drawCanvas(); } };
      t.onchange = () => suggestSoon({ from: n.id, to: t.dataset.condto });
    }
    const f = panel.focusTo && $(`#wfPanel [data-condto="${CSS.escape(panel.focusTo)}"]`);
    if (f) setTimeout(() => f.focus(), 30);
  }
  function deployPanel(n) {
    const list = targets();
    const t = target(n.target);
    if (!list.length) return '<p class="hint">No deployments yet. Create one (FTP, GitHub Actions, Vercel, …) on the <a href="#/deployments">Deployments page</a>, then pick it here.</p><p class="wf-warn">⚠ This step needs a deployment before the workflow can be saved.</p>';
    return `<label class="wf-note">Deploy to
        <select id="wfTarget"><option value="">— pick a deployment —</option>${list.map((x) => `<option value="${esc(x.id)}"${x.id === n.target ? ' selected' : ''}>${esc(x.icon || '🚀')} ${esc(x.name)} · ${esc(x.typeLabel || x.type)}${x.ready ? '' : ' (secret missing)'}</option>`).join('')}</select></label>
      ${t ? `<p class="hint">${t.config?.approval !== false ? '⏸ The chat pauses for your <b>Continue</b> before this deploy (set on the deployment).' : '⚠ Deploys without asking: add an ⏸ Approval step before it if this is production.'}</p>${t.ready ? '' : '<p class="wf-warn">⚠ A secret of this deployment is missing: it will fail until you add it.</p>'}` : '<p class="wf-warn">⚠ Pick a deployment before saving.</p>'}
      <p class="hint">Runs on this computer from the chat's folder, not by Claude. Its log shows in the chat.</p>
      <p><a href="#/deployments">Manage deployments →</a></p>`;
  }
  function renderAddPanel(box) {
    const from = panel.from ? byId(panel.from) : null;
    box.innerHTML = `<div class="wf-panel-h"><div class="grow"><b>${from ? 'What happens next?' : 'Add a step'}</b><small class="muted">${from ? `after ${esc(nodeInfo(from).name)}` : 'it is added unconnected; drag a connector to it'}</small></div>
        <button type="button" class="icon-btn" id="wfPanelClose" title="Close (Esc)" aria-label="Close">✕</button></div>
      <input type="search" id="wfSearch" placeholder="Search steps…" aria-label="Search steps">
      <div id="wfItems" class="wf-items"></div>`;
    $('#wfPanelClose').onclick = () => { panel = null; renderPanel(); };
    const draw = () => {
      const q = $('#wfSearch').value.trim().toLowerCase();
      const hit = (s) => !q || s.toLowerCase().includes(q);
      const row = (key, icon, color, name, desc) => (hit(`${name} ${desc}`) ? `<button type="button" class="wf-item" data-pick="${esc(key)}" draggable="true" data-drag="${esc(key)}"><span class="wf-tile" style="--t:${color}" aria-hidden="true">${esc(icon)}</span><span class="wf-row-t"><b>${esc(name)}</b><small>${esc(desc)}</small></span></button>` : '');
      const builtRows = teamAgents().map((a) => row(`agent:${a.id}`, a.icon || '🤝', FW_COLOR, a.name, `${confText(a.slug)}${a.model ? `${a.model} · ` : ''}${String(a.description || '').replace(/^[^—]*—\s*/, '')}`)).join('');
      const mine = customAgents().map((a) => row(`agent:${a.id}`, a.icon || '🤖', hashColor(a.id), a.name, firstLine(a.instructions))).join('');
      const fwRows = '';
      const flow = row('approval', '⏸', '#1b96ff', 'Approval (pause for my OK)', 'Waits until you click Continue')
        + row('decision', '🔀', DECISION_COLOR, 'Decision', 'A fresh session (Haiku by default) reads the inputs and picks the branch(es): every output has a condition');
      const deps = targets().map((t) => row(`deploy:${t.id}`, t.icon || '🚀', DEPLOY_COLOR, `Deploy: ${t.name}`, `${t.typeLabel || t.type}${t.ready ? '' : ' · secret missing'}`)).join('');
      const depNew = !q || hit('deploy new deployment ftp github actions') ? `<a class="wf-item create" href="#/deployments"><span class="wf-tile" aria-hidden="true">🚀</span><span class="wf-row-t"><b>${targets().length ? 'New deployment…' : 'Add a deployment'}</b><small>${targets().length ? 'FTP, SFTP, GitHub Actions, GitLab, Azure, Jenkins, Vercel…' : 'No deployments yet: create FTP, GitHub Actions, Vercel… first'}</small></span></a>` : '';
      $('#wfItems').innerHTML = `${builtRows ? `<div class="wf-sec">Agents</div>${builtRows}` : ''}
        <div class="wf-sec">My agents</div>${mine}${!q || hit('create new agent') ? '<button type="button" class="wf-item create" data-pick="new"><span class="wf-tile" aria-hidden="true">+</span><span class="wf-row-t"><b>Create a new agent</b><small>Describe what it should do in plain words</small></span></button>' : ''}
        ${fwRows ? `<div class="wf-sec">Framework agents</div>${fwRows}` : ''}
        ${flow ? `<div class="wf-sec">Flow</div>${flow}` : ''}
        ${deps || depNew ? `<div class="wf-sec">🚀 Deploy</div>${deps}${depNew}` : ''}`;
      for (const b of $$('#wfItems [data-pick]')) b.onclick = () => {
        const k = b.dataset.pick;
        if (k === 'new') { addAfterAgentSave = { from: panel?.from || null }; openAgentDialog(null); return; }
        const fields = fieldsOf(k);
        if (fields) addNode(fields, panel.from);
      };
      bindDragSources($('#wfItems'));
    };
    $('#wfSearch').oninput = draw;
    draw();
  }

  function onKey(e) {
    if (!onPage || $('#view-workflows').classList.contains('hidden') || document.querySelector('dialog[open]')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); if (dirty()) save(); return; }
    const typing = e.target.closest?.('input, textarea, select, [contenteditable]');
    if (e.key === 'Escape' && panel) { panel = null; renderPanel(); return; }
    if (typing || !sel) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      if (sel.kind === 'edge') removeEdge(sel.id); else removeNode(sel.id);
    }
  }

  // ---------- save / delete / run ----------
  async function save() {
    draft.name = String(draft.name || '').trim();
    const err = validate();
    if (err) { toast(err, true); return false; }
    const body = { ...JSON.parse(toJson(draft)), projectId: projectId() };
    $('#wfSave').disabled = true;
    try {
      const res = draft.id ? await api(`/api/workflows/${encodeURIComponent(draft.id)}`, { method: 'PUT', body: JSON.stringify(body) }) : await post('/api/workflows', body);
      const createdId = res.createdId;
      delete res.createdId;
      state.cfg = res;
      if (!draft.id) draft.id = createdId;
      savedJson = toJson(draft);
      try { LS.set('cc.workflow', draft.id); } catch { /* ignore */ }
      $('#wfDelete').classList.remove('hidden');
      renderSide(); markDirty(); syncPickers();
      toast(`Workflow saved in ${project()?.name || 'the project'} · ${new Date().toLocaleString()}`);
      return true;
    } catch (e) { fail(e); markDirty(); return false; }
  }
  async function removeWorkflow() {
    if (!draft?.id || !confirm(`Delete the workflow "${draft.name}"? Chats that already ran keep their history.`)) return;
    try {
      state.cfg = await api(`/api/workflows/${encodeURIComponent(draft.id)}`, { method: 'DELETE' });
      savedJson = toJson(draft); // nothing to guard any more
      loadDraft(workflows()[0] || null);
      renderAll(true);
      syncPickers();
      toast('Workflow deleted');
    } catch (e) { fail(e); }
  }
  async function runWorkflow() {
    if (dirty() || !draft.id) {
      if (!confirm('Save this workflow and start a story with it?')) return;
      if (!(await save())) return;
    }
    const id = draft.id;
    location.hash = '#/new';
    setTimeout(() => {
      const mode = $('#modeSelect');
      if (mode) { mode.value = 'flow'; mode.dispatchEvent(new Event('change', { bubbles: true })); }
      syncPickers();
      const pick = $('#storyForm [data-flow=workflow]');
      if (pick && [...pick.options].some((o) => o.value === id)) { pick.value = id; pick.dispatchEvent(new Event('change', { bubbles: true })); }
      else toast('Choose this workflow under "Agent team" in the story form');
      $('#storyForm textarea')?.focus();
    }, 60);
  }

  /** "📁 Project" badge of an agent that belongs to one project. */
  const projectBadge = (a) => {
    const p = a.projectId && (cfg().projects || []).find((x) => x.id === a.projectId);
    return p ? `<span class="wf-badge proj" title="Only runs in ${esc(p.name)}">📁 ${esc(p.name)}</span>` : '';
  };

  // ---------- agent dialog ----------
  function bindAgentDialog() {
    const dlg = $('#agentDialog');
    $('#adTemplates').innerHTML = '<span class="muted">Start from:</span>' + AGENT_TEMPLATES.map((t, i) => `<button type="button" class="wf-chip" data-atpl="${i}">${esc(t.icon)} ${esc(t.name)}</button>`).join('');
    for (const b of $$('#adTemplates [data-atpl]')) b.onclick = () => {
      const t = AGENT_TEMPLATES[b.dataset.atpl];
      $('#adName').value = t.name; $('#adIcon').value = t.icon; $('#adInstructions').value = t.instructions;
      $('#adCanEdit').checked = t.canEdit; $('#adCheck').checked = t.check; count();
      for (const k of ['icon', 'canEdit', 'check', 'model', 'instructions', 'desc', 'run']) touched.add(k); // a chosen starting point wins over the name guess
      // Fill the questions too (what it passes on, who fixes), as if this agent already existed.
      if (projectId() && !editingAgent) renderRunForm({ description: t.description, run: { ...RUN_DEFAULTS(), handoff: { fields: t.fields, ticketSummary: true } } }, true);
      for (const b2 of $$('#adTemplates [data-atpl]')) b2.classList.toggle('on', b2 === b);
    };
    $('#adEmojis').innerHTML = EMOJIS.map((e) => `<button type="button" class="ad-emoji" data-emoji="${e}" aria-label="Use ${e}">${e}</button>`).join('');
    for (const b of $$('#adEmojis [data-emoji]')) b.onclick = () => { $('#adIcon').value = b.dataset.emoji; touched.add('icon'); };
    // What the user changed by hand in a NEW agent: the name-based fill-in never overwrites those fields.
    const markTouched = (e) => {
      const id = e.target?.id || '';
      const map = { adIcon: 'icon', adCanEdit: 'canEdit', adCheck: 'check', adModel: 'model', adInstructions: 'instructions', adDesc: 'desc' };
      if (map[id]) touched.add(map[id]);
      else if (e.target?.closest?.('#adRunWrap')) touched.add('run');
      if (e.target?.closest?.('#adFields, #adNewField')) hoByHand = true;
    };
    $('#adInstructions').addEventListener('blur', () => { autoHandoff(); });
    $('#agentForm').addEventListener('input', markTouched);
    $('#agentForm').addEventListener('change', markTouched);
    $('#agentForm').addEventListener('click', (e) => {
      if (e.target.closest?.('#adRunWrap [data-delf], #adAddFieldQuick, #adRunWrap [data-preset]')) touched.add('run');
      if (e.target.closest?.('#adRunWrap [data-delf], #adAddFieldQuick')) hoByHand = true;
    });
    const count = () => { $('#adCount').textContent = `${$('#adInstructions').value.length.toLocaleString()} / ${(editingAgent?.team ? AD_LIMIT.team : AD_LIMIT.custom).toLocaleString()} characters`; };
    $('#adInstructions').oninput = count;
    $('#adCancel').onclick = () => dlg.close();
    dlg.addEventListener('close', () => { addAfterAgentSave = null; });
    $('#agentForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = { name: $('#adName').value.trim(), icon: $('#adIcon').value.trim() || '🤖', instructions: $('#adInstructions').value.trim(), canEdit: $('#adCanEdit').checked, check: $('#adCheck').checked, model: $('#adModel').value,
        skills: $$('#adSkills [data-skill]').filter((c) => c.checked).map((c) => c.dataset.skill), projectId: $('#adProject').value || null };
      if (!body.name || !body.instructions) { toast('Give the agent a name and instructions', true); return; }
      $('#adSave').disabled = true;
      // Project agents (<repo>/.claude/agents/<slug>.md): edit, or create a new one in the picked project.
      if (editingAgent?.team || (!editingAgent && projectId())) {
        const q = projectId() ? `?project=${encodeURIComponent(projectId())}` : '';
        const teamBody = { instructions: body.instructions, model: body.model, icon: body.icon, canEdit: body.canEdit, check: body.check, description: $('#adDesc')?.value || '', run: collectRun() };
        try {
          const res = editingAgent
            ? await api(`/api/team-agents/${encodeURIComponent(editingAgent.slug)}${q}`, { method: 'PUT', body: JSON.stringify(teamBody) })
            : await post(`/api/team-agents${q}`, { ...teamBody, name: body.name });
          const createdId = res.createdId;
          delete res.createdId;
          state.cfg = res;
          syncPickers();
          const target = addAfterAgentSave;
          dlg.close();
          toast(editingAgent ? `${editingAgent.name} saved in ${project()?.name || 'the framework'}: ${editingAgent.file}` : `Agent "${body.name}" created in ${project()?.name}: .claude/agents`);
          if (target && createdId && draft) addNode({ type: 'agent', agent: createdId }, target.from);
          else refresh();
          window.dispatchEvent(new CustomEvent('cc:agents-changed'));
        } catch (err) { fail(err); } finally { $('#adSave').disabled = false; }
        return;
      }
      try {
        const res = editingAgent ? await api(`/api/agents/${encodeURIComponent(editingAgent.id)}`, { method: 'PUT', body: JSON.stringify(body) }) : await post('/api/agents', body);
        const createdId = res.createdId;
        delete res.createdId;
        state.cfg = res;
        syncPickers();
        const target = addAfterAgentSave;
        dlg.close();
        toast(editingAgent ? 'Agent saved' : `Agent "${body.name}" created`);
        if (target && createdId && draft) addNode({ type: 'agent', agent: createdId }, target.from);
        else refresh();
      } catch (err) { fail(err); } finally { $('#adSave').disabled = false; }
    });
    $('#adDelete').onclick = async () => {
      if (!editingAgent || !confirm(`Delete the agent "${editingAgent.name}"?${editingAgent.team ? ` Its file ${editingAgent.file} is removed from the project.` : ''}`)) return;
      try {
        state.cfg = editingAgent.team
          ? await api(`/api/team-agents/${encodeURIComponent(editingAgent.slug)}?project=${encodeURIComponent(projectId() || '')}`, { method: 'DELETE' })
          : await api(`/api/agents/${encodeURIComponent(editingAgent.id)}`, { method: 'DELETE' });
        dlg.close(); toast('Agent deleted'); refresh(); window.dispatchEvent(new CustomEvent('cc:agents-changed'));
      } catch (err) { fail(err); }
    };
  }
  // ---------- run options of a project agent: simple questions first, everything technical under "More settings" ----------
  // Every value comes prefilled (from what was saved, or from the agent's own instructions), so nothing has to be typed.
  const TOOL_PRESETS = { allow: ['Bash(npm test:*)', 'Bash(npx jest:*)', 'Bash(npm run lint:*)', 'Bash(dotnet test:*)', 'WebFetch'], deny: ['Bash(git push:*)', 'Bash(git commit:*)', 'Bash(rm:*)', 'WebFetch', 'WebSearch'] };
  const TYPE_LABEL = { text: 'Text', list: 'List', number: 'Number', boolean: 'Yes / No', object: 'Details' };
  /** work_item_id → "Work item ID" */
  const plainName = (n) => String(n || '').replace(/_/g, ' ').replace(/\b(id|pr|qa|ui|api|url|uat|ci)\b/gi, (w) => w.toUpperCase()).replace(/^./, (c) => c.toUpperCase());
  /** "QualityScout — Executes manual tests…" → "Executes manual tests…" (the name is shown already). */
  const plainDesc = (a) => {
    const d = String(a?.description || '').trim();
    const n = String(a?.name || '');
    return n && d.toLowerCase().startsWith(n.toLowerCase()) ? d.slice(n.length).replace(/^\s*[—–-]+\s*/, '') : d;
  };
  /** "Test results" → test_results */
  const fieldName = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'f_$1').slice(0, 40);

  function renderRunForm(a, isNew) {
    const wrap = $('#adRunWrap');
    const show = Boolean(a?.team || (isNew && projectId()));
    wrap.classList.toggle('hidden', !show);
    if (!show) { wrap.innerHTML = ''; return; }
    const r = JSON.parse(JSON.stringify({ ...RUN_DEFAULTS(), ...(a?.run || {}) }));
    const others = teamAgents().filter((x) => x.slug !== a?.slug);
    const editors = others.filter((x) => x.canEdit);
    if (isNew && !a?.run) r.handoff.fields = [{ name: 'summary', type: 'text', required: false, description: '' }, { name: 'next_steps', type: 'list', required: false, description: '' }];
    if (isNew && !r.check.fixAgent) r.check.fixAgent = editors.find((x) => x.slug === 'dev-orchestrator')?.slug || '';
    const statuses = [...new Set(Object.values(project()?.polling?.statusMap || {}).filter(Boolean).concat(['In Progress', 'Dev Complete', 'Test in Progress', 'In Review', 'Done']))];
    const chk = (id, on, label, tip = '') => `<label class="check" title="${esc(tip)}"><input type="checkbox" id="${id}"${on ? ' checked' : ''}> ${label}</label>`;
    const sw = (id, on, label, help) => `<label class="ad-q"><span class="sfb-switch"><input type="checkbox" id="${id}"${on ? ' checked' : ''}><span class="sfb-track" aria-hidden="true"></span></span><span><b>${label}</b><small>${help}</small></span></label>`;
    const prefilled = a?.team && !a?.runSaved && !isNew;
    wrap.innerHTML = `
      <div class="ad-simple">
        <label class="ad-q-text"><b>In one sentence, what does it do?</b>
          <input id="adDesc" maxlength="500" value="${esc(plainDesc(a))}" placeholder="e.g. Checks the change for bugs and sends it back when something is wrong"></label>
        ${sw('adTkClarify', r.ticket.clarify, 'Can ask a question on the ticket and wait for the answer', 'Use it for agents that read the ticket first, like TaskPilot.')}
        <div class="ad-q-block" id="adFixWrap"><b>Who fixes the problems it finds?</b>
          <select id="adFix"><option value="">The last agent before it that changes code</option>${editors.map((x) => `<option value="${esc(x.slug)}"${x.slug === r.check.fixAgent ? ' selected' : ''}>${esc(x.icon || '')} ${esc(x.name)}</option>`).join('')}</select></div>
        <div class="ad-q-block"><b>What it passes on to the next agents</b>
          <div class="ad-chips" id="adFieldChips"></div>
          <div class="ad-addrow"><input id="adNewField" maxlength="40" placeholder="Add something, e.g. Test results" aria-label="Add an item it passes on"><button type="button" class="ghost small" id="adAddFieldQuick">Add</button></div>
          <small class="muted">${prefilled ? 'Filled in from its instructions. ' : ''}Remove what it should not pass on, or add what the next agent needs. Filled in again from the instructions when you change them.</small>
          <div class="ad-ho-auto hidden" id="adHoAuto" aria-live="polite"></div></div>
        <div class="ad-q-block"><b>Whose work does it read?</b>
          <select id="adInHandoffs"><option value="all"${r.inputs.handoffs === 'all' ? ' selected' : ''}>Everything earlier agents handed over</option><option value="selected"${r.inputs.handoffs === 'selected' ? ' selected' : ''}>Only the agents I pick</option><option value="none"${r.inputs.handoffs === 'none' ? ' selected' : ''}>Nothing (it starts from the ticket)</option></select>
          <div class="ad-chips pick${r.inputs.handoffs === 'selected' ? '' : ' hidden'}" id="adInFrom">${others.map((x) => `<label class="ad-chip pick"><input type="checkbox" id="adFrom-${esc(x.slug)}"${r.inputs.from.includes(x.slug) ? ' checked' : ''}> ${esc(x.icon || '')} ${esc(x.name)}</label>`).join('') || '<span class="muted">No other agents in this project.</span>'}</div></div>
        <div class="ad-q-block"><b>Skills it uses</b>
          <div class="ad-chips" id="adSkillChips"></div>
          <select id="adSkillAdd" aria-label="Add a skill"><option value="">+ Add a skill…</option></select>
          <small class="muted">Know-how it must follow (from the Skills page or the project's .claude/skills). It reports how it applied each one with a confidence score.</small></div>
        <div class="ad-q-block"><b>Sub-agents</b> <small class="muted">helpers it hands parts of the work to, each with its own skills</small>
          <div id="adSubs" class="ad-subs"></div>
          <button type="button" class="ghost small" id="adAddSub">+ Add a sub-agent</button></div>
      </div>
      <details class="ad-run ad-more"><summary><b>More settings</b> <span class="muted">optional: ticket status, tools, limits</span></summary>
        <div class="ad-sub"><b>Ticket</b>
          <div class="ad-grid">${chk('adTkComment', r.ticket.comment, 'May post comments on the ticket')}${chk('adHoSummary', r.handoff.ticketSummary, 'Writes a short summary for the ticket comment')}</div>
          <div class="row"><label class="grow">Move the ticket to, when it starts <input id="adTkStart" list="adStatuses" maxlength="60" value="${esc(r.ticket.statusOnStart)}" placeholder="(no change)"></label>
          <label class="grow">…when it finishes <input id="adTkDone" list="adStatuses" maxlength="60" value="${esc(r.ticket.statusOnDone)}" placeholder="(no change)"></label></div>
          <datalist id="adStatuses">${statuses.map((s) => `<option value="${esc(s)}">`).join('')}</datalist></div>
        <div class="ad-sub"><b>What it gets besides the handoffs</b>
          <div class="ad-grid">${chk('adInStory', r.inputs.story, 'The ticket text')}${chk('adInDiscussion', r.inputs.discussion, 'The ticket comments')}${chk('adInContext', r.inputs.projectContext, 'A summary of the project')}${chk('adInChanged', r.inputs.changedFiles, 'The list of changed files (checking agents)')}</div></div>
        <div class="ad-sub"><b>Handoff details</b> <span class="muted">type and "must have" per item</span>
          <table class="ad-fields"><thead><tr><th>Item</th><th>Kind</th><th>Must have</th><th>Note</th><th></th></tr></thead><tbody id="adFields"></tbody></table></div>
        <div class="ad-sub"><b>Tools and limits</b>
          <label>Also allow (one per line) <textarea id="adAllow" rows="2" placeholder="Bash(npm test:*)">${esc(r.tools.allow.join('\n'))}</textarea></label>
          <div class="ad-presets" data-for="adAllow">${TOOL_PRESETS.allow.map((t) => `<button type="button" class="wf-chip" data-preset="${esc(t)}">+ ${esc(t)}</button>`).join('')}</div>
          <label>Block (one per line) <textarea id="adDeny" rows="2" placeholder="Bash(git push:*)">${esc(r.tools.deny.join('\n'))}</textarea></label>
          <div class="ad-presets" data-for="adDeny">${TOOL_PRESETS.deny.map((t) => `<button type="button" class="wf-chip" data-preset="${esc(t)}">+ ${esc(t)}</button>`).join('')}</div>
          <div class="row"><label class="grow">Effort <select id="adEffort">${[['', 'Normal'], ['low', 'Low (faster, cheaper)'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'Very high'], ['max', 'Maximum']].map(([v, l]) => `<option value="${v}"${v === r.limits.effort ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
          <label class="grow">Max turns <input type="number" id="adMaxTurns" min="0" max="500" value="${Number(r.limits.maxTurns) || 0}" title="0 = no limit"></label>
          <label class="grow">Screenshots <select id="adShots">${[['auto', 'Automatic'], ['on', 'Always'], ['off', 'Never']].map(([v, l]) => `<option value="${v}"${v === r.screenshots ? ' selected' : ''}>${l}</option>`).join('')}</select></label></div>
          ${chk('adMemory', r.memory, 'Remembers lessons for this project')}
          <label class="grow">Warn when a skill's confidence is below <input type="number" id="adMinConf" min="0" max="100" value="${Number(r.skillCheck?.minConfidence ?? 70)}" style="width:80px"> %</label>
          <p class="hint">Production orgs, merges and force-pushes stay blocked by the server whatever you allow.</p></div>
        ${a?.adapter ? `<div class="ad-sub"><b>Rules the server adds</b> <span class="muted">read-only</span><pre class="ad-adapter">${esc(a.adapter)}</pre></div>` : ''}
      </details>`;
    const rows = r.handoff.fields.map((f) => ({ ...f }));
    const drawFields = () => {
      $('#adFieldChips').innerHTML = rows.map((f, i) => `<span class="ad-chip" title="${esc(`${TYPE_LABEL[f.type] || f.type}${f.required ? ' · must have' : ''}${f.description ? ` · ${f.description}` : ''}`)}">${esc(plainName(f.name))}${f.required ? ' <b aria-label="must have">*</b>' : ''}<button type="button" data-delf="${i}" aria-label="Remove ${esc(plainName(f.name))}">✕</button></span>`).join('')
        || '<span class="muted">Nothing listed: it passes on what its instructions describe.</span>';
      $('#adFields').innerHTML = rows.map((f, i) => `<tr><td><input data-f="name" data-i="${i}" value="${esc(plainName(f.name))}" maxlength="40" aria-label="Item"></td>
        <td><select data-f="type" data-i="${i}" aria-label="Kind">${Object.entries(TYPE_LABEL).map(([t, l]) => `<option value="${t}"${t === f.type ? ' selected' : ''}>${l}</option>`).join('')}</select></td>
        <td><input type="checkbox" data-f="required" data-i="${i}"${f.required ? ' checked' : ''} aria-label="Must have"></td>
        <td><input data-f="description" data-i="${i}" value="${esc(f.description || '')}" maxlength="200" placeholder="optional" aria-label="Note"></td>
        <td><button type="button" class="icon-btn" data-delf="${i}" aria-label="Remove">✕</button></td></tr>`).join('') || '<tr><td colspan="5" class="muted">Nothing listed.</td></tr>';
      for (const el of $$('#adFields [data-f]')) el.onchange = () => { const f = rows[el.dataset.i]; f[el.dataset.f] = el.type === 'checkbox' ? el.checked : el.dataset.f === 'name' ? fieldName(el.value) : el.value; drawFields(); };
      for (const b of $$('#adRunWrap [data-delf]')) b.onclick = () => { rows.splice(Number(b.dataset.delf), 1); drawFields(); };
    };
    drawFields();
    handoffCtl = { get: () => rows.map((f) => ({ ...f })), set: (fields) => { rows.splice(0, rows.length, ...fields.map((f) => ({ ...f }))); drawFields(); } };
    const mySkills = [...(r.skills || [])];
    const subs = (r.subagents || []).map((x) => ({ ...x, skills: [...(x.skills || [])] }));
    const skillName = (ref) => (skillCat.list.find((k) => k.ref === ref)?.name) || ref.replace(/^repo:/, '');
    const options = (exclude) => skillCat.list.filter((k) => !exclude.includes(k.ref)).map((k) => `<option value="${esc(k.ref)}">${esc(k.name)} · ${esc({ library: 'Skills page', framework: 'framework', project: 'project', token: 'built-in' }[k.source] || k.source)}</option>`).join('');
    const chipList = (refs, attr) => refs.map((ref, i) => `<span class="ad-chip" title="${esc(skillCat.list.find((k) => k.ref === ref)?.description || '')}">🧠 ${esc(skillName(ref))}<button type="button" ${attr}="${i}" aria-label="Remove ${esc(skillName(ref))}">✕</button></span>`).join('');
    const drawSkills = () => {
      $('#adSkillChips').innerHTML = chipList(mySkills, 'data-delsk') || '<span class="muted">No extra skills.</span>';
      $('#adSkillAdd').innerHTML = `<option value="">${skillCat.list.length ? '+ Add a skill…' : (skillCat.loading ? 'Loading skills…' : 'No skills yet: add some on the Skills page')}</option>${options(mySkills)}`;
      for (const b of $$('#adSkillChips [data-delsk]')) b.onclick = () => { mySkills.splice(Number(b.dataset.delsk), 1); drawSkills(); };
      $('#adSubs').innerHTML = subs.map((x, i) => `<div class="ad-sub-card" data-sub="${i}">
          <div class="row"><input data-sf="name" value="${esc(x.name)}" maxlength="40" placeholder="Name, e.g. API developer" aria-label="Sub-agent name">
            <select data-sf="model" aria-label="Model"><option value="">Same model</option>${(cfg().models || []).map((m) => `<option value="${esc(m.id)}"${m.id === x.model ? ' selected' : ''}>${esc(m.label)}</option>`).join('')}</select>
            <button type="button" class="icon-btn" data-delsub="${i}" aria-label="Remove sub-agent">✕</button></div>
          <input data-sf="description" value="${esc(x.description)}" maxlength="300" placeholder="What it does, e.g. writes and fixes API controllers and their tests" aria-label="What it does">
          <div class="ad-chips">${chipList(x.skills, `data-delsubsk-${i}`) || '<span class="muted">No skills yet.</span>'}</div>
          <select data-subadd="${i}" aria-label="Add a skill to this sub-agent"><option value="">+ Add a skill…</option>${options(x.skills)}</select></div>`).join('');
      for (const card of $$('#adSubs [data-sub]')) {
        const i = Number(card.dataset.sub);
        for (const el of $$('[data-sf]', card)) el.onchange = el.oninput = () => { subs[i][el.dataset.sf] = el.value; };
        for (const b of $$(`[data-delsubsk-${i}]`, card)) b.onclick = () => { subs[i].skills.splice(Number(b.getAttribute(`data-delsubsk-${i}`)), 1); drawSkills(); };
        $(`[data-subadd="${i}"]`, card).onchange = (e) => { if (e.target.value) { subs[i].skills.push(e.target.value); drawSkills(); } };
        $(`[data-delsub="${i}"]`, card).onclick = () => { subs.splice(i, 1); drawSkills(); };
      }
    };
    $('#adSkillAdd').onchange = (e) => { if (e.target.value) { mySkills.push(e.target.value); drawSkills(); } };
    $('#adAddSub').onclick = () => { subs.push({ name: '', description: '', skills: [], model: '' }); drawSkills(); $$('#adSubs [data-sf="name"]').at(-1)?.focus(); };
    drawSkills();
    loadSkillCat().then(() => { if ($('#adSkillChips')) drawSkills(); });
    const addQuick = () => {
      const n = fieldName($('#adNewField').value);
      if (!n) return;
      if (!rows.some((f) => f.name === n)) rows.push({ name: n, type: 'text', required: false, description: '' });
      $('#adNewField').value = ''; drawFields();
    };
    $('#adAddFieldQuick').onclick = addQuick;
    $('#adNewField').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); addQuick(); } };
    $('#adInHandoffs').onchange = (e) => $('#adInFrom').classList.toggle('hidden', e.target.value !== 'selected');
    for (const b of $$('#adRunWrap [data-preset]')) b.onclick = () => { const t = $(`#${b.closest('[data-for]').dataset.for}`); const lines = t.value.split('\n').map((x) => x.trim()).filter(Boolean); if (!lines.includes(b.dataset.preset)) t.value = [...lines, b.dataset.preset].join('\n'); };
    const syncCheck = () => $('#adFixWrap').classList.toggle('hidden', !$('#adCheck').checked);
    $('#adCheck').onchange = syncCheck; syncCheck();
    collectRun = () => ({
      inputs: { story: $('#adInStory').checked, discussion: $('#adInDiscussion').checked, projectContext: $('#adInContext').checked, changedFiles: $('#adInChanged').checked,
        handoffs: $('#adInHandoffs').value, from: others.filter((x) => $(`#adFrom-${CSS.escape(x.slug)}`)?.checked).map((x) => x.slug) },
      handoff: { fields: rows.filter((f) => f.name), ticketSummary: $('#adHoSummary').checked },
      ticket: { comment: $('#adTkComment').checked, clarify: $('#adTkClarify').checked, statusOnStart: $('#adTkStart').value.trim(), statusOnDone: $('#adTkDone').value.trim() },
      check: { fixAgent: $('#adFix').value }, tools: { allow: $('#adAllow').value.split('\n').map((x) => x.trim()).filter(Boolean), deny: $('#adDeny').value.split('\n').map((x) => x.trim()).filter(Boolean) },
      limits: { effort: $('#adEffort').value, maxTurns: Number($('#adMaxTurns').value) || 0 }, screenshots: $('#adShots').value, memory: $('#adMemory').checked,
      skills: mySkills, subagents: subs.filter((x) => String(x.name || '').trim()), skillCheck: { minConfidence: Math.max(0, Math.min(100, Number($('#adMinConf').value) || 0)) },
    });
  }
  let collectRun = () => undefined;
  // ---------- handoff details from the instructions: when the instructions box loses focus, Haiku proposes them ----------
  let handoffCtl = null;   // { get, set } of the handoff rows in the open run form
  let hoByHand = false;    // the user changed the handoff items: new suggestions are only added, nothing is removed
  let hoSeq = 0, hoLast = '', instrAtOpen = '', dialogSeq = 0;
  async function autoHandoff() {
    if (!handoffCtl || $('#adRunWrap').classList.contains('hidden')) return;
    const text = $('#adInstructions').value.trim();
    if (text.length < 30 || text === hoLast || text === instrAtOpen) return; // nothing new to read
    hoLast = text;
    const seq = ++hoSeq, dseq = dialogSeq;
    const box = $('#adHoAuto');
    box.classList.remove('hidden', 'ok');
    box.innerHTML = '<span class="spinner small" aria-hidden="true"></span> Reading the instructions to fill in the handoff details…';
    let r;
    try { r = await post('/api/agents/handoff', { instructions: text, name: $('#adName').value.trim(), projectId: projectId() }); }
    catch (e) { r = { ok: false, note: e.message }; }
    if (seq !== hoSeq || dseq !== dialogSeq || !$('#agentDialog').open || !handoffCtl) return; // typed again, or another agent opened
    const el = $('#adHoAuto');
    if (!el) return;
    if (!r.ok) { el.textContent = `Couldn't fill in the handoff details (${r.note || 'no answer'}). Add them by hand below.`; hoLast = ''; return; }
    const before = handoffCtl.get();
    const have = new Set(before.map((f) => f.name));
    const next = hoByHand ? [...before, ...r.fields.filter((f) => !have.has(f.name))] : r.fields;
    const added = next.filter((f) => !have.has(f.name)).map((f) => plainName(f.name));
    handoffCtl.set(next);
    touched.add('run'); // a later name-based draft must not replace these
    el.classList.add('ok');
    el.innerHTML = `✨ ${hoByHand ? (added.length ? `Added from the instructions: <b>${esc(added.join(', '))}</b> (your items are kept).` : 'The instructions add nothing new to your items.')
      : `Handoff details filled in from the instructions: <b>${esc(next.map((f) => plainName(f.name)).join(', '))}</b>.`} Kinds, "must have" and notes are under More settings → Handoff details. <button type="button" class="linkish" id="adHoUndo">Undo</button>`;
    $('#adFieldChips')?.classList.remove('flash'); void $('#adFieldChips')?.offsetWidth; $('#adFieldChips')?.classList.add('flash');
    $('#adHoUndo').onclick = () => { handoffCtl?.set(before); el.textContent = 'Handoff details put back as they were.'; el.classList.remove('ok'); };
  }
  /** The skills this project's agents can use (Skills page + the project's .claude/skills), loaded once per project. */
  const skillCat = { pid: null, list: [], loading: false };
  async function loadSkillCat() {
    const pid = projectId();
    if (!pid || (skillCat.pid === pid && skillCat.list.length)) return;
    skillCat.loading = true;
    try { skillCat.list = (await api(`/api/agent-skills?project=${encodeURIComponent(pid)}`)).skills || []; skillCat.pid = pid; } catch { skillCat.list = []; }
    skillCat.loading = false;
  }

  // ---------- new agent: fill in the rest from its name ----------
  // 1. At once, a guess from words in the name (review, test, docs, plan …). 2. When typing pauses, Haiku drafts the
  // description, instructions, switches, what it passes on, icon and model. Fields the user changed are never replaced.
  const touched = new Set();
  const NAME_HINTS = [
    [/review|audit|lint|inspect|quality gate/i, { icon: '🔍', canEdit: false, check: true, model: 'sonnet', fields: ['summary', 'findings:list'], what: 'Reviews the change and sends real problems back' }],
    [/secur|vulnerab|pen ?test/i, { icon: '🛡', canEdit: false, check: true, model: 'sonnet', fields: ['summary', 'findings:list'], what: 'Checks the change for security problems' }],
    [/access|a11y|wcag/i, { icon: '♿', canEdit: false, check: true, model: 'sonnet', fields: ['summary', 'findings:list'], what: 'Checks the changed screens for accessibility problems' }],
    [/perf|speed|load/i, { icon: '⚡', canEdit: false, check: true, model: 'sonnet', fields: ['summary', 'findings:list'], what: 'Looks for slow code in the change' }],
    [/test|qa\b|quality|verif/i, { icon: '🧪', canEdit: true, check: true, model: 'sonnet', fields: ['test_summary', 'defects:list'], what: 'Tests the change and reports defects' }],
    [/doc|readme|guide|manual|writer|notes|changelog|release/i, { icon: '📝', canEdit: true, check: false, model: 'haiku', fields: ['summary', 'files_updated:list'], what: 'Updates the documentation for the change' }],
    [/plan|architect|design|analy|ba\b|requirement/i, { icon: '🧭', canEdit: false, check: false, model: 'sonnet', fields: ['summary', 'plan:list', 'open_questions:list'], what: 'Plans the work before anything is built' }],
    [/ticket|triage|intake|story/i, { icon: '📨', canEdit: false, check: false, model: 'haiku', fields: ['summary', 'open_questions:list'], what: 'Reads the ticket and prepares it for the team', clarify: true }],
    [/migrat|database|schema|data/i, { icon: '🗄', canEdit: false, check: true, model: 'sonnet', fields: ['summary', 'findings:list'], what: 'Checks database changes are safe' }],
    [/translat|locali|i18n/i, { icon: '🌐', canEdit: true, check: false, model: 'haiku', fields: ['summary', 'files_updated:list'], what: 'Translates the texts of the change' }],
    [/deploy|release|ship/i, { icon: '🚀', canEdit: false, check: false, model: 'haiku', fields: ['summary', 'deploy_status'], what: 'Prepares and checks the release' }],
    [/develop|build|code|fix|implement|engineer/i, { icon: '🛠', canEdit: true, check: false, model: 'sonnet', fields: ['summary', 'files_changed:list'], what: 'Builds the change described in the ticket' }],
  ];
  const toFields = (list) => list.map((x) => { const [name, type] = x.split(':'); return { name, type: type || 'text', required: false, description: '' }; });
  function guessFromName(name) {
    const hit = NAME_HINTS.find(([re]) => re.test(name));
    if (!hit) return null;
    const g = hit[1];
    return { icon: g.icon, canEdit: g.canEdit, check: g.check, model: g.model, askOnTicket: Boolean(g.clarify), fields: toFields(g.fields), description: `${g.what}.`,
      instructions: `You are the ${name} agent.\n${g.what} for the ticket below.\n- Stay within what the ticket asks.\n- Never put secrets or personal data in your output.\n- Say clearly what you could not do and why.${g.check ? '\n- List each problem with the file and a concrete fix.\n- End with VERDICT: APPROVED or VERDICT: CHANGES_REQUESTED.' : ''}` };
  }
  /** Put a draft into every field the user has not changed. */
  function applyDraft(d) {
    if (!d || editingAgent) return;
    if (!touched.has('icon') && d.icon) $('#adIcon').value = d.icon;
    if (!touched.has('canEdit')) $('#adCanEdit').checked = Boolean(d.canEdit);
    if (!touched.has('check')) $('#adCheck').checked = Boolean(d.check);
    if (!touched.has('model') && d.model && [...$('#adModel').options].some((o) => o.value === d.model)) { $('#adModel').value = d.model; $('#adModel').dispatchEvent(new Event('change')); touched.delete('model'); }
    if (!touched.has('instructions') && d.instructions) { $('#adInstructions').value = d.instructions; $('#adInstructions').dispatchEvent(new Event('input')); touched.delete('instructions'); }
    if (projectId()) {
      const cur = collectRun() || RUN_DEFAULTS();
      const run = touched.has('run') ? cur : { ...cur, handoff: { ...cur.handoff, fields: d.fields?.length ? d.fields : cur.handoff.fields }, ticket: { ...cur.ticket, clarify: Boolean(d.askOnTicket) } };
      const desc = touched.has('desc') ? $('#adDesc')?.value || '' : d.description || '';
      renderRunForm({ description: desc, run }, true);
    }
  }
  let draftTimer = null, draftSeq = 0;
  function setupNameDraft(isNew) {
    touched.clear();
    clearTimeout(draftTimer);
    draftSeq++;
    const status = $('#adIntro');
    $('#adName').oninput = !isNew ? null : () => {
      const name = $('#adName').value.trim();
      clearTimeout(draftTimer);
      if (name.length < 3) return;
      applyDraft(guessFromName(name)); // instant
      const seq = ++draftSeq;
      draftTimer = setTimeout(async () => {
        status.innerHTML = '<span class="spinner small" aria-hidden="true"></span> Filling in the rest from the name…';
        try {
          const r = await post('/api/agents/draft', { name, projectId: projectId() });
          if (seq !== draftSeq || $('#adName').value.trim() !== name) return; // the name changed meanwhile
          if (r.ok) { applyDraft(r.draft); status.textContent = `✨ Filled in from the name "${name}". Change anything you like; your own changes are kept.`; }
          else status.textContent = `Filled in a first guess from the name. (${r.note || 'no draft'})`;
        } catch { if (seq === draftSeq) status.textContent = 'Filled in a first guess from the name. Change anything you like.'; }
      }, 900);
    };
  }

  function openAgentDialog(a) {
    if (!built) build();
    editingAgent = a || null;
    const team = Boolean(a?.team);
    const projAgent = team || (!a && Boolean(projectId())); // new agents are created in the project's .claude/agents
    $('#adTitle').textContent = team ? `${a.name} · ${project()?.name || 'framework template'}` : a ? `Edit agent: ${a.name}` : `New agent in ${project()?.name || 'the app'}`;
    $('#adName').value = a?.name || '';
    $('#adName').readOnly = team;
    $('#adIcon').value = a?.icon || '';
    $('#adInstructions').value = team ? (a.body || '') : (a?.instructions || '');
    $('#adInstructions').maxLength = projAgent ? AD_LIMIT.team : AD_LIMIT.custom;
    $('#adInstrHint').firstChild.textContent = team
      ? `Complete instructions, saved to ${a.project ? `${project()?.repoPath || ''}\\${a.file.replace(/\//g, '\\')}` : `ai-framework/${a.file} (the first save copies the team into this project's .claude/agents)`}. Only this project uses it. The server adds the run-time rules shown under "Rules the server adds". `
      : projAgent ? `Saved as ${project()?.repoPath || ''}\\.claude\\agents\\<name>.md (this project only). ` : 'Claude gets these instructions plus the story and what earlier agents handed over. ';
    for (const el of [$('#adProject').closest('label'), $('.ad-skills-wrap')]) if (el) el.classList.toggle('hidden', projAgent);
    $('#adTemplates').classList.toggle('hidden', team);
    $('#adCanEdit').checked = Boolean(a?.canEdit);
    $('#adCheck').checked = Boolean(a?.check);
    $('#adDelete').classList.toggle('hidden', !a || (team && !a.project));
    renderRunForm(a, !a);
    setupNameDraft(!a);
    dialogSeq++; hoSeq++; hoLast = ''; hoByHand = false; instrAtOpen = $('#adInstructions').value.trim();
    // Long instructions stay folded for existing agents (open to read or change); a new agent starts with them open.
    $('#adInstrBox').open = !a || !team;
    $('#adInstrSum').textContent = a ? `${$('#adInstructions').value.length.toLocaleString()} characters · open to read or change` : 'what should it do? (plain words are fine)';
    $('#adIntro').textContent = a ? 'Everything is filled in already. Change only what you want; the rest can stay as it is.' : 'Pick a starting point below, or give it a name and say in plain words what it should do. Everything else is filled in for you.';
    $('#adEmojis').classList.toggle('hidden', team);
    // Available models: pick one for this agent, or keep the chat's / project's model.
    const models = cfg().models || [];
    const cur = a?.model || '';
    $('#adModel').innerHTML = '<option value="">Same as the chat (project default)</option>' +
      models.map((m) => `<option value="${esc(m.id)}" title="${esc(m.hint || '')}">${esc(MODEL_FRIENDLY(m))}</option>`).join('') +
      (cur && !models.some((m) => m.id === cur) ? `<option value="${esc(cur)}">${esc(cur)}</option>` : '');
    $('#adModel').value = cur;
    const modelHint = () => { const m = models.find((x) => x.id === $('#adModel').value); $('#adModelHint').textContent = m ? `${m.label}: ${m.hint}` : 'Haiku is fast and cheap, Sonnet is balanced, Opus is the most capable. “Same as the chat” uses the project’s model.'; };
    $('#adModel').onchange = modelHint;
    modelHint();
    const projs = cfg().projects || [];
    $('#adProject').innerHTML = '<option value="">All projects</option>' + projs.map((p) => `<option value="${esc(p.id)}">${esc(p.name)} only</option>`).join('');
    $('#adProject').value = a?.projectId && projs.some((p) => p.id === a.projectId) ? a.projectId : '';
    $('#adMemoryLink').href = a ? `#/memory?agent=${encodeURIComponent(a.id)}${a.projectId ? `&project=${encodeURIComponent(a.projectId)}` : ''}` : '#/memory';
    $('#adMemoryLink').onclick = (e) => { if (!confirm('Open the Memory page? Unsaved changes to this agent are lost.')) { e.preventDefault(); return; } $('#agentDialog').close(); };
    const mine = new Set(a?.skills || []);
    // Skills this agent may have: all-projects skills, plus its project's own. "Every agent" skills are always on.
    const drawSkills = () => {
      for (const c of $$('#adSkills [data-skill]')) { if (c.checked) mine.add(c.dataset.skill); else mine.delete(c.dataset.skill); }
      const pid = $('#adProject').value || null;
      const all = (cfg().skills || []).filter((k) => !k.projectId || k.projectId === pid);
      const pname = (id) => (cfg().projects || []).find((p) => p.id === id)?.name || '';
      $('#adSkills').innerHTML = all.length
        ? all.map((k) => k.everyAgent
          ? `<label class="ad-skill every" title="Every agent uses this skill (set on the Skills page)"><input type="checkbox" checked disabled><span aria-hidden="true">${esc(k.icon || '🧠')}</span> ${esc(k.name)} <span class="muted">· every agent</span></label>`
          : `<label class="ad-skill" title="${esc(k.description || '')}"><input type="checkbox" data-skill="${esc(k.id)}"${mine.has(k.id) ? ' checked' : ''}><span aria-hidden="true">${esc(k.icon || '🧠')}</span> ${esc(k.name)}${k.projectId ? ` <span class="muted">· ${esc(pname(k.projectId))}</span>` : ''}</label>`).join('')
        : '<p class="muted small">No skills yet. Create reusable know-how (coding rules, checklists) on the Skills page, then pick it here.</p>';
    };
    $('#adSkills').innerHTML = ''; // no checkboxes left from the agent opened before
    drawSkills();
    $('#adProject').onchange = drawSkills;
    $('#adManageSkills').onclick = (e) => {
      const changed = $('#adName').value.trim() !== (a?.name || '') || $('#adInstructions').value.trim() !== (a?.instructions || '');
      if (changed && !confirm('Leave this agent without saving?')) { e.preventDefault(); return; }
      $('#agentDialog').close();
    };
    $('#adCount').textContent = `${$('#adInstructions').value.length.toLocaleString()} / ${(a?.team ? AD_LIMIT.team : AD_LIMIT.custom).toLocaleString()} characters`;
    $('#agentDialog').showModal();
    $('#adName').focus();
  }

  /** Pick the project the dialog works in (used by the Agents page). */
  function setProject(pid) { if (pid && pid !== pickedProject) { pickedProject = pid; templates = null; skillCat.pid = null; skillCat.list = []; try { LS.set('cc.wfProject', pid); } catch { /* ignore */ } if (built && draft && !dirty()) { loadDraft(workflows()[0] || null); renderAll(true); } } }
  /** Open one workflow of a project in the editor (used by the project Overview). */
  function openWorkflow(pid, id) {
    if (built && draft && dirty() && !confirm(`Discard the unsaved changes of "${draft.name || 'this workflow'}"?`)) return false;
    setProject(pid);
    try { LS.set('cc.workflow', id || ''); } catch { /* storage off */ }
    if (built) { loadDraft(workflows().find((w) => w.id === id) || (id ? workflows()[0] : null) || null); renderAll(true); }
    return true;
  }
  window.Workflows = { render, refresh, openAgentDialog, setProject, openWorkflow, projectId: () => projectId() };
})();
