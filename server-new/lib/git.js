// Read-only git helpers for the "Changes" tab. No shell: arguments go straight to git.

const { execFile } = require('node:child_process');
const snapshots = require('./snapshots');

function git(cwd, args, maxBuffer = 4 * 1024 * 1024) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, maxBuffer, windowsHide: true, timeout: 60000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } },
      (err, stdout, stderr) => resolve({ ok: !err, out: stdout || '', err: stderr || (err && err.message) || '' }));
  });
}

/**
 * Uncommitted changes of a working folder vs HEAD.
 * Old fields: isRepo, hasHead, files:[{code,path}], stat, diff (tracked files only).
 * v2 fields: patch (includes untracked files as new-file diffs; built from a temp-index snapshot, the real index is untouched),
 *            totals {files, add, del}, files[].add/del (and files[].status/binary when known).
 */
async function changes(repoPath) {
  const inside = await git(repoPath, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.out.trim() !== 'true') {
    return { isRepo: false, message: 'This folder is not a git repository, so changes cannot be shown. Run "git init" and commit a baseline to track what Claude changes.' };
  }
  const hasHead = (await git(repoPath, ['rev-parse', '--verify', 'HEAD'])).ok;
  const [status, stat, diff, snap] = await Promise.all([
    git(repoPath, ['-c', 'core.quotePath=false', 'status', '--porcelain=v1', '-uall']),
    hasHead ? git(repoPath, ['diff', 'HEAD', '--stat']) : Promise.resolve({ out: '' }),
    hasHead ? git(repoPath, ['diff', 'HEAD', '--no-color']) : Promise.resolve({ out: '' }),
    snapshots.snap(repoPath),
  ]);
  const files = status.out.split('\n').filter(Boolean).map((l) => {
    let p = l.slice(3);
    if (p.includes(' -> ')) p = p.split(' -> ').pop();
    if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
    return { code: l.slice(0, 2).trim() || '?', path: p, add: 0, del: 0 };
  });
  const LIMIT = 300000;
  let patch = '', totals = { files: files.length, add: 0, del: 0 };
  if (snap) {
    const base = hasHead ? (await git(snap.top, ['rev-parse', 'HEAD^{tree}'])).out.trim() : await snapshots.emptyTree(snap.top);
    const d = base ? await snapshots.diffTrees(snap.top, base, snap.tree) : null;
    if (d) {
      // status paths are relative to the repo root (porcelain v1 without a pathspec), like the diff's
      const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
      const byPath = new Map(d.files.map((f) => [norm(f.path), f]));
      for (const f of files) {
        const x = byPath.get(norm(f.path));
        if (x) { f.add = x.add; f.del = x.del; f.status = x.status; if (x.binary) f.binary = true; }
      }
      totals = d.totals;
      patch = snapshots.capPatch(d.patch);
    }
  }
  return {
    isRepo: true, hasHead, files, stat: stat.out,
    diff: diff.out.length > LIMIT ? diff.out.slice(0, LIMIT) + '\n… diff truncated …' : diff.out,
    patch, totals,
  };
}

module.exports = { changes };
