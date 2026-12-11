/* AGENTOVIX: DiffView, a VS Code-like unified-diff viewer.
   Zero dependencies. Exposes window.DiffView = { parse, render, renderSummary, openModal }.
   All diff content is untrusted: every piece of text goes through esc() before reaching innerHTML. */
(function (global) {
  'use strict';

  /* ================================================================ helpers */
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC[c]); }
  function int(n) { n = Number(n); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; }
  const MINUS = '−';
  const STATUS_NAME = { A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed' };
  function normStatus(s) { s = String(s || '').charAt(0).toUpperCase(); return s === 'C' ? 'A' : (STATUS_NAME[s] ? s : 'M'); }
  function splitPath(p) { p = String(p || ''); const i = p.lastIndexOf('/'); return i < 0 ? ['', p] : [p.slice(0, i + 1), p.slice(i + 1)]; }

  /* ================================================================ parser */
  const TRUNC_RE = /^\s*(?:…|\.\.\.)\s*diff truncated\s*(?:…|\.\.\.)?\s*$/i;
  const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

  // Decode a git C-style quoted path ("a/sp ace.txt", "\303\251t\303\251.txt"). Returns [value, restOfString].
  function readQuoted(s) {
    const bytes = []; let i = 1;
    const pushStr = (str) => { const b = utf8(str); for (let k = 0; k < b.length; k++) bytes.push(b[k]); };
    for (; i < s.length; i++) {
      const c = s[i];
      if (c === '"') { i++; break; }
      if (c === '\\' && i + 1 < s.length) {
        const n = s[i + 1];
        if (/[0-7]/.test(n)) { const m = /^[0-7]{1,3}/.exec(s.slice(i + 1)); bytes.push(parseInt(m[0], 8) & 255); i += m[0].length; continue; }
        const map = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', a: '\x07', b: '\b', f: '\f', v: '\v' };
        pushStr(map[n] != null ? map[n] : n); i++; continue;
      }
      pushStr(c);
    }
    return [fromUtf8(bytes), s.slice(i)];
  }
  function utf8(str) {
    const out = []; const e = unescape(encodeURIComponent(str)); // eslint-disable-line
    for (let i = 0; i < e.length; i++) out.push(e.charCodeAt(i));
    return out;
  }
  function fromUtf8(bytes) {
    let s = ''; for (let i = 0; i < bytes.length; i++) s += '%' + (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    try { return decodeURIComponent(s); } catch (e) { return bytes.map((b) => String.fromCharCode(b)).join(''); }
  }
  // Path on a ---/+++ line: quoted, or raw up to a TAB (timestamps / git's trailing tab for names with spaces).
  function hdrPath(s) {
    if (s.startsWith('"')) return readQuoted(s)[0];
    const t = s.indexOf('\t'); return t >= 0 ? s.slice(0, t) : s.replace(/\s+$/, '');
  }
  // "a/x b/x" after "diff --git ", possibly quoted, possibly with spaces in names.
  function gitPaths(rest) {
    let a, b;
    if (rest.startsWith('"')) { const r = readQuoted(rest); a = r[0]; b = r[1].replace(/^ /, ''); b = b.startsWith('"') ? readQuoted(b)[0] : b; }
    else if (/ "/.test(rest) && rest.endsWith('"')) { const k = rest.indexOf(' "'); a = rest.slice(0, k); b = readQuoted(rest.slice(k + 1))[0]; }
    else {
      const half = (rest.length - 1) / 2;
      if (Number.isInteger(half) && rest[half] === ' ' && rest.slice(0, half).replace(/^[^/]*\//, '') === rest.slice(half + 1).replace(/^[^/]*\//, '')) { a = rest.slice(0, half); b = rest.slice(half + 1); }
      else { const k = rest.indexOf(' b/'); if (k >= 0) { a = rest.slice(0, k); b = rest.slice(k + 1); } else { const sp = rest.indexOf(' '); a = sp < 0 ? rest : rest.slice(0, sp); b = sp < 0 ? rest : rest.slice(sp + 1); } }
    }
    return [a, b];
  }
  function stripPair(o, n) {
    // Standard a/ b/ prefixes; mnemonic prefixes (i/ w/ c/ o/) when both sides carry a one-letter prefix.
    const one = /^[a-z]\//;
    if (o != null && n != null && one.test(o) && one.test(n) && !(o.startsWith('a/') && n.startsWith('b/'))) return [o.slice(2), n.slice(2)];
    return [o != null && o.startsWith('a/') ? o.slice(2) : o, n != null && n.startsWith('b/') ? n.slice(2) : n];
  }

  function parse(text) {
    const raw = [];
    if (text == null) return [];
    try { text = typeof text === 'string' ? text : String(text); } catch (e) { return []; }
    try { parseInto(text, raw); } catch (e) { /* return what we have */ }
    const out = [];
    for (const r of raw) { try { out.push(finalize(r)); } catch (e) { /* skip broken entry */ } }
    return out;
  }

  function parseInto(text, files) {
    const lines = text.split(/\r\n|\n|\r(?!\n)/);
    let cur = null, hunk = null, remOld = 0, remNew = 0, oldNo = 0, newNo = 0, lastLine = null;
    const start = (git) => {
      cur = { git, gitOld: null, gitNew: null, hdrOld: undefined, hdrNew: undefined, isNew: false, isDel: false, renameFrom: null, renameTo: null,
        copyFrom: null, copyTo: null, binary: false, add: 0, del: 0, hunks: [], truncated: false };
      files.push(cur); hunk = null; remOld = remNew = 0; lastLine = null;
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (i === lines.length - 1 && line === '') break;
      if (TRUNC_RE.test(line)) { if (cur) cur.truncated = true; else files.truncatedEarly = true; hunk = null; remOld = remNew = 0; continue; }
      if (hunk && (remOld > 0 || remNew > 0)) {
        const c = line.charAt(0); let l = null;
        if (c === ' ' || (line === '' && remOld > 0 && remNew > 0)) { l = { type: 'ctx', text: line.slice(1), oldNo: oldNo++, newNo: newNo++ }; remOld--; remNew--; }
        else if (c === '-' && remOld > 0) { l = { type: 'del', text: line.slice(1), oldNo: oldNo++, newNo: null }; remOld--; cur.del++; }
        else if (c === '+' && remNew > 0) { l = { type: 'add', text: line.slice(1), oldNo: null, newNo: newNo++ }; remNew--; cur.add++; }
        else if (c === '\\') { hunk.lines.push({ type: 'meta', text: line.slice(1).trim(), oldNo: null, newNo: null }); if (lastLine) lastLine.noeol = true; continue; }
        if (l) { hunk.lines.push(l); lastLine = l; continue; }
        remOld = remNew = 0; // unexpected line: hunk is over, treat as header text below
      }
      if (line.charAt(0) === '\\' && hunk) { hunk.lines.push({ type: 'meta', text: line.slice(1).trim(), oldNo: null, newNo: null }); if (lastLine) lastLine.noeol = true; continue; }
      if (line.startsWith('diff --git ')) { start(true); const p = gitPaths(line.slice(11)); cur.gitOld = p[0]; cur.gitNew = p[1]; continue; }
      if (/^diff (--cc|--combined) /.test(line)) { start(true); cur.gitOld = cur.gitNew = 'a/' + line.replace(/^diff --\w+ /, ''); continue; }
      if (line.startsWith('diff ') && !line.startsWith('diff --git')) { start(false); continue; }
      if (line.startsWith('--- ') && i + 1 < lines.length && lines[i + 1].startsWith('+++ ')) {
        if (!cur || cur.hunks.length || cur.hdrOld !== undefined || cur.binary) start(false);
        cur.hdrOld = hdrPath(line.slice(4)); cur.hdrNew = hdrPath(lines[i + 1].slice(4)); i++; continue;
      }
      if (!cur) continue;
      if (line.startsWith('@@')) {
        const m = HUNK_RE.exec(line); if (!m) continue;
        hunk = { header: line, oldStart: +m[1], oldLines: m[2] == null ? 1 : +m[2], newStart: +m[3], newLines: m[4] == null ? 1 : +m[4], section: m[5] || '', lines: [] };
        remOld = hunk.oldLines; remNew = hunk.newLines; oldNo = hunk.oldStart; newNo = hunk.newStart; lastLine = null;
        cur.hunks.push(hunk); continue;
      }
      if (cur.hunks.length) continue; // stray text between hunks
      let m;
      if (line.startsWith('new file mode')) { cur.isNew = true; cur.newMode = line.slice(14).trim(); }
      else if (line.startsWith('deleted file mode')) { cur.isDel = true; cur.oldMode = line.slice(18).trim(); }
      else if (line.startsWith('old mode ')) cur.oldMode = line.slice(9).trim();
      else if (line.startsWith('new mode ')) cur.newMode = line.slice(9).trim();
      else if ((m = /^(?:dis)?similarity index (\d+)%/.exec(line))) cur.similarity = +m[1];
      else if (line.startsWith('rename from ')) cur.renameFrom = hdrPath(line.slice(12));
      else if (line.startsWith('rename to ')) cur.renameTo = hdrPath(line.slice(10));
      else if (line.startsWith('copy from ')) cur.copyFrom = hdrPath(line.slice(10));
      else if (line.startsWith('copy to ')) cur.copyTo = hdrPath(line.slice(8));
      else if (line.startsWith('GIT binary patch')) cur.binary = true;
      else if ((m = /^Binary files (.+) and (.+) differ$/.exec(line))) {
        cur.binary = true;
        if (cur.hdrOld === undefined) { cur.hdrOld = m[1].startsWith('"') ? readQuoted(m[1])[0] : m[1]; cur.hdrNew = m[2].startsWith('"') ? readQuoted(m[2])[0] : m[2]; }
      }
    }
  }

  function finalize(r) {
    let o, n;
    if (r.hdrOld !== undefined) { [o, n] = stripPair(r.hdrOld, r.hdrNew); }
    else { [o, n] = stripPair(r.gitOld, r.gitNew); }
    if (o === '/dev/null') o = null;
    if (n === '/dev/null') n = null;
    // Git diffs without ---/+++ (binary, pure rename, mode change, empty file): fall back to the diff --git paths.
    if (r.hdrOld === undefined || (r.binary && o == null && n == null)) { const g = stripPair(r.gitOld, r.gitNew); if (o == null && !r.isNew) o = g[0]; if (n == null && !r.isDel) n = g[1]; }
    if (r.renameFrom != null) o = r.renameFrom;
    if (r.renameTo != null) n = r.renameTo;
    if (r.copyFrom != null) o = r.copyFrom;
    if (r.copyTo != null) n = r.copyTo;
    if (r.isNew) o = null;
    if (r.isDel) n = null;
    let status;
    if (r.copyFrom != null) status = 'A';
    else if (o == null && n != null) status = 'A';
    else if (n == null && o != null) status = 'D';
    else if (r.renameFrom != null || (o != null && n != null && o !== n)) status = 'R';
    else status = 'M';
    const f = { oldPath: o, newPath: n, path: (status === 'D' ? o : n) || o || n || '', status, binary: !!r.binary, add: r.add, del: r.del, hunks: r.hunks };
    if (r.copyFrom != null) { f.copied = true; f.oldPath = o; }
    if (r.similarity != null) f.similarity = r.similarity;
    if (r.oldMode) f.oldMode = r.oldMode;
    if (r.newMode) f.newMode = r.newMode;
    if (r.truncated) f.truncated = true;
    return f;
  }

  /* ================================================================ intra-line (word) diff */
  const TOK_RE = /[A-Za-z0-9_]+|\s+|[^A-Za-z0-9_\s]/g;
  function intraline(a, b) {
    if (a === b || a.length > 800 || b.length > 800) return null;
    const ta = a.match(TOK_RE) || [], tb = b.match(TOK_RE) || [];
    let p = 0; while (p < ta.length && p < tb.length && ta[p] === tb[p]) p++;
    let ea = ta.length, eb = tb.length; while (ea > p && eb > p && ta[ea - 1] === tb[eb - 1]) { ea--; eb--; }
    const n = ea - p, m = eb - p;
    const keepA = new Uint8Array(ta.length).fill(1), keepB = new Uint8Array(tb.length).fill(1);
    if (n * m > 60000) { for (let i = p; i < ea; i++) keepA[i] = 0; for (let j = p; j < eb; j++) keepB[j] = 0; }
    else if (n && m) {
      const W = m + 1, dp = new Uint16Array((n + 1) * W);
      for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
        dp[i * W + j] = ta[p + i] === tb[p + j] ? dp[(i + 1) * W + j + 1] + 1 : Math.max(dp[(i + 1) * W + j], dp[i * W + j + 1]);
      for (let i = p; i < ea; i++) keepA[i] = 0; for (let j = p; j < eb; j++) keepB[j] = 0;
      let i = 0, j = 0;
      while (i < n && j < m) {
        if (ta[p + i] === tb[p + j]) { keepA[p + i] = 1; keepB[p + j] = 1; i++; j++; }
        else if (dp[(i + 1) * W + j] >= dp[i * W + j + 1]) i++; else j++;
      }
    } else { for (let i = p; i < ea; i++) keepA[i] = 0; for (let j = p; j < eb; j++) keepB[j] = 0; }
    const ranges = (toks, keep) => {
      const out = []; let pos = 0;
      for (let i = 0; i < toks.length; i++) {
        const t = toks[i], e = pos + t.length;
        // whitespace kept between two changed tokens is absorbed so highlights read as one word group
        const changed = !keep[i] || (/^\s+$/.test(t) && i > 0 && i < toks.length - 1 && !keep[i - 1] && !keep[i + 1]);
        if (changed) { if (out.length && out[out.length - 1][1] === pos) out[out.length - 1][1] = e; else out.push([pos, e]); }
        pos = e;
      }
      return out;
    };
    const ra = ranges(ta, keepA), rb = ranges(tb, keepB);
    const changedChars = (rs) => rs.reduce((s, r) => s + r[1] - r[0], 0);
    const longest = Math.max(a.length, b.length) || 1;
    // Mostly rewritten lines: word highlights would be noise, rely on the line background.
    if (1 - Math.max(changedChars(ra), changedChars(rb)) / longest < 0.35) return null;
    return [ra, rb];
  }

  /* ================================================================ lightweight syntax tint */
  const KW = {
    js: 'as async await break case catch class const continue debugger default delete do else enum export extends false finally for from function get if implements import in instanceof interface let new null of package private protected public readonly return set static super switch this throw true try type typeof undefined var void while with yield',
    c: 'auto bool break case catch char class const continue default delete do double else enum explicit extern false final float for fn func go goto if impl import include int interface let long loop match mod mut namespace new nil null override package private protected pub public return self short signed sizeof static string struct super switch template this throw trait true try type typedef union unsigned use using var virtual void volatile where while',
    py: 'and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return self True try while with yield',
    sh: 'case do done elif else esac exit export fi for function if in local return then until while echo',
    rb: 'begin case class def do else elsif end ensure false for if in module next nil not or redo require rescue retry return self super then true unless until when while yield',
    sql: 'add all alter and as asc between by case create delete desc distinct drop else end exists from group having in index inner insert into is join key left like limit not null on or order outer primary references right select set table then union unique update values view when where with',
    css: 'important',
    yml: 'true false null yes no on off',
  };
  const LANG_EXT = {
    js: 'js jsx mjs cjs ts tsx mts cts json jsonc vue svelte', c: 'c h cc cpp cxx hpp hh cs java kt kts go rs swift scala dart php groovy m',
    py: 'py pyw pyi', sh: 'sh bash zsh ps1 fish', rb: 'rb rake gemspec', sql: 'sql', css: 'css scss less', yml: 'yml yaml toml ini conf cfg properties',
  };
  const EXT2LANG = {}; Object.keys(LANG_EXT).forEach((l) => LANG_EXT[l].split(' ').forEach((e) => { EXT2LANG[e] = l; }));
  const LANG_CACHE = {};
  function langFor(path) {
    const base = splitPath(path)[1].toLowerCase();
    if (base === 'dockerfile' || base === 'makefile') return 'sh';
    const m = /\.([a-z0-9]+)$/.exec(base); const id = m && EXT2LANG[m[1]]; if (!id) return null;
    if (LANG_CACHE[id]) return LANG_CACHE[id];
    const hash = id === 'py' || id === 'sh' || id === 'rb' || id === 'yml';
    const comments = [];
    if (hash) comments.push('#.*'); else if (id === 'sql') comments.push('--.*'); else if (id !== 'css') comments.push('\\/\\/.*');
    if (!hash || id === 'sql') comments.push('\\/\\*.*?(?:\\*\\/|$)');
    const q = id === 'js' ? ['"', "'", '`'] : ['"', "'"];
    const strings = q.map((c) => c + '(?:[^' + c + '\\\\]|\\\\.)*(?:' + c + '|$)');
    const re = new RegExp('(' + comments.join('|') + ')|(' + strings.join('|') + ')|(\\b0x[0-9a-fA-F]+\\b|\\b\\d[\\d_]*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?\\b)|([A-Za-z_$][\\w$]*)', 'g');
    const kw = new Set(KW[id].split(' ')); if (id === 'sql') KW.sql.split(' ').forEach((w) => kw.add(w.toUpperCase()));
    return (LANG_CACHE[id] = { re, kw });
  }
  function tokenize(text, lang) {
    const out = []; const re = lang.re; re.lastIndex = 0; let m, guard = 0;
    while ((m = re.exec(text)) && guard++ < 2000) {
      if (m[0] === '') { re.lastIndex++; continue; }
      const cls = m[1] ? 'dv-sc' : m[2] ? 'dv-ss' : m[3] ? 'dv-sn' : (m[4] && lang.kw.has(m[4]) ? 'dv-sk' : '');
      if (cls) out.push([m.index, m.index + m[0].length, cls]);
    }
    return out;
  }
  // Escaped HTML for one line, merging syntax tokens and changed-word ranges.
  function paint(text, ranges, lang) {
    if (!text) return '';
    const toks = lang && text.length <= 600 ? tokenize(text, lang) : null;
    if ((!toks || !toks.length) && (!ranges || !ranges.length)) return esc(text);
    const pts = [0, text.length];
    if (toks) for (const t of toks) pts.push(t[0], t[1]);
    if (ranges) for (const r of ranges) pts.push(r[0], r[1]);
    pts.sort((x, y) => x - y);
    let out = '', ti = 0, ri = 0;
    for (let k = 0; k < pts.length - 1; k++) {
      const a = pts[k], b = pts[k + 1]; if (a >= b) continue;
      while (toks && ti < toks.length && toks[ti][1] <= a) ti++;
      while (ranges && ri < ranges.length && ranges[ri][1] <= a) ri++;
      const tc = toks && ti < toks.length && toks[ti][0] <= a ? toks[ti][2] : '';
      const ch = ranges && ri < ranges.length && ranges[ri][0] <= a;
      const cls = tc + (ch ? (tc ? ' ' : '') + 'dv-x' : '');
      const seg = esc(text.slice(a, b));
      out += cls ? '<span class="' + cls + '">' + seg + '</span>' : seg;
    }
    return out;
  }

  /* ================================================================ icons (static markup) */
  const svg = (d, cls) => '<svg class="dv-ico' + (cls ? ' ' + cls : '') + '" viewBox="0 0 16 16" aria-hidden="true">' + d + '</svg>';
  const IC = {
    chev: svg('<path d="M4 6l4 4 4-4"/>', 'dv-chev'),
    copy: svg('<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2"/>'),
    check: svg('<path d="M3.5 8.5l3 3 6-7"/>'),
    tree: svg('<rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M6 2.5v11"/>'),
    expand: svg('<path d="M5 6l3-3 3 3M5 10l3 3 3-3"/>'),
    collapse: svg('<path d="M5 3l3 3 3-3M5 13l3-3 3 3"/>'),
    close: svg('<path d="M4 4l8 8M12 4l-8 8"/>'),
    folder: svg('<path d="M2 4.5a1 1 0 0 1 1-1h3l1.5 1.5H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z"/>', 'dv-folder'),
    file: svg('<path d="M4 1.5h5l3 3V14a.5.5 0 0 1-.5.5h-7.5a.5.5 0 0 1-.5-.5V2a.5.5 0 0 1 .5-.5zM9 1.5V4.5h3"/>'),
    arrow: '<span class="dv-arrow" aria-label="renamed to">→</span>',
    noeol: '<span class="dv-noeol" title="No newline at end of file">⊘</span>',
  };

  /* ================================================================ layout memory */
  const LS_KEY = 'cc.diffLayout';
  function storedLayout() { try { const v = global.localStorage && global.localStorage.getItem(LS_KEY); return v === 'split' || v === 'unified' ? v : null; } catch (e) { return null; } }
  function storeLayout(l) { try { global.localStorage && global.localStorage.setItem(LS_KEY, l); } catch (e) { /* ignore */ } }

  function copyText(t) {
    const fallback = () => {
      try { const ta = document.createElement('textarea'); ta.value = t; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
        document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); } catch (e) { /* ignore */ }
    };
    try { if (navigator.clipboard && global.isSecureContext) return navigator.clipboard.writeText(t).catch(fallback); } catch (e) { /* ignore */ }
    fallback(); return Promise.resolve();
  }

  /* ================================================================ table building */
  const CTX_KEEP = 3, CTX_FOLD_MIN = 12;

  function blocksOf(hunk) {
    const blocks = []; let chg = null;
    for (const l of hunk.lines) {
      if (l.type === 'del') { if (!chg || chg.adds.length) { chg = { k: 'chg', dels: [], adds: [] }; blocks.push(chg); } chg.dels.push(l); }
      else if (l.type === 'add') { if (!chg) { chg = { k: 'chg', dels: [], adds: [] }; blocks.push(chg); } chg.adds.push(l); }
      else if (l.type === 'meta') { if (!/no newline/i.test(l.text)) { blocks.push({ k: 'meta', text: l.text }); chg = null; } }
      else { blocks.push({ k: 'ctx', l }); chg = null; }
    }
    return blocks;
  }

  function codeHtml(l, ranges, lang) { return paint(l.text, ranges, lang) + (l.noeol ? IC.noeol : ''); }

  function buildTable(fm, layout) {
    const f = fm.f, lang = fm.lang, split = layout === 'split';
    let maxNo = 1;
    for (const h of f.hunks) maxNo = Math.max(maxNo, h.oldStart + h.oldLines, h.newStart + h.newLines);
    const nw = Math.max(34, String(maxNo).length * 8 + 18), cols = split ? 4 : 3;
    fm.hidden = [];
    const td = (cls, n) => '<td class="dv-n dv-t-' + cls + '"' + (n != null ? ' data-n="' + n + '"' : '') + '></td>';
    const tc = (cls, html) => '<td class="dv-c dv-t-' + cls + '">' + html + '</td>';
    const ctxRow = (l) => split
      ? '<tr>' + td('ctx', l.oldNo) + tc('ctx', codeHtml(l, null, lang)) + td('ctx', l.newNo) + tc('ctx', codeHtml(l, null, lang)) + '</tr>'
      : '<tr>' + td('ctx', l.oldNo) + td('ctx', l.newNo) + tc('ctx', codeHtml(l, null, lang)) + '</tr>';
    const chgRows = (b) => {
      let s = ''; const n = Math.max(b.dels.length, b.adds.length), pairs = Math.min(b.dels.length, b.adds.length);
      const ranges = [];
      for (let i = 0; i < pairs; i++) ranges.push(intraline(b.dels[i].text, b.adds[i].text));
      if (split) {
        for (let i = 0; i < n; i++) {
          const d = b.dels[i], a = b.adds[i], r = i < pairs ? ranges[i] : null;
          s += '<tr>' + (d ? td('del', d.oldNo) + tc('del', codeHtml(d, r && r[0], lang)) : td('fill') + tc('fill', ''))
            + (a ? td('add', a.newNo) + tc('add', codeHtml(a, r && r[1], lang)) : td('fill') + tc('fill', '')) + '</tr>';
        }
      } else {
        b.dels.forEach((d, i) => { const r = i < pairs ? ranges[i] : null; s += '<tr>' + td('del', d.oldNo) + td('del') + tc('del', codeHtml(d, r && r[0], lang)) + '</tr>'; });
        b.adds.forEach((a, i) => { const r = i < pairs ? ranges[i] : null; s += '<tr>' + td('add') + td('add', a.newNo) + tc('add', codeHtml(a, r && r[1], lang)) + '</tr>'; });
      }
      return s;
    };
    const fold = (lines) => {
      const k = fm.hidden.length; fm.hidden.push(lines.map(ctxRow).join(''));
      return '<tr class="dv-fold"><td colspan="' + cols + '"><button type="button" class="dv-foldbtn" data-act="ctx" data-k="' + k + '">'
        + svg('<path d="M5 6l3-3 3 3M5 10l3 3 3-3"/>') + '<span>' + lines.length + ' unchanged lines</span></button></td></tr>';
    };
    const head = '<table class="dv-table dv-' + layout + '"><colgroup>'
      + (split ? '<col style="width:' + nw + 'px"><col><col style="width:' + nw + 'px"><col>' : '<col style="width:' + nw + 'px"><col style="width:' + nw + 'px"><col>')
      + '</colgroup><tbody>';
    let h = '';
    f.hunks.forEach((hk) => {
      h += '<tr class="dv-hunk"><td colspan="' + cols + '"><span class="dv-hunk-range">' + esc('@@ -' + hk.oldStart + ',' + hk.oldLines + ' +' + hk.newStart + ',' + hk.newLines + ' @@')
        + '</span>' + (hk.section ? ' <span class="dv-hunk-sect">' + esc(hk.section) + '</span>' : '') + '</td></tr>';
      const blocks = blocksOf(hk);
      for (let i = 0; i < blocks.length;) {
        const b = blocks[i];
        if (b.k === 'ctx') {
          const run = []; let j = i; while (j < blocks.length && blocks[j].k === 'ctx') run.push(blocks[j++].l);
          const atStart = i === 0, atEnd = j === blocks.length;
          const head = atStart ? 0 : CTX_KEEP, tail = atEnd ? 0 : CTX_KEEP;
          if (run.length >= CTX_FOLD_MIN && run.length - head - tail >= 4) {
            h += run.slice(0, head).map(ctxRow).join('') + fold(run.slice(head, run.length - tail)) + run.slice(run.length - tail).map(ctxRow).join('');
          } else h += run.map(ctxRow).join('');
          i = j; continue;
        }
        if (b.k === 'meta') h += '<tr class="dv-meta"><td colspan="' + cols + '">' + esc(b.text) + '</td></tr>';
        else h += chgRows(b);
        i++;
      }
    });
    // Big files: several tables (identical fixed column widths) in content-visibility chunks so off-screen rows skip layout.
    // Splitting on '</tr>' is safe because all diff text is escaped.
    const rows = h.split('</tr>'); rows.pop();
    if (rows.length <= 300) return head + h + '</tbody></table>';
    let out = '';
    for (let i = 0; i < rows.length; i += 200) {
      const part = rows.slice(i, i + 200);
      out += '<div class="dv-chunk" style="contain-intrinsic-size:auto ' + part.length * 20 + 'px">' + head + part.join('</tr>') + '</tr></tbody></table></div>';
    }
    return out;
  }

  function lineCount(f) { let n = 0; for (const h of f.hunks) n += h.lines.length; return n; }

  function noteFor(f) {
    if (f.binary) return 'Binary file not shown';
    if (f.status === 'R') return 'File renamed without content changes' + (f.similarity != null ? ' (' + f.similarity + '% similar)' : '');
    if (f.oldMode && f.newMode && f.oldMode !== f.newMode) return 'File mode changed ' + f.oldMode + ' → ' + f.newMode;
    if (f.status === 'A') return 'Empty file added';
    if (f.status === 'D') return 'Empty file deleted';
    return 'No content changes';
  }

  /* ================================================================ file tree */
  function treeOf(metas) {
    const root = { dirs: new Map(), files: [] };
    for (const fm of metas) {
      const parts = fm.f.path.split('/'); let node = root;
      for (let i = 0; i < parts.length - 1; i++) {
        if (!node.dirs.has(parts[i])) node.dirs.set(parts[i], { dirs: new Map(), files: [] });
        node = node.dirs.get(parts[i]);
      }
      node.files.push(fm);
    }
    return root;
  }
  const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0);
  // Display order = tree order (folders first, then files), so the right pane, the tree and n/p agree.
  function treeOrder(metas) {
    const out = [];
    const walk = (node) => {
      [...node.dirs.keys()].sort(byName).forEach((k) => walk(node.dirs.get(k)));
      node.files.slice().sort((a, b) => byName(splitPath(a.f.path)[1], splitPath(b.f.path)[1])).forEach((fm) => out.push(fm));
    };
    walk(treeOf(metas));
    return out;
  }
  function buildTree(metas) {
    const root = treeOf(metas);
    const walk = (node, depth) => {
      let h = '';
      [...node.dirs.keys()].sort(byName).forEach((name) => {
        let child = node.dirs.get(name), label = name;
        while (child.files.length === 0 && child.dirs.size === 1) { const [n2, c2] = [...child.dirs.entries()][0]; label += '/' + n2; child = c2; }
        h += '<div class="dv-tdir"><div class="dv-ti dv-ti-dir" data-act="folder" style="padding-left:' + (8 + depth * 12) + 'px" title="' + esc(label) + '">'
          + IC.chev + IC.folder + '<span class="dv-ti-name">' + esc(label) + '</span></div><div class="dv-ti-kids">' + walk(child, depth + 1) + '</div></div>';
      });
      node.files.slice().sort((a, b) => byName(splitPath(a.f.path)[1], splitPath(b.f.path)[1])).forEach((fm) => {
        const f = fm.f;
        h += '<div class="dv-ti dv-ti-file" data-act="goto" data-idx="' + fm.idx + '" style="padding-left:' + (8 + depth * 12 + 14) + 'px" title="'
          + esc((f.status === 'R' && f.oldPath ? f.oldPath + ' → ' : '') + f.path) + '">' + IC.file + '<span class="dv-ti-name">' + esc(splitPath(f.path)[1] || f.path) + '</span>'
          + '<span class="dv-ti-stat">' + (f.binary ? '<span class="dv-bin">bin</span>' : (f.add ? '<span class="dv-add">+' + f.add + '</span>' : '') + (f.del ? '<span class="dv-del">' + MINUS + f.del + '</span>' : ''))
          + '</span><span class="dv-st dv-st-' + f.status + '" title="' + STATUS_NAME[f.status] + '">' + f.status + '</span></div>';
      });
      return h;
    };
    return walk(root, 0);
  }

  /* ================================================================ render */
  function render(container, input, opts) {
    opts = opts || {};
    let files;
    try { files = Array.isArray(input) ? input : parse(input); } catch (e) { files = []; }
    files = files.filter((f) => f && typeof f === 'object').map((f) => Object.assign({ hunks: [], add: 0, del: 0 }, f, {
      status: normStatus(f.status), path: String(f.path || f.newPath || f.oldPath || ''), hunks: Array.isArray(f.hunks) ? f.hunks : [], add: int(f.add), del: int(f.del),
    }));
    const collapseAfter = int(opts.collapseAfter) || 400;
    const metas = treeOrder(files.map((f) => {
      const n = lineCount(f);
      return { f, idx: 0, lang: langFor(f.path), lines: n, large: n > collapseAfter, loaded: false, collapsed: false, rendered: null, hidden: [] };
    }));
    metas.forEach((fm, i) => { fm.idx = i; });
    const totals = files.reduce((t, f) => { t.add += f.add; t.del += f.del; return t; }, { add: 0, del: 0 });
    const truncated = files.some((f) => f.truncated);
    const state = { layout: storedLayout() || (opts.layout === 'unified' ? 'unified' : 'split'), eff: null, narrow: false, treeHidden: opts.fileTree === false, treeOpen: false, current: 0 };
    const flow = opts.fill === false;

    const root = document.createElement('div');
    root.className = 'dv-root' + (flow ? ' dv-flow' : '');
    root.tabIndex = 0;
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', opts.title ? String(opts.title) : 'Diff viewer');

    const bar = '<div class="dv-bar">'
      + (files.length && opts.fileTree !== false ? '<button type="button" class="dv-btn dv-ib" data-act="tree" title="Toggle file tree" aria-label="Toggle file tree">' + IC.tree + '</button>' : '')
      + (opts.title ? '<span class="dv-title" title="' + esc(opts.title) + '">' + esc(opts.title) + '</span>' : '')
      + (files.length ? '<span class="dv-totals"><b>' + files.length + '</b> file' + (files.length === 1 ? '' : 's') + ' <span class="dv-add">+' + totals.add + '</span> <span class="dv-del">' + MINUS + totals.del + '</span></span>' : '')
      + '<span class="dv-spacer"></span>'
      + (files.length ? '<div class="dv-seg" role="group" aria-label="Layout"><button type="button" data-act="layout" data-l="split">Split</button><button type="button" data-act="layout" data-l="unified">Unified</button></div>'
        + '<button type="button" class="dv-btn dv-ib" data-act="expand-all" title="Expand all files" aria-label="Expand all files">' + IC.expand + '</button>'
        + '<button type="button" class="dv-btn dv-ib" data-act="collapse-all" title="Collapse all files" aria-label="Collapse all files">' + IC.collapse + '</button>' : '')
      + (typeof opts.onClose === 'function' ? '<button type="button" class="dv-btn dv-ib dv-close" data-act="close" title="Close (Esc)" aria-label="Close">' + IC.close + '</button>' : '')
      + '</div>';

    if (!files.length) {
      root.innerHTML = (opts.title || opts.onClose ? bar : '') + '<div class="dv-empty">' + esc(opts.emptyText || 'No changes') + '</div>';
    } else {
      let secs = '';
      for (const fm of metas) {
        const f = fm.f, [dir, base] = splitPath(f.path);
        secs += '<section class="dv-file" data-idx="' + fm.idx + '"><div class="dv-fh">'
          + '<button type="button" class="dv-ib dv-fold-t" data-act="toggle" aria-expanded="true" title="Collapse file" aria-label="Collapse file">' + IC.chev + '</button>'
          + '<span class="dv-st dv-st-' + f.status + '" title="' + STATUS_NAME[f.status] + (f.similarity != null && f.status === 'R' ? ' (' + f.similarity + '%)' : '') + '">' + f.status + '</span>'
          + '<span class="dv-fpath">' + (f.status === 'R' && f.oldPath ? '<span class="dv-old">' + esc(f.oldPath) + '</span>' + IC.arrow : '')
          + '<span class="dv-dir">' + esc(dir) + '</span><span class="dv-base">' + esc(base) + '</span></span>'
          + '<button type="button" class="dv-ib dv-copy" data-act="copy" title="Copy path" aria-label="Copy path">' + IC.copy + '</button>'
          + '<span class="dv-spacer"></span>'
          + '<span class="dv-fstat">' + (f.binary ? '<span class="dv-bin">Binary</span>' : '<span class="dv-add' + (f.add ? '' : ' dv-zero') + '">+' + f.add + '</span><span class="dv-del' + (f.del ? '' : ' dv-zero') + '">' + MINUS + f.del + '</span>') + '</span>'
          + '</div><div class="dv-fbody"></div></section>';
      }
      root.innerHTML = bar + '<div class="dv-body"><aside class="dv-tree"><div class="dv-tree-top"><input type="search" class="dv-filter" placeholder="Filter files" aria-label="Filter files" spellcheck="false"></div>'
        + '<div class="dv-tree-list">' + buildTree(metas) + '</div><div class="dv-tree-none" hidden>No matching files</div></aside>'
        + '<div class="dv-files">' + secs + (truncated ? '<div class="dv-trunc">Diff truncated: the patch was too large to show completely.</div>' : '') + '</div></div>';
    }
    container.textContent = '';
    container.appendChild(root);

    const filesEl = root.querySelector('.dv-files');
    const treeEl = root.querySelector('.dv-tree');
    const sections = filesEl ? [...filesEl.querySelectorAll('.dv-file')] : [];
    metas.forEach((fm, i) => { fm.el = sections[i]; fm.body = sections[i] && sections[i].querySelector('.dv-fbody'); });

    let io = null;
    function effLayout() { return state.narrow ? 'unified' : state.layout; }
    function paintBody(fm) {
      const f = fm.f, body = fm.body; if (!body) return;
      fm.el.classList.toggle('dv-collapsed', fm.collapsed);
      const t = fm.el.querySelector('[data-act="toggle"]');
      t.setAttribute('aria-expanded', String(!fm.collapsed)); t.title = fm.collapsed ? 'Expand file' : 'Collapse file';
      if (fm.collapsed) return;
      if (!f.hunks.length || f.binary) { if (fm.rendered !== 'note') { body.innerHTML = '<div class="dv-note">' + esc(noteFor(f)) + '</div>'; fm.rendered = 'note'; } return; }
      if (fm.large && !fm.loaded) {
        if (fm.rendered !== 'large') { body.innerHTML = '<div class="dv-large"><span>Large diff: ' + fm.lines + ' lines are hidden.</span><button type="button" class="dv-btn" data-act="load">Load diff</button></div>'; fm.rendered = 'large'; }
        return;
      }
      const lay = effLayout();
      if (fm.rendered === lay) return;
      if (io && !fm.visible) { // lazy: reserve approximate space, render when near the viewport
        if (fm.rendered !== 'pending') { body.innerHTML = ''; body.style.height = (fm.lines + f.hunks.length) * 20 + 'px'; body.classList.add('dv-pending'); fm.rendered = 'pending'; }
        return;
      }
      body.innerHTML = buildTable(fm, lay); body.style.height = ''; body.classList.remove('dv-pending'); fm.rendered = lay;
    }
    if (files.length && typeof IntersectionObserver === 'function') {
      io = new IntersectionObserver((entries) => {
        for (const e of entries) { const fm = metas[+e.target.parentNode.dataset.idx]; if (!fm) continue; fm.visible = e.isIntersecting; if (e.isIntersecting && fm.rendered === 'pending') paintBody(fm); }
      }, { root: flow ? null : filesEl, rootMargin: '1200px 0px' });
      metas.forEach((fm) => fm.body && io.observe(fm.body));
    }
    function applyLayout() {
      const lay = effLayout();
      root.classList.toggle('dv-narrow', state.narrow);
      root.classList.toggle('dv-tree-hidden', state.narrow ? !state.treeOpen : state.treeHidden);
      root.classList.toggle('dv-tree-open', state.narrow && state.treeOpen);
      root.querySelectorAll('[data-act="layout"]').forEach((b) => {
        b.setAttribute('aria-pressed', String(b.dataset.l === lay));
        b.disabled = state.narrow && b.dataset.l === 'split';
        b.title = b.disabled ? 'Split view needs a wider window' : (b.dataset.l === 'split' ? 'Side by side' : 'Inline');
      });
      if (state.eff !== lay) { state.eff = lay; metas.forEach(paintBody); }
    }
    function scrollToIdx(idx, smooth) {
      const fm = metas[idx]; if (!fm || !fm.el) return;
      state.current = idx; state.lockUntil = Date.now() + 400;
      const go = () => {
        if (flow) fm.el.scrollIntoView({ block: 'start', behavior: smooth ? 'smooth' : 'auto' });
        else filesEl.scrollTo({ top: filesEl.scrollTop + fm.el.getBoundingClientRect().top - filesEl.getBoundingClientRect().top, behavior: smooth ? 'smooth' : 'auto' });
      };
      go(); markActive(idx);
      if (!smooth) requestAnimationFrame(() => requestAnimationFrame(go)); // re-align after lazy bodies above settle
    }
    function currentIdx() {
      if (!sections.length) return 0;
      const top = flow ? 0 : filesEl.getBoundingClientRect().top; let cur = 0;
      for (let i = 0; i < sections.length; i++) { if (sections[i].getBoundingClientRect().top - top <= 12) cur = i; else break; }
      return cur;
    }
    function markActive(idx) {
      if (!treeEl) return;
      const prev = treeEl.querySelector('.dv-ti-file.dv-active'); if (prev) prev.classList.remove('dv-active');
      const it = treeEl.querySelector('.dv-ti-file[data-idx="' + idx + '"]');
      if (it) {
        it.classList.add('dv-active');
        if (!flow) { const list = it.closest('.dv-tree-list'); const r = it.getBoundingClientRect(), lr = list.getBoundingClientRect();
          if (r.top < lr.top || r.bottom > lr.bottom) list.scrollTop += r.top - lr.top - lr.height / 2; }
      }
    }
    let scrollRaf = 0;
    const onScroll = () => { if (scrollRaf) return; scrollRaf = requestAnimationFrame(() => { scrollRaf = 0; if (Date.now() < (state.lockUntil || 0)) return; const i = currentIdx(); if (i !== state.current) { state.current = i; markActive(i); } }); };
    const scrollTarget = flow ? global : filesEl;
    if (scrollTarget) scrollTarget.addEventListener('scroll', onScroll, { passive: true });

    function setLayout(l) { if (l !== 'split' && l !== 'unified') return; state.layout = l; storeLayout(l); applyLayout(); }
    function expandAll() { metas.forEach((fm) => { fm.collapsed = false; fm.loaded = true; paintBody(fm); }); }
    function collapseAll() { metas.forEach((fm) => { fm.collapsed = true; paintBody(fm); }); }

    root.addEventListener('click', (e) => {
      const el = e.target.closest('[data-act]'); if (!el || !root.contains(el)) return;
      const act = el.dataset.act, sec = el.closest('.dv-file'), fm = sec ? metas[+sec.dataset.idx] : null;
      if (act === 'toggle' && fm) { fm.collapsed = !fm.collapsed; paintBody(fm); }
      else if (act === 'load' && fm) { fm.loaded = true; fm.visible = true; paintBody(fm); }
      else if (act === 'copy' && fm) {
        copyText(fm.f.path).then(() => { el.innerHTML = IC.check; el.classList.add('dv-ok'); setTimeout(() => { el.innerHTML = IC.copy; el.classList.remove('dv-ok'); }, 1200); });
      }
      else if (act === 'ctx' && fm) {
        const html = fm.hidden[+el.dataset.k]; const tr = el.closest('tr');
        if (html != null && tr) { tr.insertAdjacentHTML('afterend', html); tr.remove(); }
      }
      else if (act === 'layout') { if (!el.disabled) setLayout(el.dataset.l); }
      else if (act === 'expand-all') expandAll();
      else if (act === 'collapse-all') collapseAll();
      else if (act === 'tree') { if (state.narrow) state.treeOpen = !state.treeOpen; else state.treeHidden = !state.treeHidden; applyLayout(); }
      else if (act === 'close') opts.onClose();
      else if (act === 'folder') el.parentNode.classList.toggle('dv-closed');
      else if (act === 'goto') {
        const t = metas[+el.dataset.idx]; if (!t) return;
        if (t.collapsed) { t.collapsed = false; paintBody(t); }
        if (state.narrow && state.treeOpen) { state.treeOpen = false; applyLayout(); }
        scrollToIdx(t.idx, false);
      }
    });
    root.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target; if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (e.key === 'n' || e.key === 'p') {
        e.preventDefault();
        const cur = Math.min(state.current, metas.length - 1); let next = e.key === 'n' ? cur + 1 : cur - 1;
        // "p" from the middle of a file goes to that file's top first
        if (e.key === 'p' && metas[cur] && metas[cur].el.getBoundingClientRect().top < (flow ? 0 : filesEl.getBoundingClientRect().top) - 12) next = cur;
        if (next >= 0 && next < metas.length) scrollToIdx(next, false);
      }
    });
    const filter = root.querySelector('.dv-filter');
    if (filter) filter.addEventListener('input', () => {
      const q = filter.value.trim().toLowerCase();
      treeEl.querySelectorAll('.dv-ti-file').forEach((it) => { const f = metas[+it.dataset.idx].f; it.classList.toggle('dv-hide', !!q && !(f.path + ' ' + (f.oldPath || '')).toLowerCase().includes(q)); });
      [...treeEl.querySelectorAll('.dv-tdir')].reverse().forEach((d) => d.classList.toggle('dv-hide', !!q && !d.querySelector('.dv-ti-file:not(.dv-hide)')));
      treeEl.querySelector('.dv-tree-none').hidden = !q || !!treeEl.querySelector('.dv-ti-file:not(.dv-hide)');
    });

    let ro = null;
    const measure = () => { const w = root.clientWidth; if (!w) return; const n = w < 760; if (n !== state.narrow || state.eff == null) { state.narrow = n; if (!n) state.treeOpen = false; applyLayout(); } };
    if (typeof ResizeObserver === 'function') { ro = new ResizeObserver(measure); ro.observe(root); }
    measure(); if (state.eff == null) applyLayout();

    if (opts.focusPath != null) {
      const fp = String(opts.focusPath);
      const t = metas.find((fm) => fm.f.path === fp || fm.f.newPath === fp || fm.f.oldPath === fp);
      if (t) { t.collapsed = false; t.loaded = true; paintBody(t); requestAnimationFrame(() => scrollToIdx(t.idx, false)); }
    }

    let destroyed = false;
    return {
      root, files,
      setLayout, expandAll, collapseAll,
      scrollToFile(path) { const t = metas.find((fm) => fm.f.path === path || fm.f.oldPath === path); if (t) scrollToIdx(t.idx, false); },
      destroy() {
        if (destroyed) return; destroyed = true;
        if (io) io.disconnect(); if (ro) ro.disconnect();
        if (scrollTarget) scrollTarget.removeEventListener('scroll', onScroll);
        if (root.parentNode) root.parentNode.removeChild(root);
      },
    };
  }

  /* ================================================================ summary chips */
  function blocksBar(add, del) {
    const total = add + del, colored = Math.min(5, total);
    let g = total ? Math.round((add / total) * colored) : 0; if (add && !g) g = 1; if (del && g === colored && colored > 1 && g === colored) g = colored - 1;
    const r = colored - g; let s = '';
    for (let i = 0; i < 5; i++) s += '<i class="' + (i < g ? 'dv-b-add' : i < g + r ? 'dv-b-del' : 'dv-b-0') + '"></i>';
    return '<span class="dv-blocks" aria-hidden="true">' + s + '</span>';
  }
  function renderSummary(files, opts) {
    files = Array.isArray(files) ? files.filter((f) => f && typeof f === 'object') : [];
    const max = int(opts && opts.max) || 8;
    let A = 0, D = 0;
    const chips = files.map((f, i) => {
      const add = int(f.add), del = int(f.del), st = normStatus(f.status), path = String(f.path || '');
      A += add; D += del;
      const parts = path.split('/'), name = parts.pop(), parent = parts.length ? parts[parts.length - 1] + '/' : '';
      const title = (st === 'R' && f.oldPath ? f.oldPath + ' → ' : '') + path + ' (' + STATUS_NAME[st] + ')';
      return '<button type="button" class="dv-chip' + (i >= max ? ' dv-chip-extra' : '') + '" data-path="' + esc(path) + '" title="' + esc(title) + '">'
        + '<span class="dv-st dv-st-' + st + '">' + st + '</span><span class="dv-chip-name">' + (parent ? '<span class="dv-dir">' + esc(parent) + '</span>' : '') + esc(name) + '</span>'
        + (f.binary ? '<span class="dv-bin">bin</span>' : '<span class="dv-chip-n"><span class="dv-add' + (add ? '' : ' dv-zero') + '">+' + add + '</span><span class="dv-del' + (del ? '' : ' dv-zero') + '">' + MINUS + del + '</span></span>' + blocksBar(add, del))
        + '</button>';
    });
    const n = files.length;
    return '<div class="dv-summary"><div class="dv-sum-head"><span class="dv-sum-files">' + n + ' file' + (n === 1 ? '' : 's') + ' changed</span>'
      + '<span class="dv-add">+' + A + '</span><span class="dv-del">' + MINUS + D + '</span></div>'
      + (n ? '<div class="dv-sum-list">' + chips.join('') + (n > max ? '<button type="button" class="dv-chip dv-sum-more" data-dv-more="1">+' + (n - max) + ' more</button>' : '') + '</div>' : '')
      + '</div>';
  }

  /* ================================================================ modal */
  function openModal(input, opts) {
    opts = opts || {};
    const prev = document.activeElement;
    const dlg = document.createElement('dialog');
    dlg.className = 'dv-modal';
    dlg.setAttribute('aria-label', opts.title ? String(opts.title) : 'Diff');
    document.body.appendChild(dlg);
    let ctrl = null;
    const close = () => { if (dlg.open) dlg.close(); else cleanup(); };
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return; cleaned = true;
      if (ctrl) ctrl.destroy(); dlg.remove();
      try { if (prev && prev.focus) prev.focus(); } catch (e) { /* ignore */ }
      if (typeof opts.onClose === 'function') opts.onClose();
    };
    dlg.addEventListener('close', cleanup);
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
    ctrl = render(dlg, input, Object.assign({}, opts, { onClose: close, fill: true }));
    try { ctrl.root.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    return Object.assign({}, ctrl, { close, dialog: dlg });
  }

  /* ================================================================ global wiring */
  if (typeof document !== 'undefined' && !global.__dvMoreWired) {
    global.__dvMoreWired = true;
    document.addEventListener('click', (e) => {
      const b = e.target && e.target.closest && e.target.closest('[data-dv-more]'); if (!b) return;
      const s = b.closest('.dv-summary'); if (s) { s.classList.add('dv-sum-all'); b.remove(); }
    });
  }

  const DiffView = { parse, render, renderSummary, openModal, escape: esc, _intraline: intraline };
  if (typeof global.window !== 'undefined' || typeof document !== 'undefined') global.DiffView = DiffView;
  if (typeof module === 'object' && module && module.exports) module.exports = DiffView;
})(typeof window !== 'undefined' ? window : globalThis);
