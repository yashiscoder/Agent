// Per-turn change capture.
//   git mode:   a tree snapshot of the working folder before and after a turn. The snapshot uses a TEMPORARY index file
//               (seeded from the repo's real index so git's stat cache keeps it fast) + `git add -A` + `git write-tree`.
//               It never touches the user's index, HEAD, branches or refs (it only adds blob/tree objects, which gc cleans).
//               Works in linked worktrees and in repos without a commit. Respects .gitignore.
//   tools mode: no git: unified diffs rebuilt from the file contents seen before/after Claude's Edit/Write tools.
// No shell anywhere: git gets argument arrays.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const PATCH_LIMIT = 2 * 1024 * 1024; // what one diff may show
const TRUNC_MARK = '\n… diff truncated …\n';

function git(cwd, args, { env, timeout = 60000, maxBuffer = 64 * 1024 * 1024, input } = {}) {
  return new Promise((resolve) => {
    const p = execFile('git', ['-c', 'core.quotePath=false', ...args], {
      cwd, maxBuffer, timeout, windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...(env || {}) },
    }, (err, stdout, stderr) => resolve({ ok: !err, out: stdout || '', err: (stderr || (err && err.message) || '').trim() }));
    if (input !== undefined) { p.stdin.on('error', () => {}); p.stdin.end(input); } else p.stdin?.end();
  });
}

// Test hook only: "ms@substring,ms@substring" delays snapshots of folders whose path contains the substring.
function testDelay(cwd) {
  const spec = process.env.CC_TEST_SLOW_SNAPSHOT;
  if (!spec) return 0;
  for (const part of spec.split(',')) {
    const [ms, sub] = part.split('@');
    if (sub && String(cwd).toLowerCase().includes(sub.toLowerCase())) return Number(ms) || 0;
  }
  return 0;
}

/** Tree snapshot of the work tree containing cwd: {tree, top} or null (not a git repo / git failed). */
async function snap(cwd) {
  const delay = testDelay(cwd);
  if (delay) await new Promise((r) => setTimeout(r, delay));
  const top = await git(cwd, ['rev-parse', '--show-toplevel'], { timeout: 15000 });
  if (!top.ok || !top.out.trim()) return null;
  const root = path.resolve(top.out.trim());
  const idx = await git(root, ['rev-parse', '--git-path', 'index'], { timeout: 15000 });
  if (!idx.ok) return null;
  const realIndex = path.resolve(root, idx.out.trim());
  const tmp = path.join(os.tmpdir(), `cc-index-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  try {
    try { fs.copyFileSync(realIndex, tmp); } catch { /* no index yet (fresh repo): git creates the temp one */ }
    const env = { GIT_INDEX_FILE: tmp };
    const add = await git(root, ['add', '-A'], { env, timeout: 120000 });
    if (!add.ok) return null;
    const w = await git(root, ['write-tree'], { env, timeout: 60000 });
    const tree = w.out.trim();
    return w.ok && /^[0-9a-f]{40,64}$/.test(tree) ? { tree, top: root } : null;
  } finally {
    for (const f of [tmp, tmp + '.lock']) { try { fs.rmSync(f, { force: true }); } catch { /* best effort */ } }
  }
}

/** Tree sha or null. */
const snapshot = async (cwd) => (await snap(cwd))?.tree || null;

/** The empty tree's id in this repo (sha1 or sha256 repos). */
async function emptyTree(cwd) {
  const r = await git(cwd, ['mktree'], { input: '' });
  return r.ok ? r.out.trim() : '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
}

function capPatch(patch) {
  return patch.length > PATCH_LIMIT ? patch.slice(0, PATCH_LIMIT) + TRUNC_MARK : patch;
}

/**
 * Diff two trees: {files:[{path,status,oldPath?,add,del,binary?}], totals, patch} or null when git failed.
 * Text diff for display (binary files show as "Binary files … differ" and binary:true).
 */
async function diffTrees(cwd, from, to) {
  if (from === to) return { files: [], totals: { files: 0, add: 0, del: 0 }, patch: '' };
  const base = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '-M', from, to];
  const [ns, num, patch] = await Promise.all([
    git(cwd, [...base.slice(0, 5), '--name-status', '-z', ...base.slice(5)]),
    git(cwd, [...base.slice(0, 5), '--numstat', '-z', ...base.slice(5)]),
    git(cwd, base, { maxBuffer: 256 * 1024 * 1024 }),
  ]);
  if (!ns.ok || !num.ok) return null;
  const files = parseNameStatus(ns.out);
  const counts = parseNumstat(num.out);
  for (const f of files) {
    const c = counts.get(f.path);
    if (c) { f.add = c.add; f.del = c.del; if (c.binary) f.binary = true; }
  }
  return { files, totals: totalsOf(files), patch: patch.ok ? patch.out : '' };
}

function parseNameStatus(out) {
  const parts = out.split('\0');
  const files = [];
  for (let i = 0; i < parts.length;) {
    const code = parts[i++];
    if (!code) continue;
    const s = code[0];
    if (s === 'R' || s === 'C') {
      const oldPath = parts[i++], p = parts[i++];
      files.push(s === 'R' ? { path: p, status: 'R', oldPath, add: 0, del: 0 } : { path: p, status: 'A', add: 0, del: 0 });
    } else {
      const p = parts[i++];
      files.push({ path: p, status: ['A', 'D', 'M'].includes(s) ? s : 'M', add: 0, del: 0 });
    }
  }
  return files;
}

function parseNumstat(out) {
  // -z: "add\tdel\tpath\0" or, for renames, "add\tdel\t\0old\0new\0"
  const map = new Map();
  const parts = out.split('\0');
  for (let i = 0; i < parts.length;) {
    const rec = parts[i++];
    if (!rec) continue;
    const m = rec.match(/^(-|\d+)\t(-|\d+)\t(.*)$/s);
    if (!m) continue;
    let p = m[3];
    if (p === '') { i++; p = parts[i++]; } // rename: skip old path, take new
    map.set(p, { add: m[1] === '-' ? 0 : Number(m[1]), del: m[2] === '-' ? 0 : Number(m[2]), binary: m[1] === '-' });
  }
  return map;
}

const totalsOf = (files) => ({ files: files.length, add: files.reduce((n, f) => n + (f.add || 0), 0), del: files.reduce((n, f) => n + (f.del || 0), 0) });

/** Split a git patch into per-file chunks keyed by the b/ path (a/ path for deletions). */
function splitPatch(patch) {
  const chunks = [];
  const re = /^diff --git /gm;
  const idx = [];
  let m;
  while ((m = re.exec(patch))) idx.push(m.index);
  for (let i = 0; i < idx.length; i++) {
    const text = patch.slice(idx[i], i + 1 < idx.length ? idx[i + 1] : patch.length);
    const plus = text.match(/^\+\+\+ b\/(.*)$/m), minus = text.match(/^--- a\/(.*)$/m), ren = text.match(/^rename to (.*)$/m);
    const head = text.match(/^diff --git a\/(.*) b\/(.*)$/m);
    const p = ren?.[1] || plus?.[1] || minus?.[1] || head?.[2] || '';
    chunks.push({ path: p.replace(/\t$/, ''), text });
  }
  return chunks;
}

/** Keep only the given repo-relative paths (case-insensitive on Windows). */
function filterDiff(diff, keep) {
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const set = new Set([...keep].map(norm));
  const files = diff.files.filter((f) => set.has(norm(f.path)) || (f.oldPath && set.has(norm(f.oldPath))));
  const paths = new Set(files.map((f) => norm(f.path)));
  const patch = splitPatch(diff.patch).filter((c) => paths.has(norm(c.path))).map((c) => c.text).join('');
  return { files, totals: totalsOf(files), patch };
}

// ---------- tools mode: line diff (Myers O(ND)), zero dependencies ----------
const MAX_TEXT = 2 * 1024 * 1024;

function isBinaryText(s) { return s.includes('\0'); }

function splitLines(s) {
  if (s === '') return [];
  const lines = s.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Edit script between two line arrays: [{op:' '|'-'|'+', line}]. Falls back to delete-all/add-all when too different. */
function diffLines(a, b, maxD = 1000) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const A = a.slice(start, endA), B = b.slice(start, endB);
  const N = A.length, M = B.length;
  const mid = [];
  if (!N) for (const l of B) mid.push({ op: '+', line: l });
  else if (!M) for (const l of A) mid.push({ op: '-', line: l });
  else {
    const max = Math.min(N + M, maxD);
    const off = max + 1;
    let v = new Int32Array(2 * max + 3);
    const trace = [];
    let found = false;
    for (let d = 0; d <= max && !found; d++) {
      trace.push(v.slice());
      for (let k = -d; k <= d; k += 2) {
        let x = (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) ? v[off + k + 1] : v[off + k - 1] + 1;
        let y = x - k;
        while (x < N && y < M && A[x] === B[y]) { x++; y++; }
        v[off + k] = x;
        if (x >= N && y >= M) { found = true; break; }
      }
    }
    if (!found) {
      for (const l of A) mid.push({ op: '-', line: l });
      for (const l of B) mid.push({ op: '+', line: l });
    } else {
      // backtrack
      let x = N, y = M;
      const rev = [];
      for (let d = trace.length - 1; d >= 0; d--) {
        const vv = trace[d];
        const k = x - y;
        const prevK = (k === -d || (k !== d && vv[off + k - 1] < vv[off + k + 1])) ? k + 1 : k - 1;
        const prevX = d === 0 ? 0 : vv[off + prevK];
        const prevY = prevX - prevK;
        while (x > prevX && y > prevY) { rev.push({ op: ' ', line: A[x - 1] }); x--; y--; }
        if (d > 0) {
          if (x === prevX) rev.push({ op: '+', line: B[y - 1] }); else rev.push({ op: '-', line: A[x - 1] });
        }
        x = prevX; y = prevY;
      }
      while (x > 0 && y > 0) { rev.push({ op: ' ', line: A[x - 1] }); x--; y--; }
      mid.push(...rev.reverse());
    }
  }
  return [...a.slice(0, start).map((l) => ({ op: ' ', line: l })), ...mid, ...a.slice(endA).map((l) => ({ op: ' ', line: l }))];
}

/** Unified hunks (3 lines of context) from an edit script. */
function hunks(script, ctx = 3) {
  const out = [];
  let oldNo = 1, newNo = 1;
  const rows = script.map((s) => { const r = { ...s, o: oldNo, n: newNo }; if (s.op !== '+') oldNo++; if (s.op !== '-') newNo++; return r; });
  const changed = rows.map((r, i) => (r.op !== ' ' ? i : -1)).filter((i) => i >= 0);
  if (!changed.length) return out;
  let i = 0;
  while (i < changed.length) {
    let from = Math.max(0, changed[i] - ctx), to = Math.min(rows.length - 1, changed[i] + ctx);
    while (i + 1 < changed.length && changed[i + 1] - ctx <= to + 1) { i++; to = Math.min(rows.length - 1, changed[i] + ctx); }
    i++;
    const slice = rows.slice(from, to + 1);
    const oldCount = slice.filter((r) => r.op !== '+').length, newCount = slice.filter((r) => r.op !== '-').length;
    const oldStart = oldCount ? slice.find((r) => r.op !== '+').o : slice[0].o - 1;
    const newStart = newCount ? slice.find((r) => r.op !== '-').n : slice[0].n - 1;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n` + slice.map((r) => r.op + r.line).join('\n') + '\n');
  }
  return out;
}

/**
 * Git-style unified diff for one file from its before/after content (null = did not exist).
 * Returns {path, status, add, del, binary?, text} or null when nothing changed.
 */
function fileDiff(relPath, before, after) {
  if (before === after) return null;
  if (before === null && after === null) return null;
  const p = relPath.replace(/\\/g, '/');
  const status = before === null ? 'A' : after === null ? 'D' : 'M';
  let head = `diff --git a/${p} b/${p}\n`;
  if (status === 'A') head += 'new file mode 100644\n';
  if (status === 'D') head += 'deleted file mode 100644\n';
  const binary = (before && (before.length > MAX_TEXT || isBinaryText(before))) || (after && (after.length > MAX_TEXT || isBinaryText(after)));
  if (binary) return { path: p, status, add: 0, del: 0, binary: true, text: head + `Binary files ${status === 'A' ? '/dev/null' : 'a/' + p} and ${status === 'D' ? '/dev/null' : 'b/' + p} differ\n` };
  const a = splitLines(before || ''), b = splitLines(after || '');
  const script = diffLines(a, b);
  const add = script.filter((s) => s.op === '+').length, del = script.filter((s) => s.op === '-').length;
  let body = hunks(script).join('');
  if (!body && status === 'M') return null;
  const text = head + `--- ${status === 'A' ? '/dev/null' : 'a/' + p}\n+++ ${status === 'D' ? '/dev/null' : 'b/' + p}\n` + body;
  return { path: p, status, add, del, text };
}

module.exports = { snap, snapshot, diffTrees, emptyTree, filterDiff, splitPatch, totalsOf, fileDiff, diffLines, capPatch, git, PATCH_LIMIT, TRUNC_MARK };
