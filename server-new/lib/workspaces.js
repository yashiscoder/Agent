// Ticket workspaces: every ticket chat works in its own folder (a git worktree) on its own branch, created from the
// freshly fetched origin/<base>, so parallel tickets never share or overwrite files and always start from the main code.
//
//   <project>-tickets/<KEY>/      ← full or partial checkout of the branch
//     .git                        ← one-line file pointing at the project's .git (history is shared, not copied)
//     node_modules ⇢              ← junction to the project's node_modules (no install, no extra disk)
//
// Large repositories (more tracked files than the threshold) get a partial ("sparse", cone) checkout: the root files,
// the project's always-included folders and the AI framework folders first; the folders TaskArchitect plans to touch are
// added after planning, and agents may add more with `git sparse-checkout add <folder>`.
// After the pull request the workspace is removed (the branch stays); a ticket that comes back reuses its branch.

const fs = require('node:fs');
const path = require('node:path');
const gitops = require('./gitops');

const T = { fetch: 60e3, add: 180e3, local: 30e3 };
const KEY_RE = /[^A-Za-z0-9._-]+/g;
const BASE_FOLDERS = ['config', 'manifest', 'scripts', '.husky', '.vscode', 'ai-instructions', '.claude', '.github', '.agents'];
const DEFAULTS = { enabled: true, root: '', sparseAbove: 3000, alwaysInclude: [], keepDays: 0, branchPrefix: 'feature/' };

const git = (cwd, args, timeout = T.local) => gitops.git(cwd, args, { timeout });

/** The project's workspace options (Edit project → Git). */
function optionsOf(project) {
  const w = project?.git?.workspaces || {};
  return { ...DEFAULTS, ...w, alwaysInclude: Array.isArray(w.alwaysInclude) ? w.alwaysInclude : [] };
}

function rootOf(project) {
  const o = optionsOf(project);
  if (o.root) return path.resolve(o.root);
  const repo = path.resolve(project.repoPath);
  return path.join(path.dirname(repo), `${path.basename(repo)}-tickets`);
}

const keyOf = (run) => String(run.source?.key || run.source?.id || run.id).replace(KEY_RE, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 60) || run.id;

/** Whether this chat should get its own workspace. */
function wanted(run, project) {
  if (!project || !project.git || run.mode === 'setup' || run.permissionMode === 'plan') return false;
  if (!optionsOf(project).enabled) return false;
  return ['ticket', 'webhook', 'assembla'].includes(run.source?.type) || run.mode === 'flow';
}

/** Junction (Windows) / symlink to the project's node_modules, so tests run without an install. */
function linkNodeModules(repo, dir) {
  const src = path.join(repo, 'node_modules');
  const dst = path.join(dir, 'node_modules');
  if (!fs.existsSync(src) || fs.existsSync(dst)) return false;
  try { fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir'); return true; } catch { return false; }
}

/**
 * Create (or reuse) the ticket's workspace. → { dir, branch, base, created, sparse, notes[] }
 * Always starts from the latest origin/<base> (fetched first); an existing branch of the ticket is reused as it is.
 */
async function create(run, project) {
  const repo = path.resolve(project.repoPath);
  const cfg = project.git || {};
  const o = optionsOf(project);
  const notes = [];
  const t0 = Date.now();
  const key = keyOf(run);
  const dir = path.join(rootOf(project), key);
  const branch = `${o.branchPrefix || 'feature/'}${key}`;
  if (!(await gitops.checkBranch(branch)).ok) throw new Error(`"${branch}" is not a valid branch name`);

  // Reuse: the workspace of this ticket is still there (stopped earlier, or kept).
  if (fs.existsSync(path.join(dir, '.git'))) {
    const cur = (await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).out.trim();
    notes.push(`Reusing the workspace of ${key} (branch ${cur}).`);
    linkNodeModules(repo, dir);
    return { dir, branch: cur, base: cfg.baseBranch || 'main', created: false, sparse: fs.existsSync(path.join(repo, '.git', 'worktrees', path.basename(dir), 'info', 'sparse-checkout')), notes, ms: Date.now() - t0 };
  }

  // Latest main code.
  const base = cfg.baseBranch || (await git(repo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).out.trim().replace(/^origin\//, '') || 'main';
  const hasOrigin = (await git(repo, ['remote'])).out.split(/\r?\n/).includes('origin');
  if (hasOrigin) {
    const f = await git(repo, ['fetch', '--quiet', '--no-tags', 'origin', `refs/heads/${base}:refs/remotes/origin/${base}`], T.fetch);
    if (!f.ok) notes.push(`Could not fetch origin/${base} (${f.err.split('\n')[0]}); used the local copy.`);
  }
  const remoteRef = `refs/remotes/origin/${base}`;
  const start = hasOrigin && (await git(repo, ['rev-parse', '--verify', '--quiet', remoteRef])).ok ? remoteRef : `refs/heads/${base}`;
  if (!(await git(repo, ['rev-parse', '--verify', '--quiet', start])).ok) throw new Error(`Base branch "${base}" was not found locally or on origin`);

  // Branch: reuse the ticket's branch when it exists (the ticket came back), else a new one from the latest base.
  const exists = (await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).ok;
  const remoteBranch = !exists && hasOrigin && (await git(repo, ['ls-remote', '--exit-code', '--heads', 'origin', branch], T.fetch)).ok;
  if (remoteBranch) await git(repo, ['fetch', '--quiet', '--no-tags', 'origin', `refs/heads/${branch}:refs/heads/${branch}`], T.fetch);

  // Size: partial checkout only pays off for big repositories.
  const count = (await git(repo, ['ls-tree', '-r', '--name-only', start], T.fetch)).out.split('\n').filter(Boolean).length;
  const sparse = o.sparseAbove > 0 && count > o.sparseAbove;

  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const addArgs = ['worktree', 'add', ...(sparse ? ['--no-checkout'] : [])];
  const r = exists || remoteBranch
    ? await git(repo, [...addArgs, dir, branch], T.add)
    : await git(repo, [...addArgs, '-b', branch, dir, start], T.add);
  if (!r.ok) throw new Error(`Could not create the workspace: ${r.err.split('\n')[0]}`);
  if (sparse) {
    const folders = [...new Set([...BASE_FOLDERS, ...o.alwaysInclude])];
    await git(dir, ['sparse-checkout', 'init', '--cone']);
    await git(dir, ['sparse-checkout', 'set', ...folders.filter(validFolder)]);
    const co = await git(dir, ['checkout', branch], T.add);
    if (!co.ok) throw new Error(`Checkout failed: ${co.err.split('\n')[0]}`);
    notes.push(`Partial checkout (${count} files in the repository): root files and ${folders.length} base folder(s); the planned folders are added after TaskArchitect.`);
  }
  await git(dir, ['config', 'core.longpaths', 'true']);
  const nm = linkNodeModules(repo, dir);
  notes.unshift(`${exists || remoteBranch ? 'Workspace on the existing branch' : 'New workspace on branch'} ${branch}${exists || remoteBranch ? '' : ` from ${start.replace(/^refs\/(remotes|heads)\//, '')}`} (${Date.now() - t0} ms)${nm ? ', node_modules linked' : ''}.`);
  return { dir, branch, base, created: true, sparse, files: count, notes, ms: Date.now() - t0 };
}

const validFolder = (f) => typeof f === 'string' && /^[\w.@-][\w.@\/-]{0,200}$/.test(f) && !f.includes('..');

/** Add folders to a partial checkout (after planning, or on request). Returns the folders added. */
async function addFolders(dir, folders) {
  if (!fs.existsSync(path.join(dir, '.git'))) return [];
  const isSparse = (await git(dir, ['config', '--get', 'core.sparseCheckout'])).out.trim() === 'true';
  if (!isSparse) return [];
  const list = [...new Set((folders || []).map((f) => String(f).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')).filter(validFolder))].slice(0, 50);
  if (!list.length) return [];
  const r = await git(dir, ['sparse-checkout', 'add', ...list], T.add);
  return r.ok ? list : [];
}

/**
 * Bring the latest origin/<base> into the ticket branch before testing / before the PR ("each has the main code").
 * Uncommitted work is kept (stash → merge → pop). → { status: 'current'|'merged'|'conflict'|'skipped', files?, note }
 */
async function syncWithBase(dir, base) {
  if (!fs.existsSync(path.join(dir, '.git'))) return { status: 'skipped', note: 'no workspace' };
  const f = await git(dir, ['fetch', '--quiet', '--no-tags', 'origin', `refs/heads/${base}:refs/remotes/origin/${base}`], T.fetch);
  if (!f.ok) return { status: 'skipped', note: `could not fetch origin/${base}` };
  const behind = Number((await git(dir, ['rev-list', '--count', `HEAD..origin/${base}`])).out.trim() || 0);
  if (!behind) return { status: 'current', note: `up to date with origin/${base}` };
  const id = ['-c', 'user.name=AGENTOVIX', '-c', 'user.email=cc@localhost', '-c', 'commit.gpgsign=false'];
  const dirty = (await git(dir, ['status', '--porcelain'])).out.trim().length > 0;
  if (dirty) await git(dir, ['stash', 'push', '--include-untracked', '-m', 'cc-sync']);
  const m = await git(dir, [...id, 'merge', '--no-edit', '--no-ff', '-m', `Merge origin/${base} into the ticket branch`, `origin/${base}`], T.add);
  if (!m.ok) {
    const files = (await git(dir, ['diff', '--name-only', '--diff-filter=U'])).out.split('\n').filter(Boolean);
    await git(dir, ['merge', '--abort']);
    if (dirty) await git(dir, ['stash', 'pop']);
    return { status: 'conflict', files, note: `origin/${base} moved ${behind} commit(s) ahead and conflicts with this ticket in ${files.join(', ') || 'some files'}` };
  }
  if (dirty) {
    const p = await git(dir, ['stash', 'pop']);
    if (!p.ok) {
      const files = (await git(dir, ['diff', '--name-only', '--diff-filter=U'])).out.split('\n').filter(Boolean);
      return { status: 'conflict', files, note: `merged ${behind} new commit(s) of origin/${base}, but this ticket's uncommitted changes conflict with them in ${files.join(', ') || 'some files'} (conflict markers left in the files)` };
    }
  }
  return { status: 'merged', note: `merged ${behind} new commit(s) of origin/${base}` };
}

/** Remove a finished ticket's workspace (the branch stays). Never throws. */
async function remove(project, dir) {
  try {
    const repo = path.resolve(project.repoPath);
    // node_modules is a link to the PROJECT's packages: unlink it first, so removing the workspace can never follow it.
    const nm = path.join(dir, 'node_modules');
    let st = null;
    try { st = fs.lstatSync(nm); } catch { /* none */ }
    if (st && st.isSymbolicLink()) {
      try { fs.unlinkSync(nm); } catch { try { fs.rmdirSync(nm); } catch { /* checked below */ } }
      if (fs.existsSync(nm)) return false; // the link is still there: do not delete anything
    }
    await git(repo, ['worktree', 'remove', '--force', dir], T.add);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    await git(repo, ['worktree', 'prune']);
    return !fs.existsSync(dir);
  } catch { return false; }
}

module.exports = { DEFAULTS, optionsOf, rootOf, keyOf, wanted, create, addFolders, syncWithBase, remove };
