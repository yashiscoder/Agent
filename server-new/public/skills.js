/* Skills page: reusable know-how (like Claude Code's SKILL.md files) for your agents.
   A skill = name + icon + "when to use" + instructions, for all projects or one project. "Every agent uses it" gives it
   to every agent of a workflow chat (built-in ones too); otherwise assign it to agents here or in the agent dialog.
   Pick a project at the top to also see the skills in its repository (installed by project setup, or the project's
   own) and skills suggested for its tech stack.
   Uses app.js globals at call time: $, $$, esc, api, post, toast, fail, state, fmtAgo, LS, projects. */
(function () {
  'use strict';

  const MAX = 8000;
  const TEMPLATES = [
    { icon: '🧪', name: 'Unit tests', description: 'Whenever code is added or changed.', instructions: '- Add or update unit tests for every behaviour you add or change.\n- Use the test framework the project already uses; follow its file naming.\n- Cover the happy path, edge cases (empty, null, limits) and one failure case.\n- Run the tests and report the exact command and result.' },
    { icon: '🎨', name: 'Code style', description: 'Whenever writing or editing code.', instructions: '- Match the style of the surrounding code (naming, formatting, imports).\n- Small functions with clear names; no dead code or commented-out code.\n- Comments explain why, not what.\n- Run the project\'s linter/formatter if it has one and fix what it reports.' },
    { icon: '🔌', name: 'REST API design', description: 'When adding or changing HTTP endpoints.', instructions: '- Plural nouns for resources, HTTP verbs for actions.\n- Validate every input; return 400 with a clear message for bad input, 404 for missing, 409 for conflicts.\n- Never return secrets or internal ids that the caller cannot already see.\n- Document each new endpoint (method, path, body, responses).' },
    { icon: '♿', name: 'Accessibility', description: 'When building or changing UI.', instructions: '- Every control is reachable and usable with the keyboard; focus is visible.\n- Images and icon buttons have text alternatives (alt / aria-label).\n- Text contrast at least 4.5:1; never use colour as the only signal.\n- Form fields have labels; errors are announced and explain how to fix them.' },
    { icon: '🛡', name: 'Secure coding', description: 'For any change that touches input, auth, data or secrets.', instructions: '- Treat all input as untrusted: validate, and escape output (HTML, SQL, shell).\n- Use parameterised queries; never build SQL or shell commands from strings.\n- Never log or return secrets, tokens or personal data; mask them.\n- Keep authorisation checks on the server for every action.' },
    { icon: '📝', name: 'Release notes', description: 'At the end of a task.', instructions: 'Finish with a short "Release notes" section for non-developers:\n- What changed, in one or two sentences.\n- Anything users must do (migration, new setting).\n- Known limitations.' },
  ];
  const SOURCE = {
    token: { label: 'token optimizer', tip: 'Installed by project setup (or the Token button on Projects): keeps every task cheap in tokens.' },
    framework: { label: 'framework', tip: 'Installed by project setup from the AI framework.' },
    project: { label: "project's own", tip: 'Already in the repository; project setup kept it.' },
  };

  let built = false;
  let selId = null;   // a skill id, 'new', 'repo:<name>' or null
  let draft = null;   // { id, name, icon, description, instructions, projectId, everyAgent, agents:Set }
  let savedJson = '';
  let busy = false;
  let onPage = false;
  let query = '';
  let view = '';      // '' = all projects, or a project id
  let proj = null;    // GET /api/projects/:id/skills for `view`
  let projLoading = 0;
  let fw = null;      // GET /api/framework-skills: the AI framework's skills, read-only
  let fwLoading = false;
  /** A read-only selection: a skill in the project's repo ('repo:<name>') or an AI framework skill ('fw:<name>'). */
  const isReadOnly = (s) => Boolean(s) && (s.startsWith('repo:') || s.startsWith('fw:'));

  const cfg = () => state.cfg || {};
  const skills = () => cfg().skills || [];
  const agents = () => cfg().customAgents || [];
  const projName = (id) => projects().find((p) => p.id === id)?.name || 'a deleted project';
  const agentsWith = (id) => agents().filter((a) => (a.skills || []).includes(id)).map((a) => a.id);
  /** Agents that may have a skill: any agent for an all-projects skill; only that project's agents otherwise. */
  const agentsFor = (projectId) => agents().filter((a) => !projectId || a.projectId === projectId);
  const toJson = (d) => JSON.stringify({ n: d.name, i: d.icon, d: d.description, t: d.instructions, p: d.projectId || '', e: d.everyAgent, a: [...d.agents].sort() });
  const dirty = () => Boolean(draft) && toJson(draft) !== savedJson;
  const guard = () => !dirty() || confirm('This skill has unsaved changes. Discard them?');

  function loadDraft(k, fresh = false) {
    draft = { id: k?.id || null, name: k?.name || '', icon: k?.icon || '', description: k?.description || '', instructions: k?.instructions || '',
      projectId: k?.projectId ?? (fresh ? (view || null) : null), everyAgent: Boolean(k?.everyAgent), builtin: k?.builtin || '', agents: new Set(k?.id ? agentsWith(k.id) : []) };
    savedJson = k?.id ? toJson(draft) : '';
  }

  function build() {
    $('#view-skills').innerHTML = `
      <div class="page-head"><div><h1>Skills</h1></div>
        <div class="page-actions"><label class="sk-view">Project <select id="skView"></select></label>
        <button type="button" class="secondary" id="skImportBtn" title="Import a Claude Code SKILL.md file">Import SKILL.md</button><input type="file" id="skImport" accept=".md,text/markdown,text/plain" hidden>
        <button type="button" class="primary" id="skNew">+ New skill</button></div></div>
      <div class="dp-page sk-page">
        <aside class="dp-side"><div class="search-wrap sk-search"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><input id="skSearch" class="search" type="search" placeholder="Search skills"></div>
          <ul class="dp-list" id="skList"></ul></aside>
        <section class="dp-main card" id="skMain"></section>
      </div>`;
    $('#skNew').onclick = () => { if (guard()) { selId = 'new'; loadDraft(null, true); renderAll(); $('#skName')?.focus(); } };
    $('#skSearch').oninput = (e) => { query = e.target.value.trim().toLowerCase(); renderList(); };
    $('#skView').onchange = (e) => { view = e.target.value; LS.set('cc.skillProject', view); loadProject(); renderList(); };
    $('#skImportBtn').onclick = () => $('#skImport').click();
    $('#skImport').onchange = async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file || !guard()) return;
      if (file.size > 64 * 1024) { toast('That file is too big for a skill (max 64 KB)', true); return; }
      const k = parseSkillMd(await file.text(), file.name);
      selId = 'new'; loadDraft({ ...k, projectId: view || null }); savedJson = '';
      renderAll();
      toast(`Imported "${k.name}". Check it, then click Save.`);
    };
    window.addEventListener('hashchange', () => {
      const here = (location.hash || '').startsWith('#/skills');
      if (onPage && !here && dirty() && !confirm('This skill has unsaved changes. Leave without saving?')) { location.hash = '#/skills'; return; }
      onPage = here;
    });
    window.addEventListener('beforeunload', (e) => { if (onPage && dirty()) { e.preventDefault(); e.returnValue = ''; } });
    built = true;
  }

  /** A Claude Code SKILL.md: optional "---" frontmatter with name / description, then the instructions. */
  function parseSkillMd(text, fileName) {
    let body = String(text).replace(/\r\n/g, '\n');
    const meta = {};
    const m = body.match(/^---\n([\s\S]*?)\n---\n?/);
    if (m) {
      for (const line of m[1].split('\n')) { const kv = line.match(/^(\w[\w-]*):\s*(.*)$/); if (kv) meta[kv[1].toLowerCase()] = kv[2].replace(/^["']|["']$/g, '').trim(); }
      body = body.slice(m[0].length);
    }
    const title = body.match(/^#\s+(.+)$/m)?.[1];
    return { name: niceName(meta.name || title || fileName.replace(/\.md$/i, '')), icon: '🧠', description: (meta.description || '').slice(0, 300), instructions: body.trim().slice(0, MAX) };
  }
  const niceName = (s) => String(s).replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).slice(0, 60);
  const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'skill';
  function exportSkillMd(k) {
    const md = `---\nname: ${slug(k.name)}\ndescription: ${(k.description || k.name).replace(/\n/g, ' ')}\n---\n\n${k.instructions}\n`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([md], { type: 'text/markdown' }));
    a.download = 'SKILL.md';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function render() {
    if (!state.cfg) return;
    if (!built) build();
    onPage = true;
    const projs = projects();
    const fromHash = new URLSearchParams(location.hash.split('?')[1] || '').get('project');
    const want = [fromHash, view, LS.get('cc.skillProject')].find((x) => x !== null && x !== undefined && (x === '' || projs.some((p) => p.id === x)));
    view = want ?? '';
    $('#skView').innerHTML = '<option value="">All projects</option>' + projs.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    $('#skView').value = view;
    if (selId && selId !== 'new' && !isReadOnly(selId) && !skills().some((k) => k.id === selId)) { selId = null; draft = null; }
    if (!selId) {
      const k = skills().find((x) => x.id === LS.get('cc.skill')) || visibleSkills()[0];
      if (k) { selId = k.id; loadDraft(k); } else { selId = 'new'; loadDraft(null, true); }
    }
    loadProject();
    loadFramework();
    renderAll();
  }
  /** Config changed elsewhere (e.g. an agent was edited): redraw the list, keep the form being edited. */
  function refresh() { if (built) { renderList(); if (draft && !dirty() && !isReadOnly(selId)) { const k = skills().find((x) => x.id === draft.id); if (k) { loadDraft(k); renderMain(); } } } }
  function renderAll() { renderList(); renderMain(); }

  async function loadProject() {
    proj = null;
    if (!view) return;
    const ticket = ++projLoading, id = view;
    try {
      const res = await api(`/api/projects/${encodeURIComponent(id)}/skills`);
      if (ticket !== projLoading || id !== view) return;
      proj = res;
      renderList();
      if (selId?.startsWith('repo:')) renderMain();
    } catch (e) { if (ticket === projLoading) fail(e); }
  }

  /** The AI framework's skills, re-read each time the page opens (they change only when the framework folder does). */
  async function loadFramework() {
    if (fwLoading) return;
    fwLoading = true;
    try {
      fw = (await api('/api/framework-skills')).skills || [];
      renderList();
      if (selId?.startsWith('fw:')) renderMain();
    } catch (e) { fw = fw || []; fail(e); } finally { fwLoading = false; }
  }

  /** Library skills shown for the selected project: all-projects skills plus that project's own. */
  const visibleSkills = () => skills().filter((k) => !view || !k.projectId || k.projectId === view);
  const matches = (...t) => !query || t.join(' ').toLowerCase().includes(query);

  function renderList() {
    const list = visibleSkills().filter((k) => matches(k.name, k.description));
    const draftRow = selId === 'new' ? `<li><button type="button" class="dp-row on draft"><span class="dp-tile" aria-hidden="true">${esc(draft?.icon || '✎')}</span><span class="dp-row-t"><b>${esc(draft?.name || 'New skill')}</b><small>not saved yet</small></span></button></li>` : '';
    const rows = list.map((k) => `<li><button type="button" class="dp-row${selId === k.id ? ' on' : ''}" data-sk="${esc(k.id)}">
      <span class="dp-tile" aria-hidden="true">${esc(k.icon || '🧠')}</span>
      <span class="dp-row-t"><b>${esc(k.name)}</b><small>${esc(k.description || firstLine(k.instructions))}</small>
        <span class="dp-row-m">${k.everyAgent ? '<span class="dp-badge sk-every">every agent</span>' : k.usedBy?.length ? `<span class="dp-badge">${k.usedBy.length} agent${k.usedBy.length > 1 ? 's' : ''}</span>` : '<span class="muted">no agent yet</span>'}${k.projectId ? `<span class="dp-badge sk-proj">📁 ${esc(projName(k.projectId))}</span>` : ''}${k.builtin ? '<span class="dp-badge">built-in</span>' : ''}</span></span></button></li>`).join('');
    let html = '<li class="dp-group">Your skill library</li>' + (draftRow + rows || `<li class="muted dp-empty">${query ? 'No skill matches.' : 'No skills yet.'}</li>`);
    if (!view) {
      html += '<li class="muted dp-empty sk-hint">Pick a project at the top to see the skills in its repository and suggestions for its tech stack.</li>';
    } else if (!proj) {
      html += '<li class="muted dp-empty"><span class="mini-spin"></span> Reading the project…</li>';
    } else {
      const repo = proj.repoSkills.filter((r) => matches(r.name, r.title, r.description));
      html += `<li class="dp-group">In ${esc(projName(view))}'s repository (${proj.repoSkills.length})</li>` + (repo.map((r) => `<li><button type="button" class="dp-row${selId === `repo:${r.name}` ? ' on' : ''}" data-repo="${esc(r.name)}">
          <span class="dp-tile" aria-hidden="true">${r.source === 'token' ? '🪙' : r.source === 'framework' ? '🧩' : '📁'}</span>
          <span class="dp-row-t"><b>${esc(r.name)}</b><small>${esc(r.description || r.path)}</small>
            <span class="dp-row-m"><span class="dp-badge sk-src-${r.source}" title="${esc(SOURCE[r.source].tip)}">${SOURCE[r.source].label}</span></span></span></button></li>`).join('')
        || `<li class="muted dp-empty">${query ? 'No skill matches.' : 'No skills in the repository yet. Run project setup (Projects page) to install the framework skills and the token optimizer.'}</li>`);
      const sug = proj.suggestions.filter((g) => matches(g.name, g.description, g.because.join(' ')));
      html += `<li class="dp-group">Suggested for its tech stack</li>` + (sug.map((g) => `<li><button type="button" class="dp-row sk-sug${g.have ? ' have' : ''}" data-sug="${esc(g.key)}" title="${g.have ? 'Already in your library' : 'Open as a new skill for this project'}">
          <span class="dp-tile" aria-hidden="true">${esc(g.icon)}</span>
          <span class="dp-row-t"><b>${esc(g.name)}</b><small>for ${esc(g.because.join(', '))}</small>
            <span class="dp-row-m">${g.have ? '<span class="dp-badge">✓ in your library</span>' : '<span class="dp-badge sk-add">+ add</span>'}</span></span></button></li>`).join('')
        || `<li class="muted dp-empty">${proj.setupDone ? (query ? 'No suggestion matches.' : 'No suggestions for this stack.') : 'Run project setup (Projects page): its scouts find the tech stack, and skills for it are suggested here.'}</li>`);
    }
    const fwRows = (fw || []).filter((r) => matches(r.name, r.title, r.description));
    html += `<li class="dp-group">AI framework skills${fw ? ` (${fw.length})` : ''} · read only</li>` + (!fw ? '<li class="muted dp-empty"><span class="mini-spin"></span> Reading the framework…</li>'
      : fwRows.map((r) => `<li><button type="button" class="dp-row${selId === `fw:${r.name}` ? ' on' : ''}" data-fw="${esc(r.name)}">
          <span class="dp-tile" aria-hidden="true">🧩</span>
          <span class="dp-row-t"><b>${esc(r.name)}</b><small>${esc(r.description || r.path)}</small>
            <span class="dp-row-m"><span class="dp-badge sk-src-framework">read only</span></span></span></button></li>`).join('')
        || `<li class="muted dp-empty">${query ? 'No skill matches.' : 'No skills found in the AI framework folder.'}</li>`);
    $('#skList').innerHTML = html;
    for (const b of $$('#skList [data-fw]')) b.onclick = () => { if (!guard()) return; selId = `fw:${b.dataset.fw}`; draft = null; savedJson = ''; renderAll(); };
    for (const b of $$('#skList [data-sk]')) b.onclick = () => {
      if (b.dataset.sk === selId || !guard()) return;
      selId = b.dataset.sk; loadDraft(skills().find((x) => x.id === selId));
      LS.set('cc.skill', selId);
      renderAll();
    };
    for (const b of $$('#skList [data-repo]')) b.onclick = () => { if (!guard()) return; selId = `repo:${b.dataset.repo}`; draft = null; savedJson = ''; renderAll(); };
    for (const b of $$('#skList [data-sug]')) b.onclick = () => {
      const g = proj?.suggestions.find((x) => x.key === b.dataset.sug);
      if (!g || !guard()) return;
      if (g.have) { const k = visibleSkills().find((x) => x.name.toLowerCase() === g.name.toLowerCase()); if (k) { selId = k.id; loadDraft(k); renderAll(); return; } }
      selId = 'new'; loadDraft({ name: g.name, icon: g.icon, description: g.description, instructions: g.instructions, projectId: view });
      renderAll();
      toast(`"${g.name}" suggested for ${g.because.join(', ')}. Check it, then click Create skill.`);
    };
  }
  const firstLine = (t) => String(t || '').split('\n').find((l) => l.trim())?.replace(/^[-#*\s]+/, '').slice(0, 80) || '';

  function renderMain() {
    if (selId?.startsWith('repo:')) return renderRepo(selId.slice(5));
    if (selId?.startsWith('fw:')) return renderFramework(selId.slice(3));
    const box = $('#skMain');
    const d = draft;
    if (!d) { box.innerHTML = ''; return; }
    const isNew = !d.id;
    const ags = agentsFor(d.projectId);
    const projs = projects();
    box.innerHTML = `
      <form class="dp-form" id="skForm" novalidate>
        <div class="dp-head"><span class="dp-tile big" aria-hidden="true" id="skTile">${esc(d.icon || '🧠')}</span>
          <div class="grow"><h2>${isNew ? 'New skill' : esc(d.name)}</h2><p class="muted">${isNew ? 'Start from a template, a suggestion or write your own.' : d.everyAgent ? 'Every agent uses it' : `Used by ${ags.filter((a) => d.agents.has(a.id)).length} agent(s)`}${d.builtin ? ' · built-in skill' : ''}</p></div>
          ${isNew ? '' : '<button type="button" class="ghost small" id="skExport" title="Download as a Claude Code SKILL.md">Export SKILL.md</button>'}</div>
        ${isNew ? `<div class="ad-templates sk-templates"><span class="muted">Templates:</span>${TEMPLATES.map((t, i) => `<button type="button" class="wf-chip" data-tpl="${i}">${esc(t.icon)} ${esc(t.name)}</button>`).join('')}</div>` : ''}
        <div class="row">
          <label class="grow">Name <input id="skName" maxlength="60" required value="${esc(d.name)}" placeholder="e.g. Angular conventions"></label>
          <label class="ad-icon-field">Icon <input id="skIcon" maxlength="4" value="${esc(d.icon)}" placeholder="🧠"></label>
        </div>
        <label>When to use it <span class="muted">(optional, one line)</span>
          <input id="skDesc" maxlength="300" value="${esc(d.description)}" placeholder="e.g. Whenever an Angular component or service is created or changed."></label>
        <label>Instructions
          <textarea id="skInstr" class="mono sk-instr" rows="6" maxlength="${MAX}" required placeholder="- Rules, steps or a checklist the agent must follow&#10;- Markdown is fine">${esc(d.instructions)}</textarea></label>
        <p class="hint">The agent gets these instructions in its prompt, under "Your skills", and must report how it applied them. <span id="skCount" class="muted"></span></p>
        <div class="row sk-scope">
          <label class="grow">Project <select id="skProject"><option value="">All projects</option>${projs.map((p) => `<option value="${esc(p.id)}"${d.projectId === p.id ? ' selected' : ''}>${esc(p.name)} only</option>`).join('')}</select></label>
          <label class="sfb-switch sk-every-switch"><input type="checkbox" id="skEvery"${d.everyAgent ? ' checked' : ''}><span class="sfb-track" aria-hidden="true"></span> Every agent uses it <span class="muted">(built-in agents too)</span></label>
        </div>
        <div class="dp-sec">Agents with this skill</div>
        ${d.everyAgent ? `<p class="muted small">Every agent of a workflow chat${d.projectId ? ` in ${esc(projName(d.projectId))}` : ''} gets this skill: Planner, Developer, Tester, Reviewer, Security, Integrator and your own agents.</p>`
          : ags.length ? `<div class="sk-agents">${ags.map((a) => `<label class="sk-agent"><input type="checkbox" data-agent="${esc(a.id)}"${d.agents.has(a.id) ? ' checked' : ''}><span aria-hidden="true">${esc(a.icon || '🤖')}</span> ${esc(a.name)}${a.projectId ? ` <span class="muted">· ${esc(projName(a.projectId))}</span>` : ''}</label>`).join('')}</div>`
          : `<p class="muted small">${d.projectId ? `No agents of ${esc(projName(d.projectId))} yet.` : 'You have no agents of your own yet.'} <a href="#/workflows">Create one on the Workflows page</a>, then give it this skill.</p>`}
        <div class="form-actions">
          <button type="submit" class="primary" id="skSave">${isNew ? 'Create skill' : 'Save'}</button>
          ${isNew ? '' : '<button type="button" class="ghost" id="skRevert">Undo changes</button>'}
          <span class="spacer"></span>
          ${isNew ? '' : '<button type="button" class="ghost danger-text" id="skDelete">Delete</button>'}
        </div>
      </form>`;
    const bind = (sel, key) => { const el = $(sel, box); el.oninput = () => { d[key] = el.value; if (key === 'icon') $('#skTile').textContent = el.value || '🧠'; if (key === 'name' && isNew) renderList(); count(); }; };
    bind('#skName', 'name'); bind('#skIcon', 'icon'); bind('#skDesc', 'description'); bind('#skInstr', 'instructions');
    const count = () => { $('#skCount').textContent = `${d.instructions.length} / ${MAX}`; };
    count();
    $('#skProject').onchange = (e) => {
      d.projectId = e.target.value || null;
      const ok = new Set(agentsFor(d.projectId).map((a) => a.id));
      for (const x of [...d.agents]) if (!ok.has(x)) d.agents.delete(x);
      renderMain();
    };
    $('#skEvery').onchange = (e) => { d.everyAgent = e.target.checked; renderMain(); };
    for (const c of $$('[data-agent]', box)) c.onchange = () => { if (c.checked) d.agents.add(c.dataset.agent); else d.agents.delete(c.dataset.agent); };
    for (const b of $$('[data-tpl]', box)) b.onclick = () => { const t = TEMPLATES[b.dataset.tpl]; Object.assign(d, { name: t.name, icon: t.icon, description: t.description, instructions: t.instructions }); renderAll(); };
    if ($('#skExport')) $('#skExport').onclick = () => exportSkillMd(d);
    if ($('#skRevert')) $('#skRevert').onclick = () => { loadDraft(skills().find((x) => x.id === d.id)); renderAll(); };
    if ($('#skDelete')) $('#skDelete').onclick = remove;
    $('#skForm').onsubmit = (e) => { e.preventDefault(); save(); };
  }

  /** Read-only view of a skill in the project's repository, with "Copy to my library". */
  function renderRepo(name) {
    const box = $('#skMain');
    const r = proj?.repoSkills.find((x) => x.name === name);
    if (!r) { box.innerHTML = `<p class="muted">${proj ? 'This skill is no longer in the repository.' : '<span class="mini-spin"></span> Reading the project…'}</p>`; return; }
    const inLib = visibleSkills().find((k) => k.name.toLowerCase() === niceName(r.title).toLowerCase() || (r.source === 'token' && k.builtin === 'token-optimizer'));
    box.innerHTML = `
      <div class="dp-head"><span class="dp-tile big" aria-hidden="true">${r.source === 'token' ? '🪙' : r.source === 'framework' ? '🧩' : '📁'}</span>
        <div class="grow"><h2>${esc(r.title)}</h2><p class="muted"><span class="dp-badge sk-src-${r.source}">${SOURCE[r.source].label}</span> in ${esc(projName(view))} · ${esc(r.folders.join(', '))}</p></div>
        ${inLib ? `<button type="button" class="ghost small" id="skOpenLib">Open in library</button>` : '<button type="button" class="primary small" id="skCopy" title="Make an editable copy you can give to your agents">Copy to my library</button>'}</div>
      ${r.description ? `<p><b>When to use:</b> ${esc(r.description)}</p>` : ''}
      <p class="hint">${esc(SOURCE[r.source].tip)} Claude Code loads it from <code>${esc(r.path)}</code> when it works in this repository, so every chat there can use it. Edit it in the repository, or copy it to your library to give it to particular agents.</p>
      <pre class="sk-repo-body">${esc(r.content)}</pre>`;
    if ($('#skCopy')) $('#skCopy').onclick = () => {
      selId = 'new';
      loadDraft({ name: niceName(r.title), icon: r.source === 'token' ? '🪙' : '🧠', description: r.description.slice(0, 300), instructions: r.content.replace(/\n… \(truncated[^)]*\)$/, '').slice(0, MAX), projectId: view });
      renderAll();
      toast('Copied. Check it, then click Create skill.');
    };
    if ($('#skOpenLib')) $('#skOpenLib').onclick = () => { selId = inLib.id; loadDraft(inLib); renderAll(); };
  }

  /** Read-only view of an AI framework skill (ai-framework/.claude/skills/<name>/SKILL.md). */
  function renderFramework(name) {
    const box = $('#skMain');
    const r = fw?.find((x) => x.name === name);
    if (!r) { box.innerHTML = `<p class="muted">${fw ? 'This skill is no longer in the AI framework.' : '<span class="mini-spin"></span> Reading the framework…'}</p>`; return; }
    box.innerHTML = `
      <div class="dp-head"><span class="dp-tile big" aria-hidden="true">🧩</span>
        <div class="grow"><h2>${esc(r.title)}</h2><p class="muted"><span class="dp-badge sk-src-framework">framework · read only</span> ai-framework/${esc(r.path)}</p></div></div>
      ${r.description ? `<p><b>When to use:</b> ${esc(r.description)}</p>` : ''}
      <p class="hint">Part of the AI framework: project setup installs it into each project's repository, where Claude Code runs it as <code>/${esc(r.name)}</code>. It can't be edited here; change it in the framework folder.</p>
      <pre class="sk-repo-body">${esc(r.content)}</pre>`;
  }

  async function save() {
    if (busy) return;
    const d = draft;
    if (!d.name.trim() || !d.instructions.trim()) { toast('Give the skill a name and instructions', true); return; }
    busy = true; $('#skSave').disabled = true;
    try {
      const body = { name: d.name, icon: d.icon, description: d.description, instructions: d.instructions, projectId: d.projectId || null, everyAgent: d.everyAgent };
      // Agents that would no longer fit the skill's project lose it first (the server refuses the change otherwise).
      const before = d.id ? new Set(agentsWith(d.id)) : new Set();
      const keep = [...d.agents];
      if (d.id && [...before].some((x) => !keep.includes(x))) state.cfg = await api(`/api/skills/${encodeURIComponent(d.id)}/agents`, { method: 'PUT', body: JSON.stringify({ agents: keep.filter((x) => before.has(x)) }) });
      let res;
      if (d.id) res = await api(`/api/skills/${encodeURIComponent(d.id)}`, { method: 'PUT', body: JSON.stringify(body) });
      else res = await post('/api/skills', body);
      const id = d.id || res.createdId;
      delete res.createdId;
      state.cfg = res;
      const now = new Set(agentsWith(id));
      if (!d.everyAgent && (now.size !== d.agents.size || [...d.agents].some((x) => !now.has(x)))) {
        state.cfg = await api(`/api/skills/${encodeURIComponent(id)}/agents`, { method: 'PUT', body: JSON.stringify({ agents: [...d.agents] }) });
      }
      selId = id; LS.set('cc.skill', id);
      loadDraft(skills().find((x) => x.id === id));
      if (view) loadProject();
      renderAll();
      try { window.Workflows?.refresh?.(); } catch { /* the Workflows page refreshes when opened */ }
      toast(d.id ? 'Skill saved' : `Skill "${d.name}" created`);
    } catch (e) { fail(e); } finally { busy = false; const b = $('#skSave'); if (b) b.disabled = false; }
  }

  async function remove() {
    const d = draft;
    const users = skills().find((x) => x.id === d.id)?.usedBy || [];
    if (!confirm(`Delete the skill "${d.name}"?${users.length ? `\nIt is taken away from: ${users.join(', ')}.` : ''}${d.builtin ? '\nIt is a built-in skill: it will not be added back.' : ''}\nChats already running keep their copy.`)) return;
    try {
      state.cfg = await api(`/api/skills/${encodeURIComponent(d.id)}`, { method: 'DELETE' });
      selId = null; draft = null;
      render();
      try { window.Workflows?.refresh?.(); } catch { /* ignore */ }
      toast('Skill deleted');
    } catch (e) { fail(e); }
  }

  window.Skills = { render, refresh };
})();
