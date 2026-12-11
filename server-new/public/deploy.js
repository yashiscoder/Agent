/* Deployments page: where a chat's result goes live (FTP/FTPS, SFTP, GitHub Actions, GitLab CI, Azure Pipelines, Jenkins,
   deploy hooks, git push, or command lines such as Vercel / Netlify / Firebase / AWS / Docker / kubectl).
   The form is generated from the server's type schema (state.cfg.deployTypes). Secret values never come back from the
   server: a saved secret shows as "•••• saved", an empty input keeps it, "Clear" removes it.
   Uses app.js globals at call time: $, $$, esc, api, post, toast, fail, state, fmtAgo, projectTag, LS. */
(function () {
  'use strict';

  const GROUPS = ['Upload files', 'CI/CD pipeline', 'Hosting', 'Custom'];
  let built = false;
  let selId = null;        // a target id, 'new' (type chooser) or null
  let draft = null;        // { id, type, name, projectId, config, secrets, clear:Set }
  let savedJson = '';
  let testMsg = null;      // { ok, message } of the last "Test connection"
  let formErr = '';
  let busy = false;
  let onPage = false;

  const cfg = () => state.cfg || {};
  const targets = () => cfg().deployTargets || [];
  const types = () => cfg().deployTypes || [];
  const typeOf = (id) => types().find((t) => t.id === id) || null;
  const projects = () => cfg().projects || [];
  const toJson = (d) => JSON.stringify({ name: d.name, projectId: d.projectId, config: d.config, secrets: d.secrets, clear: [...d.clear].sort() });
  const dirty = () => Boolean(draft) && toJson(draft) !== savedJson;
  const syncOthers = () => { try { window.FlowBuilder?.syncWorkflows?.(); window.Workflows?.refresh?.(); } catch { /* other pages refresh on open */ } };

  function defaultsFor(type) {
    const conf = {};
    for (const f of type.fields) {
      if (f.type === 'secret') continue;
      conf[f.key] = f.type === 'checkbox' ? f.default === true : f.default ?? '';
    }
    return conf;
  }
  function loadDraft(t) {
    const type = typeOf(t.type);
    draft = { id: t.id || null, type: t.type, name: t.name || '', projectId: t.projectId || '', config: { ...defaultsFor(type), ...(t.config || {}) }, secrets: {}, clear: new Set(), saved: t.secrets || {} };
    for (const k of Object.keys(draft.config)) if (draft.config[k] === null) draft.config[k] = '';
    savedJson = t.id ? toJson(draft) : '';
    testMsg = null; formErr = '';
  }

  // ---------- page ----------
  function build() {
    $('#view-deployments').innerHTML = `
      <div class="page-head"><div><h1>Deployments</h1></div>
        <button type="button" class="primary" id="dpNew">+ New deployment</button></div>
      <div class="dp-page">
        <aside class="dp-side"><ul class="dp-list" id="dpList"></ul></aside>
        <section class="dp-main card" id="dpMain"></section>
      </div>`;
    $('#dpNew').onclick = () => { if (guard()) { selId = 'new'; draft = null; renderAll(); } };
    window.addEventListener('hashchange', () => {
      const here = (location.hash || '').startsWith('#/deployments');
      if (onPage && !here && dirty() && !confirm('This deployment has unsaved changes. Leave without saving?')) { location.hash = '#/deployments'; return; }
      onPage = here;
    });
    window.addEventListener('beforeunload', (e) => { if (onPage && dirty()) { e.preventDefault(); e.returnValue = ''; } });
    built = true;
  }
  const guard = () => !dirty() || confirm('This deployment has unsaved changes. Discard them?');

  let pending = null;   // set by open(): what to show when the page renders
  let newFor = null;    // project id for a new deployment opened from Edit project
  /** Open the page on one deployment ({ id }) or on "new deployment" for a project ({ newFor: projectId }). */
  function open(opts) { pending = opts || null; if (location.hash.startsWith('#/deployments')) render(); else location.hash = '#/deployments'; }

  function render() {
    if (!state.cfg) return;
    if (!built) build();
    onPage = true;
    if (pending) {
      const p = pending; pending = null;
      const t = p.id && targets().find((x) => x.id === p.id);
      if (t && (t.id === selId || guard())) { selId = t.id; loadDraft(t); }
      else if (p.newFor !== undefined && guard()) { selId = 'new'; draft = null; newFor = p.newFor; }
    }
    if (selId && selId !== 'new' && !targets().some((t) => t.id === selId)) { selId = null; draft = null; }
    if (!selId && !draft) {
      let want = null;
      try { want = LS.get('cc.deploy'); } catch { /* ignore */ }
      const t = targets().find((x) => x.id === want) || targets()[0];
      if (t) { selId = t.id; loadDraft(t); } else selId = 'new';
    }
    renderAll();
  }
  /** Config changed elsewhere: redraw the list, keep the form being edited. */
  function refresh() { if (built) renderList(); }

  function renderAll() { renderList(); renderMain(); }

  function lastHtml(l) {
    if (!l) return '<span class="muted">never deployed</span>';
    return `<span class="dp-last ${l.ok ? 'ok' : 'bad'}">${l.ok ? '✔' : '✗'} ${esc(l.at ? fmtAgo(l.at) : '')}</span>`;
  }

  function renderList() {
    const list = targets();
    const groups = GROUPS.map((g) => [g, list.filter((t) => typeOf(t.type)?.group === g)]).filter(([, l]) => l.length);
    const other = list.filter((t) => !GROUPS.includes(typeOf(t.type)?.group));
    if (other.length) groups.push(['Other', other]);
    const rows = groups.map(([g, l]) => `<li class="dp-group">${esc(g)}</li>` + l.map((t) => `<li><button type="button" class="dp-row${selId === t.id ? ' on' : ''}" data-dp="${esc(t.id)}">
        <span class="dp-tile" aria-hidden="true">${esc(t.icon || '🚀')}</span>
        <span class="dp-row-t"><b>${esc(t.name)}</b><small>${esc(t.typeLabel || t.type)}</small>
          <span class="dp-row-m">${t.projectId ? projectTag(t.projectId) : '<span class="ptag">Any project</span>'}${t.ready ? '' : '<span class="dp-badge warn">secret missing</span>'}${lastHtml(t.last)}</span></span></button></li>`).join('')).join('');
    const draftRow = selId === 'new' || (draft && !draft.id) ? `<li><button type="button" class="dp-row on draft"><span class="dp-tile" aria-hidden="true">✎</span><span class="dp-row-t"><b>${esc(draft?.name || 'New deployment')}</b><small>not saved yet</small></span></button></li>` : '';
    $('#dpList').innerHTML = draftRow + rows || '<li class="muted dp-empty">No deployments yet.</li>';
    for (const b of $$('#dpList [data-dp]')) b.onclick = () => {
      if (b.dataset.dp === selId || !guard()) return;
      const t = targets().find((x) => x.id === b.dataset.dp);
      selId = t.id; loadDraft(t);
      try { LS.set('cc.deploy', t.id); } catch { /* ignore */ }
      renderAll();
    };
  }

  function renderMain() {
    const box = $('#dpMain');
    if (selId === 'new' && !draft) return renderChooser(box);
    if (!draft) { box.innerHTML = '<p class="muted">Pick a deployment on the left, or create one.</p>'; return; }
    renderForm(box);
  }

  function renderChooser(box) {
    const t = types();
    box.innerHTML = `<div class="dp-head"><h2>New deployment</h2><p class="muted">Pick how this project goes live.</p></div>
      ${GROUPS.map((g) => {
        const list = t.filter((x) => x.group === g);
        return list.length ? `<div class="dp-sec">${esc(g)}</div><div class="dp-types">${list.map((x) => `<button type="button" class="dp-type" data-type="${esc(x.id)}">
          <span class="dp-tile big" aria-hidden="true">${esc(x.icon)}</span><span class="dp-row-t"><b>${esc(x.label)}</b><small>${esc(x.help || '')}</small></span></button>`).join('')}</div>` : '';
      }).join('')}
      ${targets().length ? '<div class="form-actions"><button type="button" class="ghost" id="dpCancelNew">Cancel</button></div>' : ''}`;
    for (const b of $$('[data-type]', box)) b.onclick = () => {
      const type = typeOf(b.dataset.type);
      loadDraft({ type: type.id, name: type.label.replace(/\s*\(.*$/, ''), projectId: newFor ?? ((typeof currentProject === 'function' && currentProject()?.id) || '') });
      newFor = null;
      renderAll();
      $('#dpName')?.select();
    };
    const c = $('#dpCancelNew');
    if (c) c.onclick = () => { selId = null; draft = null; render(); };
  }

  function fieldHtml(f) {
    const id = `dpf-${f.key}`;
    const help = f.help ? `<span class="hint">${esc(f.help)}</span>` : '';
    const req = f.required ? ' <span class="dp-req" title="required">*</span>' : '';
    if (f.type === 'checkbox') {
      return `<div class="dp-field"><label class="check dp-check"><input type="checkbox" id="${id}" data-k="${esc(f.key)}"${draft.config[f.key] ? ' checked' : ''}> ${esc(f.label)}</label>${help}</div>`;
    }
    if (f.type === 'secret') {
      const isSet = draft.saved?.[f.key] && !draft.clear.has(f.key);
      const ph = isSet ? '•••• saved: leave empty to keep' : f.placeholder || '';
      const input = f.multiline
        ? `<textarea id="${id}" data-s="${esc(f.key)}" rows="4" class="dp-secret mono" spellcheck="false" autocomplete="off" placeholder="${esc(ph)}">${esc(draft.secrets[f.key] || '')}</textarea>`
        : `<input type="password" id="${id}" data-s="${esc(f.key)}" autocomplete="new-password" spellcheck="false" placeholder="${esc(ph)}" value="${esc(draft.secrets[f.key] || '')}">`;
      return `<div class="dp-field"><label for="${id}">${esc(f.label)}${req} <span class="dp-lock" title="Encrypted on this computer; never shown again">🔒</span></label>
        <div class="dp-secret-row">${input}${isSet ? `<button type="button" class="ghost small" data-clear="${esc(f.key)}">Clear</button>` : draft.clear.has(f.key) ? `<button type="button" class="ghost small" data-unclear="${esc(f.key)}">Undo clear</button>` : ''}</div>${help}</div>`;
    }
    const v = draft.config[f.key] ?? '';
    let input;
    if (f.type === 'select') input = `<select id="${id}" data-k="${esc(f.key)}">${f.choices.map((c) => `<option value="${esc(c.value)}"${c.value === v ? ' selected' : ''}>${esc(c.label)}</option>`).join('')}</select>`;
    else if (f.type === 'textarea') input = `<textarea id="${id}" data-k="${esc(f.key)}" rows="${f.key === 'command' || f.key === 'caPem' ? 5 : 3}" class="mono" spellcheck="false" placeholder="${esc(f.placeholder || '')}">${esc(v)}</textarea>`;
    else input = `<input id="${id}" data-k="${esc(f.key)}" type="${f.type === 'number' ? 'number' : 'text'}"${f.type === 'number' ? ' min="0"' : ''} spellcheck="false" placeholder="${esc(f.placeholder || '')}" value="${esc(v)}">`;
    return `<div class="dp-field"><label for="${id}">${esc(f.label)}${req}</label>${input}${help}</div>`;
  }

  function renderForm(box) {
    const type = typeOf(draft.type);
    if (!type) { box.innerHTML = '<p class="muted">Unknown deployment type.</p>'; return; }
    const t = draft.id ? targets().find((x) => x.id === draft.id) : null;
    const presets = type.presets?.length ? `<div class="dp-presets"><span class="muted">Quick fill:</span>${type.presets.map((p) => `<button type="button" class="wf-chip" data-preset="${esc(p.id)}">${esc(p.icon || '')} ${esc(p.label)}</button>`).join('')}</div>` : '';
    const fields = type.fields.filter((f) => f.key !== 'approval');
    const approval = type.fields.find((f) => f.key === 'approval');
    box.innerHTML = `<div class="dp-head">
        <span class="dp-tile big" aria-hidden="true">${esc(type.icon)}</span>
        <div class="grow"><h2>${esc(draft.id ? draft.name || type.label : `New: ${type.label}`)}</h2><p class="muted">${esc(type.help || '')}</p></div>
        <span class="wf-dot" id="dpDirty" title="Unsaved changes"${dirty() ? '' : ' hidden'}></span></div>
      ${t?.last ? `<div class="dp-lastbox ${t.last.ok ? 'ok' : 'bad'}">${t.last.ok ? '✔ Last deploy succeeded' : '✗ Last deploy failed'} ${esc(fmtAgo(t.last.at))}${t.last.summary ? ` · ${esc(t.last.summary)}` : ''}
        ${t.last.runId ? ` · <a href="#/run/${esc(t.last.runId)}">open the chat</a>` : ''}${t.last.url && /^https?:\/\//.test(t.last.url) ? ` · <a href="${esc(t.last.url)}" target="_blank" rel="noopener">pipeline ↗</a>` : ''}</div>` : ''}
      ${t?.usedBy?.length ? `<p class="hint">Used by workflow${t.usedBy.length > 1 ? 's' : ''}: ${esc(t.usedBy.join(', '))}</p>` : ''}
      <form id="dpForm" class="dp-form" autocomplete="off" novalidate>
        <div class="dp-grid">
          <div class="dp-field"><label for="dpName">Name <span class="dp-req">*</span></label><input id="dpName" maxlength="60" value="${esc(draft.name)}" placeholder="e.g. Production website"></div>
          <div class="dp-field"><label for="dpProject">Project</label><select id="dpProject"><option value="">Any project</option>${projects().map((p) => `<option value="${esc(p.id)}"${p.id === draft.projectId ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select>
            <span class="hint">Only offered in this project's chats.</span></div>
        </div>
        ${presets}
        <div class="dp-warn hidden" id="dpFtpWarn" role="alert">⚠ Plain FTP sends the password and every file unencrypted. Use FTPS unless the server cannot.</div>
        <div class="dp-grid">${fields.map(fieldHtml).join('')}</div>
        ${approval ? `<div class="dp-approval">${fieldHtml(approval)}</div>` : ''}
        <div class="dp-msg ${formErr ? 'err' : ''}" id="dpMsg" role="status">${formErr ? `✗ ${esc(formErr)}` : testMsg ? `<span class="${testMsg.ok ? 'ok' : 'err'}">${testMsg.ok ? '✔' : '✗'} ${esc(testMsg.message)}</span>` : ''}</div>
        <div class="form-actions">
          <button type="submit" class="primary" id="dpSave">${draft.id ? 'Save' : 'Create deployment'}</button>
          <button type="button" class="secondary" id="dpTest">Test connection</button>
          <span class="spacer"></span>
          ${draft.id ? '<button type="button" class="danger" id="dpDelete">Delete</button>' : '<button type="button" class="ghost" id="dpBack">Back</button>'}
        </div>
      </form>`;
    const sync = () => {
      $('#dpDirty').hidden = !dirty();
      $('#dpFtpWarn').classList.toggle('hidden', !(draft.type === 'ftp' && draft.config.security === 'none'));
    };
    $('#dpName').oninput = (e) => { draft.name = e.target.value; sync(); };
    $('#dpProject').onchange = (e) => { draft.projectId = e.target.value; sync(); };
    for (const el of $$('[data-k]', box)) {
      const k = el.dataset.k;
      const f = type.fields.find((x) => x.key === k);
      const ev = el.tagName === 'SELECT' || el.type === 'checkbox' ? 'change' : 'input';
      el.addEventListener(ev, () => {
        draft.config[k] = f.type === 'checkbox' ? el.checked : el.value;
        if (k === 'security' && !draft.config.port) $('#dpf-port')?.setAttribute('placeholder', el.value === 'implicit' ? '990' : '21');
        sync();
      });
    }
    for (const el of $$('[data-s]', box)) el.addEventListener('input', () => { draft.secrets[el.dataset.s] = el.value; sync(); });
    for (const b of $$('[data-clear]', box)) b.onclick = () => { draft.clear.add(b.dataset.clear); delete draft.secrets[b.dataset.clear]; renderForm(box); };
    for (const b of $$('[data-unclear]', box)) b.onclick = () => { draft.clear.delete(b.dataset.unclear); renderForm(box); };
    for (const b of $$('[data-preset]', box)) b.onclick = () => {
      const p = type.presets.find((x) => x.id === b.dataset.preset);
      draft.config.command = p.command;
      if (p.env && !draft.secrets.env && !(draft.saved?.env && !draft.clear.has('env'))) draft.secrets.env = p.env;
      if (!draft.id && (!draft.name || /^Command line/.test(draft.name) || type.presets.some((x) => x.label === draft.name))) draft.name = p.label;
      renderForm(box);
      toast(`${p.label}: check the command${p.env ? ' and fill in the environment variables' : ''}`);
    };
    $('#dpForm').onsubmit = (e) => { e.preventDefault(); save(); };
    $('#dpTest').onclick = () => test();
    const del = $('#dpDelete');
    if (del) del.onclick = () => remove();
    const back = $('#dpBack');
    if (back) back.onclick = () => { if (!guard()) return; draft = null; selId = 'new'; renderAll(); };
    sync();
  }

  function setMsg(html, err = false) { const m = $('#dpMsg'); if (m) { m.className = `dp-msg${err ? ' err' : ''}`; m.innerHTML = html; } }

  // ---------- server ----------
  function bodyOf() {
    const secrets = {};
    for (const [k, v] of Object.entries(draft.secrets)) if (String(v).trim()) secrets[k] = v;
    return { name: draft.name.trim(), type: draft.type, projectId: draft.projectId, config: draft.config, secrets, clearSecrets: [...draft.clear].filter((k) => !secrets[k]) };
  }
  async function save({ quiet = false } = {}) {
    if (busy) return false;
    if (!draft.name.trim()) { formErr = 'Give the deployment a name'; setMsg(`✗ ${esc(formErr)}`, true); $('#dpName')?.focus(); return false; }
    busy = true;
    $('#dpSave') && ($('#dpSave').disabled = true);
    try {
      const res = draft.id ? await api(`/api/deploy-targets/${encodeURIComponent(draft.id)}`, { method: 'PUT', body: JSON.stringify(bodyOf()) }) : await post('/api/deploy-targets', bodyOf());
      const createdId = res.createdId;
      delete res.createdId;
      state.cfg = res;
      const id = draft.id || createdId;
      selId = id;
      const t = targets().find((x) => x.id === id);
      loadDraft(t);
      try { LS.set('cc.deploy', id); } catch { /* ignore */ }
      renderAll();
      syncOthers();
      if (!quiet) toast('Deployment saved');
      return true;
    } catch (e) {
      formErr = e.message;
      setMsg(`✗ ${esc(e.message)}`, true);
      return false;
    } finally {
      busy = false;
      $('#dpSave') && ($('#dpSave').disabled = false);
    }
  }
  async function test() {
    if (dirty() || !draft.id) { if (!(await save({ quiet: true }))) return; }
    formErr = '';
    setMsg('<span class="mini-spin"></span> Testing…');
    $('#dpTest').disabled = true;
    try {
      testMsg = await post(`/api/deploy-targets/${encodeURIComponent(draft.id)}/test`, {});
    } catch (e) { testMsg = { ok: false, message: e.message }; }
    if ($('#dpTest')) $('#dpTest').disabled = false;
    setMsg(`<span class="${testMsg.ok ? 'ok' : 'err'}">${testMsg.ok ? '✔' : '✗'} ${esc(testMsg.message || '')}</span>`, !testMsg.ok);
  }
  async function remove() {
    if (!draft?.id || !confirm(`Delete the deployment "${draft.name}"? Its saved secrets are deleted too.`)) return;
    try {
      state.cfg = await api(`/api/deploy-targets/${encodeURIComponent(draft.id)}`, { method: 'DELETE' });
      savedJson = toJson(draft);
      draft = null; selId = null;
      render();
      syncOthers();
      toast('Deployment deleted');
    } catch (e) { formErr = e.message; setMsg(`✗ ${esc(e.message)}`, true); }
  }

  window.Deployments = { render, refresh, open };
})();
