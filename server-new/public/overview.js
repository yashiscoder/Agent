/* Chat Overview and Report tabs.
   Overview: who is working on what right now, what waits for you, and the agents working now, as cards (steps are in the flow above) instead
   of a log. Built from the chat summary (no extra requests), redrawn on every update and once a second.
   Report: what the chat completed (GET /api/runs/:id/report): agents, changed files, testing (and why tests failed),
   lessons learned, screenshots. Download as Markdown.
   Uses app.js globals at call time: $, $$, esc, api, toast, fail, selectTab, setStageFilter, agentMeta, permLabel. */
(function () {
  'use strict';

  const dur = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    return m < 60 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
  };
  const stageTime = (s) => (s.startedAt ? dur((s.endedAt || Date.now()) - s.startedAt) : '');
  const tokens = (u) => (u ? (u.input || 0) + (u.output || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0) : 0);
  const STATUS = {
    running: { t: 'working', c: 'run', i: '●' }, done: { t: 'done', c: 'ok', i: '✓' }, failed: { t: 'failed', c: 'bad', i: '✗' },
    input: { t: 'needs you', c: 'need', i: '?' }, stopped: { t: 'stopped', c: 'muted', i: '■' }, interrupted: { t: 'interrupted', c: 'bad', i: '!' },
    pending: { t: 'queued', c: 'muted', i: '○' },
  };
  const st = (s) => STATUS[s] || { t: s, c: 'muted', i: '·' };
  const verdictCls = (v) => (/FAIL|CHANGES/.test(v || '') ? 'bad' : v ? 'ok' : '');
  const shotUrl = (runId, f) => `/api/runs/${encodeURIComponent(runId)}/shots/${encodeURIComponent(f)}`;
  // The evidence image (header with work item, result and caption) when the server made one; a marked copy replaces its plain original.
  const shown = (list) => { const stems = new Set((list || []).map((x) => x.file.replace(/\.[a-z]+$/i, ''))); return (list || []).filter((x) => !stems.has(`${x.file.replace(/\.[a-z]+$/i, '')}-marked`)); };
  const shotsHtml = (runId, list) => (shown(list).length ? `<div class="ov-shots">${shown(list).map((x) => `<a href="${shotUrl(runId, x.evidence || x.file)}" target="_blank" rel="noopener" title="${esc(x.caption)}"><img src="${shotUrl(runId, x.evidence || x.file)}" alt="${esc(x.caption || 'Screenshot')}" loading="lazy"><span>${esc(x.caption)}</span></a>`).join('')}</div>` : '');

  function headline(run) {
    const f = run.flow;
    const live = (f?.stages || []).filter((s) => !s.supersededBy);
    const working = live.filter((s) => s.status === 'running');
    const asking = live.filter((s) => s.status === 'input');
    if (asking.length || (!f && run.needsInput)) return { c: 'need', t: 'Waiting for your answer', sub: asking.length ? asking.map((s) => s.name).join(', ') + ' asked a question' : 'Claude asked a question' };
    if (working.length) return { c: 'run', t: `${working.length} agent${working.length > 1 ? 's' : ''} working`, sub: working.map((s) => s.name + (s.label ? ` (${s.label})` : '')).join(', ') };
    if (run.status === 'running') return { c: 'run', t: f?.busy ? f.busy : 'Working', sub: f ? 'between steps' : 'Claude is working' };
    if (f?.awaiting) return { c: 'need', t: `Waiting for your OK: ${f.awaiting.label}`, sub: 'Click Continue in the header to go on' };
    if (f?.done) return f.note ? { c: 'warn', t: 'Finished with open problems', sub: f.note } : { c: 'ok', t: 'Completed', sub: 'Every step finished. See the Report tab.' };
    if (run.status === 'failed' || run.status === 'interrupted') return { c: 'bad', t: 'Stopped with an error', sub: 'Use Retry, or reply to an agent' };
    if (run.status === 'stopped') return { c: 'muted', t: 'Stopped', sub: '' };
    if (run.status === 'pending') return { c: 'muted', t: 'Not started yet', sub: '' };
    return { c: 'ok', t: f ? 'Idle' : 'Claude answered', sub: f ? '' : 'Reply in the Live log tab to continue' };
  }

  function card(run, s, big) {
    const x = st(s.status);
    const tok = tokens(s.usage);
    return `<button type="button" class="ov-card ${x.c}${big ? ' big' : ''}" data-ov-stage="${esc(s.id)}" title="Open ${esc(s.name)}'s log">
      <span class="ov-card-top"><span class="ov-ico" aria-hidden="true">${esc(s.icon || agentMeta(s.agent).icon || '🤖')}</span>
        <span class="ov-card-n"><b>${esc(s.name)}</b>${s.label ? `<small>${esc(s.label)}</small>` : ''}</span>
        <span class="ov-st ${x.c}">${s.status === 'running' ? '<span class="ov-pulse" aria-hidden="true"></span>' : x.i} ${x.t}</span></span>
      ${s.status === 'running' ? `<span class="ov-act">${esc(s.activity || 'thinking…')}</span>` : ''}
      <span class="ov-meta">${[stageTime(s), tok ? `${tok.toLocaleString()} tok` : '', s.files?.length ? `${s.files.length} file${s.files.length > 1 ? 's' : ''}` : '',
        s.memoryUsed ? `📒 ${s.memoryUsed} lesson${s.memoryUsed > 1 ? 's' : ''}` : '', s.memoryLearned ? `+${s.memoryLearned} learned` : '',
        s.screenshots?.length ? `📸 ${s.screenshots.length}` : ''].filter(Boolean).map(esc).join(' · ')}</span>
      ${s.verdict ? `<span class="ov-verdict ${verdictCls(s.verdict)}">${esc(cleanVerdict(s.verdict))}</span>` : ''}
      ${s.skillsApplied && big ? `<span class="ov-skills">🧠 ${esc(s.skillsApplied)}</span>` : ''}
    </button>`;
  }

  function render(run) {
    const box = $('#overviewPane');
    if (!box || !run) return;
    const f = run.flow;
    const h = headline(run);
    if (!f) {
      const x = st(run.status === 'running' ? 'running' : run.needsInput ? 'input' : run.status === 'failed' ? 'failed' : 'done');
      box.innerHTML = `<div class="ov-head ${h.c}"><span class="ov-dot" aria-hidden="true"></span><div><b>${esc(h.t)}</b><small>${esc(h.sub)}</small></div></div>
        <div class="ov-grid"><div class="ov-card big ${x.c}"><span class="ov-card-top"><span class="ov-ico" aria-hidden="true">✳️</span><span class="ov-card-n"><b>Claude</b><small>single chat</small></span><span class="ov-st ${x.c}">${run.status === 'running' ? '<span class="ov-pulse" aria-hidden="true"></span>' : x.i} ${x.t}</span></span></div></div>
        <p class="muted ov-note">This is a single chat with one Claude. Multi-agent chats show every agent and step here.</p>`;
      return;
    }
    const all = f.stages || [];
    const live = all.filter((s) => !s.supersededBy);
    const working = live.filter((s) => s.status === 'running');
    const asking = live.filter((s) => s.status === 'input');
    const count = (k) => live.filter((s) => s.status === k).length;
    const retried = all.length - live.length;
    box.innerHTML = `
      <div class="ov-head ${h.c}"><span class="ov-dot" aria-hidden="true"></span><div><b>${esc(h.t)}</b><small>${esc(h.sub)}</small></div>
        <span class="ov-counts">${[['working', count('running'), 'run'], ['done', count('done'), 'ok'], ['need you', count('input'), 'need'], ['failed', count('failed') + count('interrupted'), 'bad']]
          .filter(([, n]) => n).map(([t, n, c]) => `<span class="ov-count ${c}"><b>${n}</b> ${t}</span>`).join('')}${retried ? `<span class="ov-count"><b>${retried}</b> retried / fix loops</span>` : ''}</span></div>
      ${asking.length ? `<section class="ov-sec"><h3>Needs you</h3><div class="ov-grid">${asking.map((s) => card(run, s, true)).join('')}</div></section>` : ''}
      <section class="ov-sec"><h3>Working now</h3>${working.length ? `<div class="ov-grid">${working.map((s) => card(run, s, true)).join('')}</div>`
        : `<p class="muted ov-note">${run.status === 'running' ? esc(f.busy || 'Between steps…') : 'No agent is working right now.'}</p>`}</section>
      ${live.some((s) => s.screenshots?.length) ? `<section class="ov-sec"><h3>Screenshots</h3>${live.filter((s) => s.screenshots?.length).map((s) => `<p class="muted small">${esc(s.name)}</p>${shotsHtml(run.id, s.screenshots)}`).join('')}</section>` : ''}
      ${f.shots ? `<p class="muted ov-note">📸 Tester screenshots: ${f.shots.on ? 'on' : 'off'} (${esc(f.shots.why)}).</p>` : ''}`;
    for (const b of $$('[data-ov-stage]', box)) b.onclick = () => { selectTab('log'); setStageFilter(b.dataset.ovStage); };
  }

  // ---------- readable agent text ----------
  // Agent results are Markdown with code fences, JSON handoff blocks, "VERDICT: …" lines and <ticket-comment> tags.
  // rich() turns that into a plain document: Markdown rendered, JSON as key/value rows (raw JSON behind "Show raw data"),
  // status lines as pills. Everything is escaped first; only http(s) links become links.
  const ACRONYMS = new Set(['id', 'ids', 'url', 'urls', 'api', 'ui', 'ux', 'pr', 'qa', 'json', 'sql', 'html', 'css', 'http', 'https', 'js', 'ts', 'db', 'ci', 'cd', 'uat', 'sla', 'vin']);
  const humanKey = (k) => {
    const words = String(k).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_\-.]+/g, ' ').trim().split(/\s+/).filter(Boolean)
      .map((w) => (ACRONYMS.has(w.toLowerCase()) ? (w.toLowerCase() === 'ids' ? 'IDs' : w.toLowerCase() === 'urls' ? 'URLs' : w.toUpperCase()) : w.toLowerCase()));
    if (!words.length) return String(k);
    if (words[0] === words[0].toLowerCase()) words[0] = words[0][0].toUpperCase() + words[0].slice(1);
    return words.join(' ');
  };
  // "NEEDS_CLARIFICATION" -> "Needs clarification"; other text unchanged.
  const humanWord = (v) => (/^[A-Z][A-Z0-9]*(?:[_ -][A-Z0-9]+)*$/.test(String(v).trim()) && String(v).trim().length > 2 ? humanKey(String(v).trim().toLowerCase()) : String(v));
  const cleanVerdict = (v) => humanWord(String(v || '').replace(/[*`]/g, '').replace(/_/g, ' ').trim()).replace(/\s+/g, ' ');
  const tone = (v) => {
    const s = String(v).toUpperCase();
    if (/FAIL|REJECT|CHANGES|BLOCK|ERROR|NOT[ _]?OK|DENIED|BROKEN/.test(s)) return 'bad';
    if (/NEED|PARTIAL|WAIT|PENDING|CLARIF|UNSURE|UNKNOWN|SKIP|WARN|MEDIUM|LOW/.test(s)) return 'warn';
    if (/PASS|APPROV|OK\b|DONE|COMPLETE|SUCCESS|READY|LGTM|HIGH|YES|GREEN/.test(s)) return 'ok';
    return '';
  };

  function inl(src) {
    const keep = [];
    const put = (h) => `\u0000${keep.push(h) - 1}\u0000`;
    const link = (url, text) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${text}</a>`;
    let t = String(src ?? '').replace(/\u0000/g, '');
    t = t.replace(/`([^`\n]+)`/g, (_, c) => put(`<code>${esc(c)}</code>`));
    t = t.replace(/\[([^\]\n]+)\]\(\s*<?(https?:\/\/[^\s)>]+)>?\s*\)/g, (_, txt, url) => put(link(url, esc(txt))));
    t = t.replace(/\bhttps?:\/\/[^\s<>()"'`]*[^\s<>()"'`.,;:!?*_]/g, (u) => put(link(u, esc(u))));
    t = esc(t)
      .replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^\w])__(?=\S)([^\n]*?\S)__(?!\w)/g, '$1<strong>$2</strong>')
      .replace(/(^|[^*\w])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![*\w])/g, '$1<em>$2</em>')
      .replace(/(^|[^\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?!\w)/g, '$1<em>$2</em>')
      .replace(/~~(?=\S)([^\n]*?\S)~~/g, '<del>$1</del>');
    return t.replace(/\u0000(\d+)\u0000/g, (_, i) => keep[+i]);
  }

  // ---- JSON as a readable summary ----
  const CLIP = 280;
  function longText(s) {
    const str = String(s);
    if (str.length <= CLIP && !str.includes('\n')) return inl(str);
    if (str.length <= CLIP) return `<div class="rt-mini">${blocks(str)}</div>`;
    const cut = str.slice(0, CLIP).replace(/\s+\S*$/, '');
    return `<details class="rt-more"><summary><span class="rt-short">${inl(cut.replace(/\n+/g, ' '))}…</span><span class="rt-toggle"></span></summary><div class="rt-mini">${blocks(str)}</div></details>`;
  }
  const scalar = (v) => (v === null || v === undefined || v === '' ? '<span class="rt-none">—</span>'
    : typeof v === 'boolean' ? `<span class="rt-pill">${v ? 'Yes' : 'No'}</span>`
      : typeof v === 'number' ? esc(v.toLocaleString())
        : /^(?:[a-z]+(?:_[a-z]+)+|[A-Z]+(?:_[A-Z]+)+)$/.test(v) ? esc(humanKey(v.toLowerCase())) : longText(v)); // ready_for_review -> Ready for review
  const isScalar = (v) => v === null || typeof v !== 'object';
  const TITLE_KEYS = ['title', 'name', 'label', 'summary', 'task', 'file', 'path', 'id', 'key'];
  function dataView(v, depth = 0) {
    if (isScalar(v)) return scalar(v);
    if (depth > 6) return `<code>${esc(JSON.stringify(v).slice(0, 200))}</code>`;
    if (Array.isArray(v)) {
      if (!v.length) return '<span class="rt-none">none</span>';
      if (v.every(isScalar)) return `<ul class="rt-list">${v.map((x) => `<li>${scalar(x)}</li>`).join('')}</ul>`;
      // a list of flat records with the same few fields: a table
      const keys = [...new Set(v.flatMap((x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.keys(x) : ['\u0001'])))];
      if (!keys.includes('\u0001') && keys.length <= 5 && v.length <= 30 && v.every((x) => Object.values(x).every((y) => isScalar(y) && String(y ?? '').length < 160))) {
        return `<div class="rt-tablewrap"><table class="rt-table"><thead><tr>${keys.map((k) => `<th>${esc(humanKey(k))}</th>`).join('')}</tr></thead><tbody>${v.map((x) => `<tr>${keys.map((k) => `<td>${scalar(x[k])}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
      }
      return `<ol class="rt-items">${v.map((x) => {
        if (isScalar(x) || Array.isArray(x)) return `<li>${dataView(x, depth + 1)}</li>`;
        const tk = TITLE_KEYS.find((k) => typeof x[k] === 'string' && x[k].length < 140);
        const rest = tk ? Object.fromEntries(Object.entries(x).filter(([k]) => k !== tk)) : x;
        return `<li class="rt-item">${tk ? `<div class="rt-item-t">${inl(x[tk])}</div>` : ''}${Object.keys(rest).length ? dataView(rest, depth + 1) : ''}</li>`;
      }).join('')}</ol>`;
    }
    const entries = Object.entries(v);
    if (!entries.length) return '<span class="rt-none">—</span>';
    return `<dl class="rt-kv">${entries.map(([k, x]) => (isScalar(x) || (Array.isArray(x) && x.every(isScalar))
      ? `<div class="rt-row"><dt>${esc(humanKey(k))}</dt><dd>${dataView(x, depth + 1)}</dd></div>`
      : `<div class="rt-row nested"><dt>${esc(humanKey(k))}</dt><dd>${dataView(x, depth + 1)}</dd></div>`)).join('')}</dl>`;
  }
  const rawBox = (text) => `<details class="rt-raw"><summary>Show raw data</summary><pre>${esc(text)}</pre></details>`;
  function dataBlock(value, rawText, label) {
    return `<div class="rt-data">${label ? `<div class="rt-data-h">${esc(label)}</div>` : ''}${dataView(value)}${rawBox(JSON.stringify(value, null, 2) || rawText)}</div>`;
  }
  const tryJson = (s) => { const t = String(s).trim(); if (!/^[[{]/.test(t)) return undefined; try { return JSON.parse(t); } catch { return undefined; } };

  // ---- code ----
  const LANGS = { bash: 'Command', sh: 'Command', shell: 'Command', zsh: 'Command', console: 'Command', powershell: 'PowerShell', ps1: 'PowerShell', cmd: 'Command',
    js: 'JavaScript', javascript: 'JavaScript', ts: 'TypeScript', typescript: 'TypeScript', jsx: 'JavaScript', tsx: 'TypeScript', py: 'Python', python: 'Python',
    sql: 'SQL', html: 'HTML', xml: 'XML', css: 'CSS', yaml: 'YAML', yml: 'YAML', diff: 'Changes', patch: 'Changes',
    text: 'Text', txt: 'Text', md: 'Markdown', markdown: 'Markdown', java: 'Java', go: 'Go', json: 'Data', memory: 'Notes for memory' };
  function codeBlock(lang, body, cut) {
    const l = (lang || '').toLowerCase();
    const label = LANGS[l] || (l ? l.toUpperCase() : 'Code');
    const lines = body.split('\n');
    const diff = l === 'diff' || l === 'patch';
    const html = diff ? lines.map((x) => `<span class="${/^\+(?!\+\+)/.test(x) ? 'rt-add' : /^-(?!--)/.test(x) ? 'rt-del' : ''}">${esc(x)}</span>`).join('\n') : esc(body);
    return `<div class="rt-code"><div class="rt-code-h"><span>${esc(label)}</span>${cut ? '<span class="rt-none">cut short</span>' : ''}</div><pre><code>${html}</code></pre></div>`;
  }

  // ---- status lines ----
  const STATUS_LINE = /^\s*(?:[-*+]\s+)?[*_]*\s*(CONFIDENCE|NOT[_ ]VERIFIED|VERDICT|PIPELINE[_ ]STATUS|TEST[_ ]RESULT|REVIEW[_ ]RESULT|OVERALL[_ ]STATUS|STATUS|RESULT)\s*[*_]*\s*:\s*[*_]*\s*(.+?)\s*$/i;
  function statusMatch(line) {
    const m = line.match(STATUS_LINE);
    if (!m) return null;
    const key = m[1].toUpperCase().replace(/ /g, '_');
    if ((key === 'STATUS' || key === 'RESULT') && m[1] !== m[1].toUpperCase()) return null; // "Status: …" prose stays prose
    return { key, value: m[2].replace(/[*_]+$/, '').trim() };
  }
  function pill({ key, value }) {
    const label = humanKey(key.toLowerCase());
    if (key === 'NOT_VERIFIED') {
      const none = /^(nothing|none|n\/a|-)\.?$/i.test(value);
      return `<div class="rt-status"><span class="rt-pill ${none ? 'ok' : 'warn'}">${none ? 'Everything verified' : 'Not verified'}</span>${none ? '' : `<span class="rt-why">${inl(value)}</span>`}</div>`;
    }
    if (key === 'CONFIDENCE') {
      const n = value.match(/(\d{1,3}(?:\.\d+)?)\s*%/) || value.match(/^(\d{1,3})(?:\s*\/\s*100)?\b/);
      const score = n ? Math.min(100, +n[1]) : null;
      const word = (value.match(/^(high|medium|low)\b/i) || [])[1];
      const c = score !== null ? (score >= 85 ? 'ok' : score >= 65 ? 'warn' : 'bad') : word ? { high: 'ok', medium: 'warn', low: 'bad' }[word.toLowerCase()] : '';
      const reason = value.replace(n ? n[0] : word || '', '').replace(/^\s*(?:\((?:high|medium|low)\)\s*)?[—–:,;-]*\s*/i, '').trim();
      return `<div class="rt-status"><span class="rt-pill conf ${c}">${esc(label)} <b>${esc(score !== null ? `${score}%` : humanWord(word || value))}</b>${score !== null ? `<i class="rt-meter" style="--v:${score}%"></i>` : ''}</span>${reason ? `<span class="rt-why">${inl(reason)}</span>` : ''}</div>`;
    }
    // "CHANGES_REQUESTED — 2 issues", "PASS (all 12 tests)", "Approved"
    const hm = value.match(/^[A-Z][A-Z0-9_]*(?:[ -][A-Z][A-Z0-9_]*)*\b/);
    const head = hm ? hm[0] : value.length <= 40 ? value : '';
    let reason = value.slice(head.length).trim();
    if (/^\(.*\)$/.test(reason)) reason = reason.slice(1, -1);
    reason = reason.replace(/^[—–:,;-]+\s*/, '').trim();
    return `<div class="rt-status"><span class="rt-pill ${tone(head || value)}">${esc(label)}${head ? ` <b>${esc(cleanVerdict(head))}</b>` : ''}</span>${reason ? `<span class="rt-why">${inl(reason)}</span>` : ''}</div>`;
  }

  // ---- lists ----
  const LIST_ITEM = /^(\s*)([-*+•]|\d{1,3}[.)])\s+(.*)$/;
  function listHtml(items) {
    let i = 0;
    const build = (indent) => {
      const ordered = /\d/.test(items[i].marker);
      const start = ordered ? parseInt(items[i].marker, 10) : 1;
      const out = [];
      while (i < items.length && items[i].indent >= indent) {
        if (items[i].indent === indent && /\d/.test(items[i].marker) !== ordered) break; // bullets then numbers: two lists
        if (items[i].indent > indent && out.length) { out[out.length - 1] = out[out.length - 1].replace(/<\/li>$/, `${build(items[i].indent)}</li>`); continue; }
        let text = items[i].text;
        const box = text.match(/^\[([ xX])\]\s+(.*)$/);
        if (box) text = `<span class="rt-check ${box[1] === ' ' ? '' : 'on'}" aria-hidden="true">${box[1] === ' ' ? '☐' : '☑'}</span> ${inl(box[2])}`;
        else { const s = statusMatch(text); text = s ? pill(s) : inl(text); }
        out.push(`<li>${text}${items[i].more.length ? `<div class="rt-cont">${items[i].more.map(inl).join('<br>')}</div>` : ''}</li>`);
        i++;
      }
      return ordered ? `<ol${start > 1 ? ` start="${start}"` : ''}>${out.join('')}</ol>` : `<ul>${out.join('')}</ul>`;
    };
    const parts = [];
    while (i < items.length) parts.push(build(items[i].indent));
    return `<div class="rt-lists">${parts.join('')}</div>`;
  }

  // ---- blocks ----
  const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;
  const cells = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  function blocks(src, depth = 0) {
    const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let para = [];
    const flush = () => { if (para.length) { out.push(`<p>${para.map(inl).join('<br>')}</p>`); para = []; } };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const t = line.trim();
      let m;
      // ticket comment placeholder
      if ((m = t.match(/^\u0001TC(\d+)\u0001$/))) { flush(); out.push(tickets[+m[1]]); continue; }
      // fenced code / data
      if ((m = line.match(/^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/))) {
        flush();
        const fence = m[1];
        const body = [];
        let j = i + 1;
        while (j < lines.length && !lines[j].trim().startsWith(fence)) body.push(lines[j++]);
        const cut = j >= lines.length;
        i = j;
        const text = body.join('\n').replace(/\s+$/, '');
        if (!text.trim()) continue;
        const lang = m[2].toLowerCase();
        const data = tryJson(text);
        if (data !== undefined && typeof data === 'object' && data !== null) out.push(dataBlock(data, text, lang === 'memory' ? 'Notes for memory' : ''));
        else if (lang === 'json' || lang === 'memory') out.push(`<div class="rt-data"><p class="rt-none">${cut ? 'Data (cut short in this summary)' : 'Data'}</p>${rawBox(text)}</div>`);
        else out.push(codeBlock(lang, text, cut));
        continue;
      }
      if (!t) { flush(); continue; }
      // bare JSON object/array starting on this line
      if (/^[[{]/.test(t) && !para.length) {
        let found = -1;
        let acc = '';
        for (let j = i; j < Math.min(lines.length, i + 400); j++) {
          acc += `${lines[j]}\n`;
          if (/[}\]]\s*,?\s*$/.test(lines[j]) && tryJson(acc) !== undefined) { found = j; break; }
        }
        const v = found >= 0 ? tryJson(acc) : undefined;
        if (v && typeof v === 'object') { out.push(dataBlock(v, acc)); i = found; continue; }
      }
      // headings
      if ((m = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/))) { flush(); const lvl = Math.min(6, m[1].length + 3 + depth); out.push(`<h${Math.min(6, Math.max(4, lvl))} class="rt-h rt-h${m[1].length}">${inl(m[2])}</h${Math.min(6, Math.max(4, lvl))}>`); continue; }
      if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); out.push('<hr class="rt-hr">'); continue; }
      // VERDICT / CONFIDENCE / PIPELINE_STATUS lines -> pills (consecutive ones share a row)
      const s = !LIST_ITEM.test(line) || /^\s*[-*+]\s+[*_]*[A-Z_ ]+[*_]*:/.test(line) ? statusMatch(line) : null;
      if (s) {
        flush();
        const row = [pill(s)];
        while (i + 1 < lines.length && statusMatch(lines[i + 1])) row.push(pill(statusMatch(lines[++i])));
        out.push(`<div class="rt-pills">${row.join('')}</div>`);
        continue;
      }
      // tables
      if (t.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes('-')) {
        flush();
        const head = cells(line);
        const rows = [];
        i += 2;
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
        i--;
        out.push(`<div class="rt-tablewrap"><table class="rt-table"><thead><tr>${head.map((c) => `<th>${inl(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${head.map((_, k) => `<td>${inl(r[k] || '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
        continue;
      }
      // blockquote
      if (/^\s*>/.test(line)) {
        flush();
        const q = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''));
        i--;
        out.push(`<blockquote class="rt-quote">${blocks(q.join('\n'), depth)}</blockquote>`);
        continue;
      }
      // lists (nested by indentation; indented lines continue the item above)
      if ((m = line.match(LIST_ITEM))) {
        flush();
        const items = [];
        while (i < lines.length) {
          const l = lines[i];
          const lm = l.match(LIST_ITEM);
          if (lm) items.push({ indent: lm[1].replace(/\t/g, '  ').length, marker: lm[2], text: lm[3], more: [] });
          else if (l.trim() && /^\s{2,}/.test(l) && !/^\s*(`{3,}|~{3,})/.test(l)) items[items.length - 1].more.push(l.trim());
          else if (!l.trim() && i + 1 < lines.length && LIST_ITEM.test(lines[i + 1])) { /* blank line inside the list */ } else break;
          i++;
        }
        i--;
        out.push(listHtml(items));
        continue;
      }
      para.push(t);
    }
    flush();
    return out.join('');
  }
  let tickets = [];
  /** Agent text (Markdown, fences, JSON, status lines, ticket comments) as safe, readable HTML. */
  function rich(src) {
    const saved = tickets;
    tickets = [];
    let text = String(src ?? '').replace(/\u0001/g, '').replace(/\r\n?/g, '\n');
    text = text.replace(/<ticket-comment\b[^>]*>([\s\S]*?)(?:<\/ticket-comment>|$)/gi, (_, body) => {
      tickets.push(`<div class="rt-ticket"><div class="rt-ticket-h">💬 Comment for the ticket</div>${blocks(body.trim())}</div>`);
      return `\n\u0001TC${tickets.length - 1}\u0001\n`;
    }).replace(/<\/?ticket-comment\b[^>]*>/gi, '');
    const html = blocks(text);
    tickets = saved;
    return `<div class="rt">${html}</div>`;
  }
  // One-line text (failure reasons, lessons): inline Markdown, no backticks or asterisks left.
  const line1 = (s) => { const st = statusMatch(String(s || '')); return st ? pill(st) : inl(s); };

  // The chat's overall confidence (server: run.confidence = { score, level, reasons, unverified }).
  function confidenceHtml(c) {
    if (!c || typeof c.score !== 'number') return '';
    const cls = c.score >= 85 ? 'ok' : c.score >= 65 ? 'warn' : 'bad';
    return `<section class="card rp-sec rp-conf"><h3>How sure the agents are</h3><div class="rt-pills"><div class="rt-status"><span class="rt-pill conf ${cls}">Confidence <b>${esc(c.score)}%</b><i class="rt-meter" style="--v:${Math.max(0, Math.min(100, c.score))}%"></i></span>${c.level ? `<span class="rt-why">${esc(humanWord(c.level))}</span>` : ''}</div></div>
      ${(c.reasons || []).length ? `<ul class="rt-list">${c.reasons.map((r) => `<li>${inl(r)}</li>`).join('')}</ul>` : ''}
      ${(c.unverified || []).length ? `<div class="rp-why"><small>Not verified</small><ul>${c.unverified.map((u) => `<li>${inl(u)}</li>`).join('')}</ul></div>` : ''}</section>`;
  }

  // ---------- report ----------
  /** Human effort vs AI for this chat: each agent's estimate (framework rubric) against its real run time. */
  function effortSection(d) {
    if (!d.effort) return '';
    const h = (x) => (x >= 10 ? `${Math.round(x)} h` : x >= 1 ? `${Math.round(x * 10) / 10} h` : `${Math.max(1, Math.round(x * 60))} min`);
    const t = (ms) => h(ms / 3600000);
    const x = (hours, ms) => (ms > 0 ? `${Math.max(1, Math.round((hours * 3600000) / ms))}×` : '–');
    const rows = d.agents.filter((a) => a.human);
    return `<section class="card rp-sec rp-eff"><h3>Human effort vs AI</h3>
      <div class="rp-eff-top"><div><b>${h(d.effort.humanHours)}</b><span>human estimate</span></div><div><b>${t(d.effort.aiMs)}</b><span>AI time</span></div><div class="good"><b>${x(d.effort.humanHours, d.effort.aiMs)}</b><span>faster</span></div></div>
      <table class="rp-eff-table"><thead><tr><th>Agent</th><th>Human estimate</th><th>AI time</th><th>Faster</th><th>How it was estimated</th></tr></thead><tbody>
      ${rows.map((a) => `<tr><td>${esc(a.icon || '')} ${esc(a.name)}</td><td>${h(a.human.hours)}</td><td>${t(a.human.aiMs)}</td><td>${x(a.human.hours, a.human.aiMs)}</td><td class="muted small">${esc(a.human.basis || '')}</td></tr>`).join('')}</tbody></table>
      <p class="hint">Human estimate = how long a skilled person would need for the same work, reported by each agent with the AI framework's fixed estimation rubric. Review time is not included here (see Usage → Human effort vs AI).</p></section>`;
  }
  let rep ={ id: null, at: 0, updatedAt: 0, md: '', loading: false };
  async function report(run, force = false) {
    const box = $('#reportPane');
    if (!box || !run) return;
    const fresh = rep.id === run.id && rep.updatedAt === run.updatedAt;
    if (!force && (fresh || rep.loading || (rep.id === run.id && Date.now() - rep.at < 3000))) return;
    if (rep.id !== run.id) box.innerHTML = '<p class="muted"><span class="mini-spin"></span> Building the report…</p>';
    rep.loading = true;
    try {
      const res = await api(`/api/runs/${encodeURIComponent(run.id)}/report`);
      if (state.currentId !== run.id) return;
      rep = { id: run.id, at: Date.now(), updatedAt: run.updatedAt, md: res.markdown, loading: false };
      draw(box, run, res.data);
    } catch (e) { box.innerHTML = `<p class="muted">The report could not be built: ${esc(e.message)}</p>`; } finally { rep.loading = false; }
  }

  function draw(box, run, d) {
    const failedChecks = d.checks.filter((c) => c.failed);
    const oc = /Completed$/.test(d.outcome) ? 'ok' : /open problems|Waiting/.test(d.outcome) ? 'warn' : /progress/.test(d.outcome) ? 'run' : 'bad';
    box.innerHTML = `
      <div class="rp-head"><div class="grow"><span class="rp-outcome ${oc}">${esc(d.outcome)}</span><h2>${esc(d.title)}</h2>
        <p class="muted">${d.workflow ? `Workflow "${esc(d.workflow)}" · ` : ''}${new Date(d.createdAt).toLocaleString()}${d.loops ? ` · fix loops ${d.loops.used}/${d.loops.max}` : ''}</p></div>
        <div class="rp-actions"><button type="button" class="secondary small" id="rpCopy">Copy Markdown</button><a class="btn primary small" href="/api/runs/${encodeURIComponent(d.id)}/report.md" download>Download .md</a></div></div>
      <div class="rp-stats">${[['Files changed', d.files.length],
        ['Checks', d.checks.length ? `${d.checks.filter((c) => !c.failed).length} passed · ${failedChecks.length} failed` : 'none'], ['Lessons learned', d.lessons.length]]
        .map(([k, v]) => `<div class="rp-stat"><small>${k}</small><b>${esc(v)}</b></div>`).join('')}</div>
      ${confidenceHtml(d.confidence)}
      ${effortSection(d)}
      <section class="card rp-sec"><h3>Asked</h3><blockquote class="rp-story">${rich(d.story)}</blockquote></section>
      ${d.result ? `<section class="card rp-sec"><h3>Result</h3><div class="rp-text">${rich(d.result)}</div></section>` : ''}
      ${d.agents.length ? `<section class="card rp-sec"><h3>What each agent did</h3>${d.agents.map((a) => `<div class="rp-agent">
          <div class="rp-agent-h"><span aria-hidden="true">${esc(a.icon)}</span><b>${esc(a.name)}</b><span class="ov-st ${st(a.status).c}">${st(a.status).i} ${st(a.status).t}</span>${a.verdict ? `<span class="ov-verdict ${verdictCls(a.verdict)}">${esc(cleanVerdict(a.verdict))}</span>` : ''}${a.attempts > 1 ? `<span class="muted">${a.attempts} attempts</span>` : ''}</div>
          ${a.summary ? `<div class="rp-text">${rich(a.summary)}</div>` : '<p class="muted small">No summary.</p>'}
          ${a.skillsApplied ? `<p class="small">🧠 <b>Skills applied:</b> ${esc(a.skillsApplied)}</p>` : ''}
          ${shotsHtml(d.id, a.screenshots)}</div>`).join('')}</section>` : ''}
      ${d.checks.length ? `<section class="card rp-sec"><h3>Testing and review</h3><ul class="rp-checks">${d.checks.map((c) => `<li class="${c.failed ? 'bad' : 'ok'}${c.fixedLater ? ' old' : ''}">
          <b>${esc(c.icon)} ${esc(c.name)}</b> <span class="ov-verdict ${verdictCls(c.verdict)}">${esc(cleanVerdict(c.verdict))}</span>${c.fixedLater ? ' <span class="muted">· fixed in a later loop</span>' : ''}
          ${c.reasons.length ? `<div class="rp-why"><small>Why it failed</small><ul>${c.reasons.map((r) => `<li>${line1(r)}</li>`).join('')}</ul></div>` : ''}
          ${c.lessons.length ? `<div class="rp-why"><small>${d.lessons.length ? 'Lesson for the Developer (saved in its memory)' : 'Suggested lesson for the Developer (not saved: these agents have no memory)'}</small><ul>${c.lessons.map((r) => `<li>${line1(r)}</li>`).join('')}</ul></div>` : ''}</li>`).join('')}</ul></section>` : ''}
      <section class="card rp-sec"><h3>Changed files</h3>${d.files.length ? `<ul class="rp-files">${d.files.map((x) => `<li><code>${esc(x.path)}</code>${x.status === 'A' ? ' <span class="dp-badge">new</span>' : x.status === 'D' ? ' <span class="dp-badge">deleted</span>' : ''}${x.add === null || x.add === undefined ? '' : ` <span class="muted">+${x.add} −${x.del}</span>`}</li>`).join('')}</ul>` : '<p class="muted">No file changes were recorded.</p>'}</section>
      ${d.openProblems ? `<section class="card rp-sec bad"><h3>Open problems</h3><div class="rp-text">${rich(d.openProblems)}</div></section>` : ''}
      ${d.lessons.length ? `<section class="card rp-sec"><h3>Learned in this chat</h3><p class="muted small">Saved in the agents' memory for this project (see the <a href="#/memory${d.projectId ? `?project=${encodeURIComponent(d.projectId)}` : ''}">Memory</a> page).</p><ul>${d.lessons.map((l) => `<li><b>${esc(agentMeta(l.agent).name || l.agent)}:</b> ${inl(l.text)}${l.from ? ` <span class="muted">(from ${esc(l.from)})</span>` : ''}</li>`).join('')}</ul></section>` : ''}
      ${d.deploys.length ? `<section class="card rp-sec"><h3>Deployments</h3><ul>${d.deploys.map((x) => `<li>${esc(x.name)}: ${esc(x.status)}${x.error ? ` <span class="muted">(${esc(x.error)})</span>` : ''}</li>`).join('')}</ul></section>` : ''}`;
    $('#rpCopy').onclick = () => navigator.clipboard.writeText(rep.md).then(() => toast('Report copied as Markdown'), fail);
  }

  window.RunOverview = { render, report, richText: rich };
})();
