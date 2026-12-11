// Git worktree isolation for parallel developers.
// Each agent works in a detached worktree that starts from the user's working tree (HEAD + uncommitted changes, recorded
// as a commit on the worktree's detached HEAD only). Its own changes are captured as a patch. Patches are merged
// in a separate integration worktree (3-way, conflicts resolved there), and only the combined result is applied
// to the user's working tree as uncommitted changes. No branch is created or moved, and the user's index
// is never touched.

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const ROOT = path.join(__dirname, '..', 'worktrees');

function git(cwd, args, input) {
  return new Promise((resolve) => {
    const p = execFile('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: stdout || '', err: (stderr || (err && err.message) || '').trim() }));
    if (input !== undefined) { p.stdin.on('error', () => {}); p.stdin.end(input); }
  });
}

// `git worktree` add/remove/prune on the same repo must not run concurrently (they share .git/worktrees).
const locks = new Map();
function withLock(repo, fn) {
  const key = path.resolve(repo).toLowerCase();
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(key, next.catch(() => {}));
  return next;
}

async function isGitRepo(repo) {
  const r = await git(repo, ['rev-parse', '--is-inside-work-tree']);
  if (!r.ok || r.out.trim() !== 'true') return false;
  return (await git(repo, ['rev-parse', '--verify', 'HEAD'])).ok; // worktrees need at least one commit
}

async function isDirty(repo) {
  const r = await git(repo, ['status', '--porcelain']);
  return r.ok && r.out.trim().length > 0;
}

const MAX_COPY = 50 * 1024 * 1024; // untracked files bigger than this are not copied into worktrees

/**
 * Create a detached worktree with the SAME content as the user's working tree: HEAD plus every uncommitted change
 * (staged, unstaged and new files that are not ignored). Agents in a parallel step therefore see the work of the steps
 * before them (e.g. DevOrchestrator's changes that GitPilot only commits at the end).
 * That starting point is recorded as a commit on the worktree's detached HEAD (never on a branch, never pushed), so
 * capturePatch() returns only what the agent itself changed.
 */
function create(repo, runId, slot) {
  return withLock(repo, async () => {
    const dir = path.join(ROOT, runId, slot);
    await removeUnlocked(repo, dir);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const r = await git(repo, ['worktree', 'add', '--detach', dir, 'HEAD']);
    if (!r.ok) throw new Error(`git worktree add failed: ${r.err}`);
    await copyWorkingState(repo, dir);
    return dir;
  });
}

/** Bring the user's uncommitted changes into a fresh worktree and record them as its base. Best effort, never throws. */
async function copyWorkingState(repo, dir) {
  try {
    let any = false;
    const diff = await git(repo, ['diff', '--binary', 'HEAD']);
    if (diff.ok && diff.out.trim()) {
      const a = await git(dir, ['apply', '--whitespace=nowarn', '-'], diff.out);
      any = any || a.ok;
    }
    const others = await git(repo, ['ls-files', '--others', '--exclude-standard', '-z']);
    for (const rel of (others.ok ? others.out.split('\0') : []).filter(Boolean)) {
      const src = path.join(repo, rel);
      const dst = path.join(dir, rel);
      if (!path.resolve(dst).startsWith(path.resolve(dir) + path.sep)) continue;
      try {
        const st = fs.lstatSync(src);
        if (!st.isFile() || st.size > MAX_COPY) continue;
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        any = true;
      } catch { /* skip that file */ }
    }
    if (!any) return;
    await git(dir, ['add', '-A']);
    await git(dir, ['-c', 'user.name=AGENTOVIX', '-c', 'user.email=cc@localhost', '-c', 'commit.gpgsign=false',
      'commit', '--no-verify', '--allow-empty', '-q', '-m', 'cc-base: the working tree when this agent started']);
  } catch { /* the agent then starts from HEAD, as before */ }
}

/** Capture everything changed in a worktree (including new files) as a binary-safe patch against HEAD. */
async function capturePatch(dir) {
  await git(dir, ['add', '-A']);
  const r = await git(dir, ['diff', '--cached', '--binary', 'HEAD']);
  if (!r.ok) throw new Error(`git diff failed in worktree: ${r.err}`);
  return r.out;
}

/**
 * Apply a patch.
 *  index:true  (inside a worktree we own): `git apply --index`, falling back to `--3way` (may leave conflict markers).
 *  index:false (the user's working tree): working-tree-only `git apply`, falling back to `--3way`.
 */
async function applyPatch(dir, patch, { index }) {
  if (!patch.trim()) return { result: 'empty' };
  const first = await git(dir, ['apply', ...(index ? ['--index'] : []), '--whitespace=nowarn', '-'], patch);
  if (first.ok) return { result: 'applied' };
  const three = await git(dir, ['apply', '--3way', '--whitespace=nowarn', '-'], patch);
  if (three.ok) return { result: 'applied-3way' };
  // "Applied patch to 'x' with conflicts." = applied, markers left in x. Anything else = nothing was applied
  // (e.g. the file is still unmerged from an earlier conflict), so the patch must be applied by hand.
  const conflicted = /with conflicts/i.test(three.err) && !/^error:/im.test(three.err.replace(/^error: patch failed.*$|^error: .*patch does not apply$/gim, ''));
  return { result: conflicted ? 'conflict' : 'failed', error: three.err || first.err };
}

async function removeUnlocked(repo, dir) {
  if (!fs.existsSync(dir)) return true;
  for (let i = 0; i < 5; i++) {
    await git(repo, ['worktree', 'remove', '--force', dir]);
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* retry */ }
    if (!fs.existsSync(dir)) break;
    await new Promise((r) => setTimeout(r, 500 * (i + 1))); // Windows: a just-exited process may still hold the folder
  }
  await git(repo, ['worktree', 'prune']);
  return !fs.existsSync(dir);
}

/** Best-effort cleanup; never throws. */
const remove = (repo, dir) => withLock(repo, () => removeUnlocked(repo, dir)).catch(() => false);

function removeAll(repo, runId) {
  return withLock(repo, async () => {
    const base = path.join(ROOT, runId);
    if (!fs.existsSync(base)) return;
    for (const slot of fs.readdirSync(base)) await removeUnlocked(repo, path.join(base, slot));
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* pruned next time */ }
  }).catch(() => {});
}

const changedFiles = (patch) => [...new Set([...patch.matchAll(/^diff --git a\/(.+?) b\//gm)].map((m) => m[1]))];

module.exports = { isGitRepo, isDirty, create, capturePatch, applyPatch, remove, removeAll, changedFiles };
