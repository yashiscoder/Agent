// Git per project: the "Git repository" section of the project dialog and the commit/push box of a chat's Changes tab.
// Self-contained (no dependencies); the only global is window.GitUI. The server validates everything again.
(function () {
  'use strict';

  // ---------- validation (mirrors lib/gitops.js) ----------
  var CTRL_OR_SPACE = /[\s\x00-\x1f\x7f]/;
  var WIN_ABS = /^[A-Za-z]:[\\/]/;
  var UNC = /^\\\\[^\\/\s]+[\\/][^\\/\s]+/;
  var SCP = /^(?:([A-Za-z0-9._-]+)@)?([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?):(?!\/\/)(.+)$/;
  var BRANCH_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*(?:^|\/)\.)(?!.*\.lock(?:\/|$))(?!.*[/.]$)[A-Za-z0-9._/-]{1,100}$/;
  var CRED_MSG = 'No username, password or token in the URL. Use the plain URL and sign in once with the Git Credential Manager (or an SSH key).';

  function checkRemote(v) {
    v = String(v || '').trim();
    if (!v) return { ok: true };
    if (v.length > 500) return { error: 'Too long (max 500 characters)' };
    if (CTRL_OR_SPACE.test(v)) return { error: 'No spaces or control characters' };
    if (v.charAt(0) === '-') return { error: 'Must not start with "-"' };
    if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(v)) return { error: 'ext:: / fd:: transports are not allowed' };
    if (WIN_ABS.test(v) || UNC.test(v) || v.charAt(0) === '/') return /(^|[\\/])\.\.([\\/]|$)/.test(v) ? { error: 'No ".." in a local path' } : { ok: true };
    var s = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(v);
    if (s) {
      var sc = s[1].toLowerCase();
      if (['https', 'http', 'ssh'].indexOf(sc) < 0) return { error: '"' + sc + '://" is not allowed: use https://, ssh://, git@host:path or a local folder' };
      var u; try { u = new URL(v); } catch (e) { return { error: 'Not a valid URL' }; }
      if (u.password || (sc !== 'ssh' && u.username)) return { error: CRED_MSG };
      if (u.search || u.hash) return { error: 'No ?query or #fragment' };
      if (!u.pathname || u.pathname === '/') return { error: 'Add the repository path, e.g. https://host/org/repo.git' };
      return sc === 'http' ? { ok: true, warning: 'http:// is not encrypted: prefer https:// or ssh://' } : { ok: true };
    }
    if (/^[^@/]*:[^@/]*@/.test(v)) return { error: CRED_MSG };
    var m = SCP.exec(v);
    if (m) return m[3].charAt(0) === '-' ? { error: 'Repository path must not start with "-"' } : { ok: true };
    return { error: 'Use https://host/org/repo.git, git@host:org/repo.git, ssh://… or an absolute local path' };
  }
  function checkBranch(v, optional) {
    v = String(v || '').trim();
    if (!v) return optional ? { ok: true } : { error: 'Required' };
    if (v === 'HEAD' || v === '@' || !BRANCH_RE.test(v)) return { error: 'Not a valid branch name (letters, digits . _ - /; no "..", no leading "-" or ".")' };
    return { ok: true };
  }
  function checkPrefix(v) {
    v = String(v || '').trim();
    if (!v) return { ok: true };
    if (v.length > 40) return { error: 'Max 40 characters' };
    return BRANCH_RE.test(v + 'x') ? { ok: true } : { error: 'Not a valid prefix (e.g. "cc/")' };
  }

  // ---------- helpers ----------
  function h(tag, attrs) {
    var el = document.createElement(tag);
    for (var k in attrs || {}) {
      var v = attrs[k];
      if (v == null || v === false) continue;
      if (k === 'text') el.textContent = v;
      else if (k === 'cls') el.className = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c == null || c === false) continue;
      el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return el;
  }
  function api(method, url, body) {
    return fetch(url, { method: method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (data) {
          if (!r.ok) { var e = new Error(data.error || ('Request failed (' + r.status + ')')); e.code = data.code; e.status = r.status; throw e; }
          return data;
        });
      });
  }
  function msg(el, text, kind) { el.textContent = text || ''; el.className = 'gitui-msg' + (kind ? ' ' + kind : ''); }
  function busy(btn, on, label) {
    if (on) { btn.dataset.label = btn.textContent; btn.textContent = label || 'Working…'; btn.disabled = true; }
    else { btn.textContent = btn.dataset.label || btn.textContent; btn.disabled = false; }
  }
  var uid = 0;

  function statusLine(st) {
    if (!st) return '';
    if (!st.isRepo) return st.emptyFolder ? 'Empty folder' : 'Not a git repository';
    var bits = [];
    bits.push(st.branch ? 'on ' + st.branch : (st.detached ? 'detached HEAD' : 'no branch'));
    bits.push(st.dirty ? st.dirtyCount + ' uncommitted' : 'no diff');
    if (st.ahead != null) bits.push('↑' + st.ahead + ' ↓' + st.behind);
    var o = (st.remotes || []).filter(function (r) { return r.name === 'origin'; })[0];
    bits.push(o ? 'origin ' + o.url : 'no origin');
    return bits.join(' · ');
  }
  function issues(st) {
    var box = h('div', { cls: 'gitui-issues' });
    (st && st.problems || []).forEach(function (p) { box.appendChild(h('div', { cls: 'gitui-issue err', text: '✗ ' + p })); });
    (st && st.warnings || []).forEach(function (w) { box.appendChild(h('div', { cls: 'gitui-issue warn', text: '⚠ ' + w })); });
    return box;
  }

  // ---------- project dialog section ----------
  function mountProject(container, project, opts) {
    opts = opts || {};
    var cfg = project.git || {};
    var base = '/api/projects/' + encodeURIComponent(project.id) + '/git';
    var listId = 'gitui-br-' + (++uid);
    var f = {
      remoteUrl: h('input', { type: 'text', spellcheck: 'false', autocomplete: 'off', placeholder: 'https://github.com/org/repo.git or git@github.com:org/repo.git' }),
      baseBranch: h('input', { type: 'text', spellcheck: 'false', autocomplete: 'off', list: listId, placeholder: 'main' }),
      branchMode: h('select', null, h('option', { value: 'none', text: 'Stay on the current branch' }), h('option', { value: 'per-chat', text: 'New branch per chat' })),
      branchPrefix: h('input', { type: 'text', spellcheck: 'false', autocomplete: 'off', placeholder: 'cc/' }),
      prConnectionId: h('select'),
      wsEnabled: h('input', { type: 'checkbox' }),
      wsRoot: h('input', { type: 'text', spellcheck: 'false', autocomplete: 'off', placeholder: 'next to the project: <project>-tickets' }),
      wsPrefix: h('input', { type: 'text', spellcheck: 'false', autocomplete: 'off', placeholder: 'feature/' }),
      wsSparse: h('input', { type: 'number', min: '0', step: '500', placeholder: '3000' }),
      wsInclude: h('input', { type: 'text', spellcheck: 'false', autocomplete: 'off', placeholder: 'e.g. KDBE, KDFE/KD_App, config' }),
      wsKeep: h('input', { type: 'number', min: '0', max: '90', placeholder: '0' }),
    };
    var ws = cfg.workspaces || {};
    f.wsEnabled.checked = ws.enabled !== false;
    f.wsRoot.value = ws.root || '';
    f.wsPrefix.value = ws.branchPrefix || 'feature/';
    f.wsSparse.value = ws.sparseAbove != null ? ws.sparseAbove : 3000;
    f.wsInclude.value = (ws.alwaysInclude || []).join(', ');
    f.wsKeep.value = ws.keepDays || 0;
    // Connections that can open pull requests (Settings → Ticket connections: GitHub or GitLab with a token).
    var prConns = ((typeof state !== 'undefined' && state.cfg && state.cfg.connections) || []).filter(function (c) { return c.provider === 'github' || c.provider === 'gitlab'; });
    f.prConnectionId.appendChild(h('option', { value: '', text: prConns.length ? 'Do not open pull requests' : 'No GitHub / GitLab connection yet (add one in Settings)' }));
    prConns.forEach(function (c) { f.prConnectionId.appendChild(h('option', { value: c.id, text: c.name + ' (' + c.provider + ')' })); });
    f.prConnectionId.value = cfg.prConnectionId || '';
    f.remoteUrl.value = cfg.remoteUrl || '';
    f.baseBranch.value = cfg.baseBranch || '';
    f.branchMode.value = cfg.branchMode === 'per-chat' ? 'per-chat' : 'none';
    f.branchPrefix.value = cfg.branchPrefix != null ? cfg.branchPrefix : 'cc/';
    var errs = {};
    function field(key, label, hint) {
      errs[key] = h('div', { cls: 'gitui-field-msg' });
      return h('label', { cls: 'gitui-field' }, h('span', { text: label }), f[key], hint ? h('small', { cls: 'muted', text: hint }) : null, errs[key]);
    }
    var datalist = h('datalist', { id: listId });
    var statusEl = h('span', { cls: 'gitui-status muted', text: 'Checking…' });
    var issuesEl = h('div');
    var result = h('div', { cls: 'gitui-result' });
    var note = h('div', { cls: 'gitui-msg' });
    var btnTest = h('button', { type: 'button', cls: 'small secondary', text: 'Test connection' });
    var btnClone = h('button', { type: 'button', cls: 'small secondary hidden', text: 'Clone into folder' });
    var btnSave = h('button', { type: 'button', cls: 'small primary', text: 'Save git settings' });
    var btnOff = h('button', { type: 'button', cls: 'small ghost' + (project.git ? '' : ' hidden'), text: 'Turn off' });
    var prefixRow = field('branchPrefix', 'Branch prefix', 'Branch = prefix + ticket key or chat id, e.g. cc/PROJ-1');

    var root = h('section', { cls: 'gitui' },
      h('div', { cls: 'gitui-head' }, h('b', { text: 'Git repository' }), statusEl),
      issuesEl,
      field('remoteUrl', 'Remote URL', 'https, ssh or a local path. Credentials are never stored here: use the Git Credential Manager or an SSH key.'),
      h('div', { cls: 'gitui-grid' }, field('baseBranch', 'Base branch'), field('branchMode', 'Branches'), prefixRow),
      h('div', { cls: 'gitui-ws' },
        h('label', { cls: 'gitui-field gitui-check' }, f.wsEnabled, h('b', { text: ' Separate workspace per ticket' }), h('small', { cls: 'muted', text: ' Each ticket works in its own folder on its own branch, created from the latest base branch: parallel tickets never share files. The folder is removed after the pull request (the branch stays).' })),
        h('div', { cls: 'gitui-grid' }, field('wsRoot', 'Workspace folder'), field('wsPrefix', 'Ticket branch prefix'), field('wsKeep', 'Keep finished workspaces (days)')),
        h('div', { cls: 'gitui-grid' }, field('wsSparse', 'Partial checkout above (files)', 'Big repositories: only the root files, these folders and the planned folders are checked out. 0 = always everything.'), field('wsInclude', 'Always include folders'))),
      field('prConnectionId', 'Open pull requests with', 'After GitPilot pushes the feature branch, the server opens (or reuses) the PR into the base branch with this connection\'s token (needs Pull requests: write). It never merges.'),
      datalist,
      h('div', { cls: 'gitui-actions' }, btnTest, btnClone, h('span', { cls: 'gitui-spacer' }), btnOff, btnSave),
      note, result);
    container.appendChild(root);

    function values() {
      return { remoteUrl: f.remoteUrl.value.trim(), baseBranch: f.baseBranch.value.trim(), branchMode: f.branchMode.value,
        branchPrefix: f.branchPrefix.value.trim(), autoCommit: Boolean(cfg.autoCommit), push: Boolean(cfg.push), prConnectionId: f.prConnectionId.value,
        workspaces: { enabled: f.wsEnabled.checked, root: f.wsRoot.value.trim(), branchPrefix: f.wsPrefix.value.trim() || 'feature/', sparseAbove: f.wsSparse.value === '' ? 3000 : Number(f.wsSparse.value), alwaysInclude: f.wsInclude.value, keepDays: Number(f.wsKeep.value || 0) } };
    }
    function validate() {
      var v = values(), ok = true;
      var checks = { remoteUrl: checkRemote(v.remoteUrl), baseBranch: checkBranch(v.baseBranch, true), branchMode: { ok: true }, branchPrefix: checkPrefix(v.branchPrefix), wsPrefix: checkPrefix(f.wsPrefix.value.trim() || 'feature/') };
      Object.keys(checks).forEach(function (k) {
        var c = checks[k];
        errs[k].textContent = c.error || c.warning || '';
        errs[k].className = 'gitui-field-msg' + (c.error ? ' err' : c.warning ? ' warn' : '');
        f[k].classList.toggle('gitui-invalid', Boolean(c.error));
        if (c.error) ok = false;
      });
      prefixRow.classList.toggle('gitui-dim', v.branchMode !== 'per-chat');
      btnSave.disabled = btnTest.disabled = !ok;
      return ok;
    }
    Object.keys(f).forEach(function (k) { f[k].addEventListener('input', validate); f[k].addEventListener('change', validate); });

    function showStatus(st) {
      statusEl.textContent = statusLine(st);
      statusEl.title = statusEl.textContent;
      issuesEl.replaceChildren(issues(st));
      btnClone.classList.toggle('hidden', !(st && !st.isRepo && st.emptyFolder));
    }
    function loadStatus() {
      return api('GET', base + '/status').then(showStatus).catch(function (e) { statusEl.textContent = e.message; });
    }
    function loadBranches() {
      return api('GET', base + '/branches').then(function (b) {
        var seen = {};
        datalist.replaceChildren();
        (b.local || []).concat(b.remote || []).forEach(function (name) {
          if (seen[name]) return; seen[name] = 1;
          datalist.appendChild(h('option', { value: name }));
        });
        if (!f.baseBranch.value && !project.git) f.baseBranch.placeholder = (b.local || []).indexOf('main') >= 0 ? 'main' : (b.current || 'main');
      }).catch(function () { /* optional */ });
    }

    btnTest.addEventListener('click', function () {
      if (!validate()) return;
      busy(btnTest, true, 'Testing…'); msg(note, ''); result.replaceChildren();
      api('POST', base + '/test', { git: values() }).then(function (r) {
        var ul = h('ul', { cls: 'gitui-checks' });
        r.checks.forEach(function (c) {
          var icon = c.status === 'ok' ? '✔' : c.status === 'warn' ? '⚠' : '✗';
          ul.appendChild(h('li', { cls: c.status }, h('span', { cls: 'gitui-ico', text: icon }), h('span', null, h('span', { text: c.label }), c.detail ? h('small', { text: ' ' + c.detail }) : null)));
        });
        result.replaceChildren(ul);
        msg(note, r.ok ? 'All checks passed.' : 'Some checks failed: see above.', r.ok ? 'ok' : 'err');
      }).catch(function (e) { msg(note, e.message, 'err'); }).then(function () { busy(btnTest, false); });
    });

    btnSave.addEventListener('click', function () {
      if (!validate()) return;
      busy(btnSave, true, 'Saving…'); msg(note, '');
      api('PUT', base, { git: values() }).then(function (r) {
        cfg = r.git || {}; project.git = r.git;
        btnOff.classList.remove('hidden');
        showStatus(r.status);
        msg(note, 'Saved.' + (r.warnings && r.warnings.length ? ' ' + r.warnings.join(' ') : ''), r.warnings && r.warnings.length ? 'warn' : 'ok');
        if (opts.onSaved) opts.onSaved(r.git);
      }).catch(function (e) { msg(note, e.message, 'err'); }).then(function () { busy(btnSave, false); validate(); });
    });

    btnOff.addEventListener('click', function () {
      if (!confirm('Turn off git settings for ' + project.name + '? The repository itself is not changed.')) return;
      api('PUT', base, { git: null }).then(function () {
        cfg = {}; project.git = null; btnOff.classList.add('hidden');
        msg(note, 'Git settings turned off.', 'ok');
        if (opts.onSaved) opts.onSaved(null);
      }).catch(function (e) { msg(note, e.message, 'err'); });
    });

    btnClone.addEventListener('click', function () {
      if (!validate()) return;
      var v = values();
      if (!v.remoteUrl) { msg(note, 'Enter the remote URL first.', 'err'); f.remoteUrl.focus(); return; }
      if (!confirm('Clone ' + v.remoteUrl + ' into ' + project.repoPath + '?')) return;
      busy(btnClone, true, 'Cloning…'); msg(note, '');
      api('POST', base + '/clone', { git: v }).then(function (r) {
        cfg = r.git || cfg; project.git = r.git; btnOff.classList.remove('hidden');
        showStatus(r.status); loadBranches();
        msg(note, 'Cloned' + (r.branch ? ' (on ' + r.branch + ')' : '') + '.', 'ok');
        if (opts.onSaved) opts.onSaved(r.git);
      }).catch(function (e) { msg(note, e.message, 'err'); }).then(function () { busy(btnClone, false); });
    });

    validate(); loadStatus(); loadBranches();
    return { refresh: function () { loadStatus(); loadBranches(); }, values: values, validate: validate, destroy: function () { root.remove(); } };
  }

  // ---------- run (Changes tab) box ----------
  function mountRun(container, run) {
    var base = '/api/runs/' + encodeURIComponent(run.id) + '/git';
    var root = h('div', { cls: 'gitui gitui-run' });
    container.appendChild(root);
    var info = null, chatFiles = null;

    function render() {
      root.replaceChildren();
      if (!info) { root.appendChild(h('div', { cls: 'muted', text: 'Loading git…' })); return; }
      if (!info.isRepo) { root.appendChild(h('div', { cls: 'muted', text: 'Not a git repository: commit and push are unavailable.' })); return; }
      var branch = info.currentBranch || (info.detached ? 'detached HEAD' : '?');
      var head = h('div', { cls: 'gitui-head' },
        h('span', { cls: 'muted', text: 'Branch' }), h('b', { cls: 'gitui-branch', text: info.branch || branch }),
        h('span', { cls: 'gitui-status muted', text: [
          info.branch && info.base ? 'from ' + info.base : (info.configured && info.branchMode === 'per-chat' ? 'no chat branch' : 'current branch'),
          info.dirty ? info.dirtyCount + ' uncommitted' : 'no diff',
          info.ahead != null ? '↑' + info.ahead + ' ↓' + info.behind : (info.aheadOfBase != null ? info.aheadOfBase + ' commit(s) not pushed' : (info.hasOrigin ? 'not pushed yet' : 'no origin')),
        ].join(' · ') }));
      root.appendChild(head);
      if (!info.onRunBranch) root.appendChild(h('div', { cls: 'gitui-issue err', text: '✗ The repository is on ' + branch + ', but this chat works on ' + info.branch + '.' }));
      if (info.protected) root.appendChild(h('div', { cls: 'gitui-issue warn', text: '⚠ ' + branch + ' is a protected branch: you will be asked to confirm.' }));
      if (info.running) root.appendChild(h('div', { cls: 'gitui-issue warn', text: '⚠ Claude is still working: commit when it finishes.' }));
      if (info.originMatches === false) root.appendChild(h('div', { cls: 'gitui-issue err', text: '✗ origin does not match the project\'s remote URL: push is blocked.' }));

      var input = h('input', { type: 'text', maxlength: '500', cls: 'gitui-commit-msg', 'aria-label': 'Commit message' });
      input.value = root.dataset.draft || info.suggestedMessage || '';
      input.addEventListener('input', function () { root.dataset.draft = input.value; });
      var only = null;
      if (chatFiles && chatFiles.length && info.dirty) {
        only = h('input', { type: 'checkbox', checked: true });
        root.appendChild(h('label', { cls: 'check gitui-only' }, only, ' Only the ' + chatFiles.length + ' file' + (chatFiles.length === 1 ? '' : 's') + ' this chat changed'));
      }
      var out = h('div', { cls: 'gitui-msg' });
      var bCommit = h('button', { type: 'button', cls: 'small primary', text: 'Commit changes', disabled: !info.dirty || info.running || !info.onRunBranch });
      var bPush = h('button', { type: 'button', cls: 'small secondary', text: 'Push', disabled: !info.hasOrigin || info.running || !info.onRunBranch || info.originMatches === false });
      root.appendChild(h('div', { cls: 'gitui-commit' }, input, bCommit, bPush));
      root.appendChild(out);
      if (info.commits && info.commits.length) {
        var last = info.commits[info.commits.length - 1];
        root.appendChild(h('div', { cls: 'gitui-last muted', text: 'Last commit ' + last.short + ' · ' + last.message + (info.pushedAt && info.pushedAt > last.at ? ' · pushed' : '') }));
      }

      function act(btn, path, body, question, label) {
        if (!confirm(question)) return;
        busy(btn, true, label); msg(out, '');
        var go = function (b) {
          return api('POST', base + path, b).then(function (r) {
            info = r.info || info; root.dataset.draft = '';
            var text = path === '/commit' ? 'Committed ' + r.short + ' on ' + r.branch + ' (' + r.files + ' file' + (r.files === 1 ? '' : 's') + ').' : r.message;
            render(); msg(root.querySelector('.gitui-msg'), text, 'ok');
          }).catch(function (e) {
            if (e.code === 'PROTECTED_BRANCH' && !b.allowBase && confirm(e.message + '\n\nContinue on this branch anyway?')) return go(Object.assign({}, b, { allowBase: true }));
            busy(btn, false); msg(out, e.message, 'err');
          });
        };
        return go(body);
      }
      bCommit.addEventListener('click', function () {
        var m = input.value.trim();
        if (!m) { msg(out, 'Write a commit message.', 'err'); input.focus(); return; }
        if (m.length > 500) { msg(out, 'Commit message is limited to 500 characters.', 'err'); return; }
        var body = { message: m };
        if (only && only.checked) body.paths = chatFiles;
        act(bCommit, '/commit', body, 'Commit ' + (body.paths ? body.paths.length + ' file(s)' : 'all changes') + ' on ' + branch + '?\n\n' + m, 'Committing…');
      });
      bPush.addEventListener('click', function () {
        act(bPush, '/push', {}, 'Push ' + branch + ' to origin?', 'Pushing…');
      });
    }

    function refresh() {
      return Promise.all([
        api('GET', base),
        api('GET', '/api/runs/' + encodeURIComponent(run.id) + '/changes?scope=chat').catch(function () { return null; }),
      ]).then(function (r) {
        info = r[0];
        var ch = r[1];
        chatFiles = null;
        if (ch && ch.mode === 'git' && Array.isArray(ch.files) && ch.files.length) {
          var set = {};
          ch.files.forEach(function (x) { if (x.path) set[x.path] = 1; if (x.oldPath) set[x.oldPath] = 1; });
          chatFiles = Object.keys(set);
        }
        render();
      }).catch(function (e) { root.replaceChildren(h('div', { cls: 'gitui-msg err', text: e.message })); });
    }
    render(); refresh();
    return { refresh: refresh, destroy: function () { root.remove(); } };
  }

  window.GitUI = { mountProject: mountProject, mountRun: mountRun, validate: { remote: checkRemote, branch: checkBranch, prefix: checkPrefix } };
})();
