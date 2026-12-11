// Git per project: validation of the project's git settings, repo status, connection test, clone, a branch per chat,
// commit and push. Every git call goes through execFile with an argument array (no shell), interactive prompts off,
// only https/http/ssh/file transports allowed, and a timeout. Never force-pushes, never rewrites history.

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const httpError = (status, message, extra) => Object.assign(new Error(message), { status }, extra || {});

const PROTECTED = ['main', 'master', 'develop'];
const BRANCH_MODES = ['none', 'per-chat'];
const MAX_MESSAGE = 500;
const T = { local: 20e3, remote: 15e3, fetch: 30e3, clone: Number(process.env.GIT_CLONE_TIMEOUT_MS) || 120e3, push: 120e3, commit: 60e3 };

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0', // never wait for a username/password on a terminal nobody sees
  GIT_ALLOW_PROTOCOL: 'https:http:ssh:file', // no ext::, fd::, git:// or other transports
  GCM_INTERACTIVE: process.env.GCM_INTERACTIVE || 'auto',
  LC_ALL: 'C', LANG: 'C', // stable English messages to parse
};
const BASE_ARGS = ['-c', 'protocol.ext.allow=never', '-c', 'protocol.fd.allow=never', '-c', 'core.quotepath=false', '-c', 'color.ui=false'];

/** Run git. Resolves { ok, code, out, err, timedOut }; never rejects. */
function git(cwd, args, { timeout = T.local, input } = {}) {
  return new Promise((resolve) => {
    let p;
    try {
      p = execFile('git', [...BASE_ARGS, ...args], { cwd, env: GIT_ENV, timeout, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => resolve({
          ok: !err, code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, out: stdout || '',
          err: String(stderr || (err && !err.killed ? err.message : '') || '').trim(), timedOut: Boolean(err && err.killed),
        }));
    } catch (e) { return resolve({ ok: false, code: -1, out: '', err: e.message, timedOut: false }); }
    if (input !== undefined) { p.stdin.on('error', () => {}); p.stdin.end(input); }
  });
}

// One mutating git operation per repo at a time (switch, commit, push, clone).
const locks = new Map();
function withLock(repo, fn) {
  const key = path.resolve(String(repo)).toLowerCase();
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(key, next.catch(() => {}));
  return next;
}

// ---------- validation (pure; public/git-ui.js mirrors these rules, the server is authoritative) ----------

const CTRL_OR_SPACE = /[\s\x00-\x1f\x7f]/;
const WIN_ABS = /^[A-Za-z]:[\\/]/;
const UNC = /^\\\\[^\\/\s]+[\\/][^\\/\s]+/;
const SCP = /^(?:([A-Za-z0-9._-]+)@)?([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?):(?!\/\/)(.+)$/;
const CRED_MSG = 'Do not put a username:password or token in the remote URL (it would be stored in plain text and shown in logs). '
  + 'Use the URL without credentials and sign in once with the Git Credential Manager (or an SSH key).';

/** Classify and validate a remote URL. Returns { ok, value, kind, warning } or { ok:false, error }. '' = no remote. */
function validateRemoteUrl(input) {
  const url = String(input ?? '').trim();
  if (!url) return { ok: true, value: '', kind: 'none' };
  if (url.length > 500) return { ok: false, error: 'Remote URL is too long (max 500 characters)' };
  if (CTRL_OR_SPACE.test(url)) return { ok: false, error: 'Remote URL must not contain spaces or control characters' };
  if (url.startsWith('-')) return { ok: false, error: 'Remote URL must not start with "-"' };
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(url)) return { ok: false, error: 'Transport helpers like ext:: or fd:: are not allowed. Use https://, ssh://, git@host:path or a local folder' };
  if (WIN_ABS.test(url) || UNC.test(url) || url.startsWith('/')) {
    if (/(^|[\\/])\.\.([\\/]|$)/.test(url)) return { ok: false, error: 'Local remote path must not contain ".."' };
    return { ok: true, value: url, kind: 'local' };
  }
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url);
  if (scheme) {
    const s = scheme[1].toLowerCase();
    if (!['https', 'http', 'ssh'].includes(s)) return { ok: false, error: `"${s}://" remotes are not allowed. Use https://, ssh://, git@host:path or a local folder` };
    let u;
    try { u = new URL(url); } catch { return { ok: false, error: 'Remote URL is not a valid URL' }; }
    if (!u.hostname) return { ok: false, error: 'Remote URL has no host' };
    if (u.password || ((s === 'https' || s === 'http') && u.username)) return { ok: false, error: CRED_MSG };
    if (u.search || u.hash) return { ok: false, error: 'Remote URL must not contain ?query or #fragment' };
    if (!u.pathname || u.pathname === '/') return { ok: false, error: 'Remote URL needs a repository path, e.g. https://host/org/repo.git' };
    return { ok: true, value: url, kind: s, warning: s === 'http' ? 'http:// is not encrypted: prefer https:// or ssh://' : undefined };
  }
  if (/^[^@/]*:[^@/]*@/.test(url)) return { ok: false, error: CRED_MSG };
  const m = SCP.exec(url);
  if (m) {
    if (m[3].startsWith('-')) return { ok: false, error: 'Repository path must not start with "-"' };
    return { ok: true, value: url, kind: 'scp' };
  }
  return { ok: false, error: 'Unrecognized remote URL. Use https://host/org/repo.git, ssh://git@host/org/repo.git, git@host:org/repo.git or an absolute local path' };
}

// Our own pre-check, a strict subset of what `git check-ref-format --branch` accepts.
const BRANCH_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*(?:^|\/)\.)(?!.*\.lock(?:\/|$))(?!.*[/.]$)[A-Za-z0-9._/-]{1,100}$/;

function validateBranchName(input, label = 'Branch name') {
  const b = String(input ?? '').trim();
  if (!b) return { ok: false, error: `${label} is required` };
  if (b === 'HEAD' || b === '@') return { ok: false, error: `${label} cannot be "${b}"` };
  if (!BRANCH_RE.test(b)) return { ok: false, error: `${label} "${b.slice(0, 60)}" is not a valid branch name (letters, digits, . _ - /; no "..", no leading "-" or ".", no trailing "/" or ".", not ending in .lock)` };
  return { ok: true, value: b };
}

function validatePrefix(input) {
  const p = String(input ?? '').trim();
  if (!p) return { ok: true, value: '' };
  if (p.length > 40) return { ok: false, error: 'Branch prefix is limited to 40 characters' };
  const r = validateBranchName(`${p}x`, 'Branch prefix');
  return r.ok ? { ok: true, value: p } : { ok: false, error: `Branch prefix "${p}" is not valid (e.g. "cc/" or "feature/claude-")` };
}

/** Validate a project git config. null/false = feature off. Throws 400 with a clear message. */
function normalizeConfig(input) {
  if (input === null || input === false) return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw httpError(400, 'Git settings must be an object');
  const remote = validateRemoteUrl(input.remoteUrl);
  if (!remote.ok) throw httpError(400, remote.error);
  let baseBranch = '';
  if (String(input.baseBranch ?? '').trim()) {
    const b = validateBranchName(input.baseBranch, 'Base branch');
    if (!b.ok) throw httpError(400, b.error);
    baseBranch = b.value;
  }
  const branchMode = input.branchMode === undefined ? 'none' : input.branchMode;
  if (!BRANCH_MODES.includes(branchMode)) throw httpError(400, 'Branch mode must be "none" or "per-chat"');
  const prefix = validatePrefix(input.branchPrefix === undefined ? 'cc/' : input.branchPrefix);
  if (!prefix.ok) throw httpError(400, prefix.error);
  for (const k of ['autoCommit', 'push']) if (input[k] !== undefined && typeof input[k] !== 'boolean') throw httpError(400, `${k} must be true or false`);
  const prConnectionId = String(input.prConnectionId || '').trim();
  if (prConnectionId && !/^[\w-]{1,40}$/.test(prConnectionId)) throw httpError(400, 'Bad pull request connection');
  return { remoteUrl: remote.value, baseBranch, branchMode, branchPrefix: prefix.value, autoCommit: input.autoCommit === true, push: input.push === true, prConnectionId, workspaces: normalizeWorkspaces(input.workspaces) };
}

/** Ticket workspaces (see workspaces.js): on by default. */
function normalizeWorkspaces(w) {
  const b = w && typeof w === 'object' ? w : {};
  const int = (v, d, lo, hi, what) => { if (v === undefined || v === '') return d; const n = Math.round(Number(v)); if (!Number.isFinite(n) || n < lo || n > hi) throw httpError(400, `${what}: ${lo} to ${hi}`); return n; };
  const root = String(b.root || '').trim();
  if (root && (!path.isAbsolute(root) || CTRL_OR_SPACE.test(root.replace(/ /g, '')) || root.length > 300)) throw httpError(400, 'Workspace folder: a full path, e.g. C:\\cc');
  const pre = validatePrefix(b.branchPrefix === undefined ? 'feature/' : b.branchPrefix);
  if (!pre.ok) throw httpError(400, pre.error);
  const include = (Array.isArray(b.alwaysInclude) ? b.alwaysInclude : String(b.alwaysInclude || '').split(',')).map((x) => String(x).trim().replace(/\\/g, '/')).filter(Boolean);
  for (const f of include) if (!/^[\w.@-][\w.@\/-]{0,200}$/.test(f) || f.includes('..')) throw httpError(400, `Folder "${f.slice(0, 40)}" is not a valid folder inside the repository`);
  return { enabled: b.enabled !== false, root, branchPrefix: pre.value || 'feature/', sparseAbove: int(b.sparseAbove, 3000, 0, 10000000, 'Partial checkout above'), alwaysInclude: include.slice(0, 30), keepDays: int(b.keepDays, 0, 0, 90, 'Keep finished workspaces (days)') };
}

/** What the browser sees: only the known fields (a config never holds secrets: credentials in URLs are rejected). */
function publicConfig(cfg) {
  if (!cfg) return null;
  return { remoteUrl: redactUrl(cfg.remoteUrl || ''), baseBranch: cfg.baseBranch || '', branchMode: cfg.branchMode || 'none',
    branchPrefix: cfg.branchPrefix ?? 'cc/', autoCommit: Boolean(cfg.autoCommit), push: Boolean(cfg.push), prConnectionId: cfg.prConnectionId || '', workspaces: cfg.workspaces || normalizeWorkspaces({}) };
}

/** Hide user:password@ in a URL (e.g. an existing origin that has a token in it). */
function redactUrl(url) {
  return String(url || '').replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^@/]*)@/, (all, s, cred) => (cred.includes(':') || /^https?/i.test(s) ? `${s}***@` : all));
}
const hasCredentials = (url) => redactUrl(url) !== String(url || '');

/** Async authoritative branch check: `git check-ref-format --branch` after our regex. */
async function checkBranch(name, label) {
  const r = validateBranchName(name, label);
  if (!r.ok) return r;
  const g = await git(process.cwd(), ['check-ref-format', '--branch', r.value]);
  return g.ok ? r : { ok: false, error: `${label || 'Branch name'} "${r.value}" is rejected by git: ${g.err.replace(/^fatal: /, '')}` };
}

/** normalizeConfig plus git's own ref-format check for the base branch and the prefix. */
async function validateConfig(input) {
  const cfg = normalizeConfig(input);
  if (!cfg) return null;
  if (cfg.baseBranch) { const r = await checkBranch(cfg.baseBranch, 'Base branch'); if (!r.ok) throw httpError(400, r.error); }
  if (cfg.branchPrefix) { const r = await checkBranch(`${cfg.branchPrefix}x`, 'Branch prefix'); if (!r.ok) throw httpError(400, `Branch prefix "${cfg.branchPrefix}" is not valid`); }
  return cfg;
}

// ---------- repo inspection ----------

const exists = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const isEmptyDir = (p) => { try { return fs.readdirSync(p).length === 0; } catch { return false; } };

/** Comparable form of a remote URL (case-insensitive host, no trailing / or .git, local paths resolved). */
function normRemote(url) {
  let u = String(url || '').trim();
  if (!u) return '';
  if (WIN_ABS.test(u) || UNC.test(u) || u.startsWith('/') || /^file:\/\//i.test(u)) {
    u = u.replace(/^file:\/\/\/?/i, process.platform === 'win32' ? '' : '/');
    return path.resolve(u).replace(/[\\/]+$/, '').replace(/\.git$/i, '').replace(/\\/g, '/').toLowerCase();
  }
  u = redactUrl(u).replace(/\/+$/, '').replace(/\.git$/i, '');
  const scp = SCP.exec(u);
  if (scp && !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(u)) return `ssh://${(scp[1] || '').toLowerCase()}@${scp[2].toLowerCase()}/${scp[3].replace(/^\//, '')}`;
  try {
    const x = new URL(u);
    const user = x.protocol === 'ssh:' ? `${x.username.toLowerCase()}@` : '';
    const port = x.port && !((x.protocol === 'https:' && x.port === '443') || (x.protocol === 'ssh:' && x.port === '22')) ? `:${x.port}` : '';
    return `${x.protocol === 'http:' ? 'https:' : x.protocol}//${user}${x.hostname.toLowerCase()}${port}${x.pathname.replace(/\/+$/, '')}`;
  } catch { return u.toLowerCase(); }
}
const sameRemote = (a, b) => normRemote(a) === normRemote(b);

async function currentBranch(repo) {
  const r = await git(repo, ['symbolic-ref', '--short', '-q', 'HEAD']);
  return r.ok ? r.out.trim() : null;
}
const refExists = async (repo, ref) => (await git(repo, ['show-ref', '--verify', '--quiet', ref])).ok;
async function remotesOf(repo) { return parseRemotes((await git(repo, ['remote', '-v'])).out); }
function parseRemotes(text) {
  const map = new Map();
  for (const line of String(text || '').split('\n')) {
    const m = /^(\S+)\s+(\S+)\s+\(fetch\)/.exec(line);
    if (m) map.set(m[1], m[2]);
  }
  return [...map].map(([name, url]) => ({ name, url }));
}

/**
 * Status of a project's repo against its git config.
 * → { isRepo, hasHead, branch, detached, dirty, dirtyCount, ahead, behind, upstream, remotes, originMatches, toplevel, problems, warnings }
 */
async function status(repoPath, cfg) {
  const out = { isRepo: false, hasHead: false, branch: null, detached: false, dirty: false, dirtyCount: 0, ahead: null, behind: null,
    upstream: null, remotes: [], originMatches: null, toplevel: null, configured: Boolean(cfg), emptyFolder: false, problems: [], warnings: [] };
  if (!repoPath || !exists(repoPath)) { out.problems.push(`Folder not found: ${repoPath || '(none)'}`); return out; }
  out.emptyFolder = isEmptyDir(repoPath);
  // Few git processes, in parallel: spawning git is slow on Windows (antivirus), so this matters.
  const base = cfg?.baseBranch;
  const [top, st, rem, refs] = await Promise.all([
    git(repoPath, ['rev-parse', '--show-toplevel']),
    git(repoPath, ['status', '--porcelain=v2', '--branch', '-uall']),
    git(repoPath, ['remote', '-v']),
    base ? git(repoPath, ['for-each-ref', '--format=%(refname)', `refs/heads/${base}`, `refs/remotes/origin/${base}`]) : Promise.resolve({ out: '' }),
  ]);
  if (!top.ok) {
    if (top.code === -1 && /ENOENT/.test(top.err)) { out.problems.push('git is not installed or not on PATH'); return out; }
    out.problems.push(out.emptyFolder && cfg?.remoteUrl ? 'The folder is empty: use "Clone into folder" to get the repository' : 'This folder is not a git repository');
    return out;
  }
  out.isRepo = true;
  out.toplevel = path.resolve(top.out.trim());
  if (path.resolve(repoPath).toLowerCase() !== out.toplevel.toLowerCase()) out.warnings.push(`The project folder is inside the repository ${out.toplevel}`);
  let head = null, oid = null, files = 0, tracked = 0;
  for (const line of st.out.split('\n')) {
    if (line.startsWith('# branch.oid ')) oid = line.slice(13).trim();
    else if (line.startsWith('# branch.head ')) head = line.slice(14).trim();
    else if (line.startsWith('# branch.upstream ')) out.upstream = line.slice(18).trim();
    else if (line.startsWith('# branch.ab ')) { const m = /\+(\d+) -(\d+)/.exec(line); if (m) { out.ahead = Number(m[1]); out.behind = Number(m[2]); } }
    else if (line && !line.startsWith('#')) { files++; if (!line.startsWith('? ') && !line.startsWith('! ')) tracked++; }
  }
  out.hasHead = Boolean(oid) && oid !== '(initial)';
  out.branch = head && head !== '(detached)' ? head : null;
  out.detached = head === '(detached)';
  if (out.ahead === null) out.upstream = null; // upstream configured but gone: treat as none
  if (!out.hasHead) out.problems.push(out.branch ? `No commit yet on ${out.branch}: commit a baseline first` : 'No commit yet: commit a baseline first');
  if (out.detached) out.problems.push('HEAD is detached (not on a branch): switch to a branch first');
  out.dirtyCount = files; out.dirty = files > 0; out.trackedChanges = tracked; // tracked = changes to files git knows (untracked files excluded)
  if (out.dirty) out.warnings.push(`${files} uncommitted change${files === 1 ? '' : 's'} in the working tree`);
  const rawRemotes = parseRemotes(rem.out);
  out.remotes = rawRemotes.map((r) => ({ name: r.name, url: redactUrl(r.url), hasCredentials: hasCredentials(r.url) }));
  for (const r of out.remotes) if (r.hasCredentials) out.warnings.push(`Remote "${r.name}" has credentials in its URL: remove them (git remote set-url ${r.name} <url>) and use the credential manager`);
  const origin = out.remotes.find((r) => r.name === 'origin');
  if (cfg?.remoteUrl) {
    if (!origin) { out.originMatches = false; out.problems.push(`No "origin" remote. Add it: git remote add origin ${cfg.remoteUrl}`); }
    else {
      out.originMatches = sameRemote(rawRemotes.find((r) => r.name === 'origin').url, cfg.remoteUrl);
      if (!out.originMatches) out.problems.push(`origin points to ${origin.url}, not the configured ${redactUrl(cfg.remoteUrl)}`);
    }
  }
  if (out.behind > 0) out.warnings.push(`${out.branch} is ${out.behind} commit${out.behind === 1 ? '' : 's'} behind ${out.upstream}`);
  if (base && out.hasHead) {
    const found = refs.out.split('\n').map((s) => s.trim());
    const local = found.includes(`refs/heads/${base}`);
    const remote = Boolean(origin) && found.includes(`refs/remotes/origin/${base}`);
    if (!local && !remote) out.problems.push(`Base branch "${base}" does not exist locally${origin ? ' or on origin (fetch first?)' : ''}`);
    else if (!local) out.warnings.push(`Base branch "${base}" exists only on origin; chats branch from origin/${base}`);
    else if (origin && !remote) out.warnings.push(`Base branch "${base}" is not on origin yet`);
  }
  return out;
}

/** Local and origin branches (falls back to ls-remote of the configured URL when the folder is not a repo yet). */
async function branches(repoPath, cfg) {
  const res = { local: [], remote: [], current: null, source: 'local' };
  if (exists(repoPath) && (await git(repoPath, ['rev-parse', '--git-dir'])).ok) {
    const [l, r] = await Promise.all([
      git(repoPath, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']),
      git(repoPath, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin']),
    ]);
    res.local = l.out.split('\n').map((s) => s.trim()).filter(Boolean);
    res.remote = r.out.split('\n').map((s) => s.trim().replace(/^origin\//, '')).filter((s) => s && s !== 'HEAD' && s !== 'origin');
    res.current = await currentBranch(repoPath);
    return res;
  }
  if (cfg?.remoteUrl) {
    const ls = await lsRemote(cfg.remoteUrl);
    if (!ls.ok) throw httpError(502, ls.error);
    return { ...res, remote: ls.heads, source: 'remote' };
  }
  return res;
}

async function lsRemote(url) {
  const v = validateRemoteUrl(url);
  if (!v.ok) return { ok: false, error: v.error };
  const r = await git(process.cwd(), ['ls-remote', '--heads', '--', v.value], { timeout: T.remote });
  if (r.timedOut) return { ok: false, error: `No answer from ${redactUrl(url)} within ${T.remote / 1000} s (network, VPN, or a sign-in window waiting?)` };
  if (!r.ok) return { ok: false, error: explain(r.err) };
  const heads = r.out.split('\n').map((l) => (/\trefs\/heads\/(.+)$/.exec(l) || [])[1]).filter(Boolean);
  return { ok: true, heads };
}

/** Turn git's stderr into a short, useful message. */
function explain(err) {
  const e = String(err || '').replace(/^(fatal|error): /gm, '').trim();
  if (/Authentication failed|could not read Username|terminal prompts disabled|403|401/i.test(e)) return `Authentication failed. Sign in once with the Git Credential Manager (run a git fetch in a terminal) or set up an SSH key. (${firstLine(e)})`;
  if (/Permission denied \(publickey/i.test(e)) return 'SSH key rejected (Permission denied (publickey)). Add your SSH key to the git host or use https.';
  if (/Host key verification failed/i.test(e)) return 'SSH host key not trusted yet: connect once in a terminal (ssh -T git@host) to accept it.';
  if (/Could not resolve host|getaddrinfo|Name or service not known/i.test(e)) return `Host not found: ${firstLine(e)}`;
  if (/does not appear to be a git repository|repository .* not found|not found/i.test(e)) return `Repository not found or no access: ${firstLine(e)}`;
  if (/transport .* not allowed/i.test(e)) return `Transport not allowed: ${firstLine(e)}`;
  return firstLine(e) || 'git failed';
}
const firstLine = (s) => String(s || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 2).join(' ').slice(0, 300);

/** Connection test: a checklist of { id, label, status: ok|warn|fail, detail }. */
async function test(project, draftCfg) {
  const checks = [];
  const add = (id, label, st, detail = '') => checks.push({ id, label, status: st, detail });
  const repo = project.repoPath;
  let cfg;
  try { cfg = draftCfg !== undefined ? await validateConfig(draftCfg) : project.git ? await validateConfig(project.git) : null; add('config', 'Settings are valid', 'ok'); } catch (e) { add('config', 'Settings are valid', 'fail', e.message); return finish(); }
  const ver = await git(process.cwd(), ['--version']);
  if (!ver.ok) { add('git', 'git is installed', 'fail', 'git was not found on PATH'); return finish(); }
  add('git', 'git is installed', 'ok', ver.out.trim().replace(/^git version /, ''));
  if (cfg?.remoteUrl) { const v = validateRemoteUrl(cfg.remoteUrl); if (v.warning) add('transport', 'Secure transport', 'warn', v.warning); }
  const st = await status(repo, cfg);
  if (!exists(repo)) add('folder', 'Project folder', 'fail', `Folder not found: ${repo}`);
  else if (!st.isRepo) add('folder', 'Project folder is a git repository', st.emptyFolder && cfg?.remoteUrl ? 'warn' : 'fail', st.emptyFolder ? 'The folder is empty: clone the repository into it' : 'Not a git repository (git init, or clone into an empty folder)');
  else add('folder', 'Project folder is a git repository', st.hasHead && !st.detached ? 'ok' : 'warn',
    [st.branch ? `on ${st.branch}` : st.detached ? 'detached HEAD' : '', st.hasHead ? '' : 'no commit yet', st.dirty ? `${st.dirtyCount} uncommitted` : 'clean'].filter(Boolean).join(', '));
  const origin = st.remotes.find((r) => r.name === 'origin');
  const url = cfg?.remoteUrl || (st.isRepo ? (await remotesOf(repo)).find((r) => r.name === 'origin')?.url : '');
  if (!url) add('remote', 'Remote repository', 'warn', 'No remote configured and no origin: commits stay local, push is unavailable');
  else {
    const ls = await lsRemote(url);
    if (!ls.ok) add('remote', `Remote reachable (${redactUrl(url)})`, 'fail', ls.error);
    else {
      add('remote', `Remote reachable (${redactUrl(url)})`, 'ok', `${ls.heads.length} branch${ls.heads.length === 1 ? '' : 'es'}`);
      if (cfg?.baseBranch) add('base', `Base branch "${cfg.baseBranch}" on the remote`, ls.heads.includes(cfg.baseBranch) ? 'ok' : (ls.heads.length ? 'fail' : 'warn'),
        ls.heads.includes(cfg.baseBranch) ? '' : ls.heads.length ? `Not found. Remote branches: ${ls.heads.slice(0, 8).join(', ')}` : 'The remote is empty');
    }
  }
  if (st.isRepo && cfg?.remoteUrl) add('origin', 'origin matches the configured remote', st.originMatches ? 'ok' : 'fail', st.originMatches ? '' : origin ? `origin is ${origin.url}` : `No origin remote (git remote add origin ${cfg.remoteUrl})`);
  if (st.isRepo && cfg?.baseBranch && st.hasHead) {
    const local = await refExists(repo, `refs/heads/${cfg.baseBranch}`);
    add('base-local', `Base branch "${cfg.baseBranch}" in the local repo`, local ? 'ok' : 'warn', local ? '' : 'Not checked out locally (fetch first, or it is created from origin)');
  }
  if (st.isRepo) {
    const [n, e] = await Promise.all([git(repo, ['config', 'user.name']), git(repo, ['config', 'user.email'])]);
    add('identity', 'Commit author is set', n.out.trim() && e.out.trim() ? 'ok' : 'warn', n.out.trim() && e.out.trim() ? `${n.out.trim()} <${e.out.trim()}>` : 'Set git config --global user.name and user.email to commit');
  }
  return finish();
  function finish() {
    return { ok: !checks.some((c) => c.status === 'fail'), checks };
  }
}

/** Clone the configured remote into the project folder (only when it does not exist or is empty). */
async function clone(project, cfg = project.git) {
  const repo = project.repoPath;
  return withLock(repo, async () => {
    if (!cfg?.remoteUrl) throw httpError(400, 'Set the remote URL first');
    const v = validateRemoteUrl(cfg.remoteUrl);
    if (!v.ok) throw httpError(400, v.error);
    if (exists(repo) && !isEmptyDir(repo)) throw httpError(409, `${repo} is not empty. Clone only works into an empty or new folder.`);
    if (!exists(repo) && fs.existsSync(repo)) throw httpError(409, `${repo} exists and is not a folder`);
    const parent = path.dirname(path.resolve(repo));
    if (!exists(parent)) throw httpError(400, `Parent folder not found: ${parent}`);
    const args = ['clone', '--origin', 'origin', ...(cfg.baseBranch ? ['--branch', cfg.baseBranch] : []), '--', v.value, path.resolve(repo)];
    const r = await git(parent, args, { timeout: T.clone });
    if (!r.ok) {
      if (exists(repo)) for (const f of fs.readdirSync(repo)) fs.rmSync(path.join(repo, f), { recursive: true, force: true }); // leave it empty, not half-cloned
      throw httpError(502, r.timedOut ? `Clone did not finish within ${T.clone / 1000} s` : `Clone failed: ${explain(r.err)}`);
    }
    return { ok: true, path: path.resolve(repo), branch: await currentBranch(repo) };
  });
}

// ---------- per chat ----------

/** A branch-safe slug from the ticket key (PROJ-1, #42) or the run id. */
function runBranchKey(run) {
  const src = run.source || {};
  const raw = src.key || (['ticket', 'webhook', 'assembla'].includes(src.type) && (src.id ?? src.number)) || run.id;
  const s = String(raw).replace(/^#/, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/\.{2,}/g, '.').replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '').replace(/\.lock$/i, '-lock').slice(0, 60);
  return s || String(run.id).replace(/[^A-Za-z0-9-]/g, '');
}

/**
 * Called by runs.start() before the first turn. When the project uses a branch per chat and the tree is clean,
 * create <prefix><ticket-or-run-id> from the base branch (or switch to it when it exists). Never touches a dirty tree.
 * → null (feature off) or { branch, created, note, level }. Also records run.git.
 */
function prepareRun(run, project) {
  const cfg = project?.git;
  if (!cfg || cfg.branchMode !== 'per-chat' || !run?.repoPath) return Promise.resolve(null);
  const repo = run.repoPath;
  return withLock(repo, async () => {
    const note = (level, text, extra = {}) => ({ branch: null, created: false, level, note: text, ...extra });
    const st = await status(repo, null);
    if (!st.isRepo || !st.hasHead) return note('warn', 'Branch per chat skipped: the folder is not a git repository with a commit.');
    let branch = `${cfg.branchPrefix || ''}${runBranchKey(run)}`;
    if (!(await checkBranch(branch)).ok) branch = `${cfg.branchPrefix || ''}${String(run.id).replace(/[^A-Za-z0-9-]/g, '')}`;
    if (run.git?.branch && (await checkBranch(run.git.branch)).ok) branch = run.git.branch; // keep the chat's branch on retry
    if (st.branch === branch) { run.git = { ...(run.git || {}), branch, base: run.git?.base || cfg.baseBranch || null }; return { branch, created: false, level: 'info', note: `Working on branch ${branch}.` }; }
    if (st.trackedChanges) return note('warn', `Branch per chat skipped: ${st.trackedChanges} uncommitted change${st.trackedChanges === 1 ? '' : 's'} to tracked files in ${repo}. Claude works on the current branch${st.branch ? ` (${st.branch})` : ''}, so this work builds on it; commit or stash those changes to start every ticket from ${cfg.baseBranch || 'the base branch'}.`, { branch: st.branch });
    if (await refExists(repo, `refs/heads/${branch}`)) {
      const sw = await git(repo, ['switch', '--no-guess', branch]);
      if (!sw.ok) return note('warn', `Could not switch to ${branch}: ${explain(sw.err)}`, { branch: st.branch });
      run.git = { ...(run.git || {}), branch, base: run.git?.base || cfg.baseBranch || null };
      return { branch, created: false, level: 'info', note: `Switched to the existing branch ${branch}.` };
    }
    const base = cfg.baseBranch || st.branch;
    if (!base) return note('warn', 'Branch per chat skipped: no base branch configured and HEAD is detached.');
    const hasOrigin = (await remotesOf(repo)).some((r) => r.name === 'origin');
    let fetchNote = '';
    if (hasOrigin && cfg.remoteUrl) {
      const f = await git(repo, ['fetch', '--quiet', '--no-tags', 'origin', `refs/heads/${base}:refs/remotes/origin/${base}`], { timeout: T.fetch });
      if (!f.ok) fetchNote = ` (could not fetch origin/${base}: ${explain(f.err)}; used the local copy)`;
    }
    const local = await refExists(repo, `refs/heads/${base}`);
    const remote = hasOrigin && (await refExists(repo, `refs/remotes/origin/${base}`));
    let start = null;
    if (local && remote) start = (await git(repo, ['merge-base', '--is-ancestor', `refs/heads/${base}`, `refs/remotes/origin/${base}`])).ok ? `refs/remotes/origin/${base}` : `refs/heads/${base}`;
    else if (local) start = `refs/heads/${base}`;
    else if (remote) start = `refs/remotes/origin/${base}`;
    if (!start) return note('warn', `Branch per chat skipped: base branch "${base}" was not found locally or on origin.`, { branch: st.branch });
    const sw = await git(repo, ['switch', '--no-track', '-c', branch, start]);
    if (!sw.ok) return note('warn', `Could not create ${branch}: ${explain(sw.err)}`, { branch: st.branch });
    run.git = { ...(run.git || {}), branch, base, createdFrom: start.replace(/^refs\/(heads|remotes)\//, ''), commits: run.git?.commits || [] };
    return { branch, created: true, level: 'info', note: `Created branch ${branch} from ${run.git.createdFrom}${fetchNote}.` };
  });
}

const isProtected = (branch, cfg) => Boolean(branch) && (PROTECTED.includes(branch) || (cfg?.baseBranch && branch === cfg.baseBranch));

/** What the Changes tab shows: the branch this chat works on and its commit/push state. */
async function runInfo(run, project) {
  const cfg = project?.git || null;
  const repo = run.repoPath;
  const st = await status(repo, cfg);
  const info = {
    configured: Boolean(cfg), branchMode: cfg?.branchMode || 'none', isRepo: st.isRepo, hasHead: st.hasHead,
    branch: run.git?.branch || null, currentBranch: st.branch, detached: st.detached, base: run.git?.base || cfg?.baseBranch || null,
    onRunBranch: run.git?.branch ? st.branch === run.git.branch : true, dirty: st.dirty, dirtyCount: st.dirtyCount,
    ahead: st.ahead, behind: st.behind, upstream: st.upstream, hasOrigin: st.remotes.some((r) => r.name === 'origin'),
    originMatches: st.originMatches, protected: isProtected(st.branch, cfg), commits: (run.git?.commits || []).slice(-10),
    pushedAt: run.git?.pushedAt || null, running: run.status === 'running', problems: st.problems, warnings: st.warnings,
    suggestedMessage: suggestMessage(run),
  };
  if (st.branch && st.hasHead && !st.upstream && info.hasOrigin) {
    const base = info.base && (await refExists(repo, `refs/remotes/origin/${info.base}`)) ? `refs/remotes/origin/${info.base}` : null;
    if (base) { const c = await git(repo, ['rev-list', '--count', `${base}..HEAD`]); if (c.ok) info.aheadOfBase = Number(c.out.trim()); }
  }
  return info;
}

function suggestMessage(run) {
  const key = run.source?.key || '';
  let title = String(run.title || '').replace(/\s+/g, ' ').trim();
  if (key && title.toUpperCase().startsWith(String(key).toUpperCase())) title = title.slice(String(key).length).trim();
  return `${key ? `${key}: ` : ''}${title || 'Changes by Claude'}`.slice(0, 120);
}

function checkMessage(message) {
  const m = String(message ?? '').replace(/\r\n/g, '\n').trim();
  if (!m) throw httpError(400, 'Commit message is required');
  if (m.length > MAX_MESSAGE) throw httpError(400, `Commit message is limited to ${MAX_MESSAGE} characters`);
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(m)) throw httpError(400, 'Commit message must not contain control characters');
  return m;
}

/** Repo-relative paths only, inside the repo, no pathspec magic (we pass --literal-pathspecs). */
function checkPaths(repo, paths) {
  if (paths === undefined || paths === null) return null;
  if (!Array.isArray(paths)) throw httpError(400, 'paths must be a list of files');
  if (paths.length > 5000) throw httpError(400, 'Too many paths');
  const root = path.resolve(repo);
  const clean = [];
  for (const p of paths) {
    const s = String(p ?? '').replace(/\\/g, '/');
    if (!s || s.length > 1000 || /[\x00-\x1f]/.test(s) || s.startsWith('/') || WIN_ABS.test(s) || s.split('/').includes('..')) throw httpError(400, `Invalid path: ${s.slice(0, 100)}`);
    const abs = path.resolve(root, s);
    if (abs !== root && !abs.toLowerCase().startsWith(root.toLowerCase() + path.sep)) throw httpError(400, `Path is outside the repository: ${s.slice(0, 100)}`);
    clean.push(s);
  }
  return [...new Set(clean)];
}

/** Every path with uncommitted changes (both sides of a rename). */
async function changedPaths(repo) {
  const r = await git(repo, ['status', '--porcelain=v1', '-z', '-uall']);
  const set = new Set();
  const items = r.out.split('\0');
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.length < 4) continue;
    set.add(it.slice(3));
    if (/^[RC]/.test(it)) set.add(items[++i]);
  }
  return set;
}

/** Common checks before commit/push: repo, on a branch, the chat's own branch, not running. */
async function guard(run, project, { allowBase }) {
  const cfg = project?.git || null;
  if (run.status === 'running') throw httpError(409, 'Claude is still working on this chat: wait until it finishes');
  const st = await status(run.repoPath, cfg);
  if (!st.isRepo) throw httpError(400, 'This folder is not a git repository');
  if (st.detached) throw httpError(409, 'HEAD is detached: switch to a branch first');
  if (!st.branch) throw httpError(409, 'Not on a branch');
  if (run.git?.branch && st.branch !== run.git.branch) throw httpError(409, `The repository is on "${st.branch}" but this chat works on "${run.git.branch}". Switch back (git switch ${run.git.branch}) first.`);
  if (isProtected(st.branch, cfg) && !allowBase) throw httpError(409, `"${st.branch}" is a protected branch. Confirm to commit/push directly to it.`, { code: 'PROTECTED_BRANCH', branch: st.branch });
  return { cfg, st };
}

/** Stage and commit. paths = the files this chat changed (only those are staged); default = all changes. */
async function commit(run, project, { message, paths, allowBase } = {}) {
  const msg = checkMessage(message);
  const repo = run.repoPath;
  let list = checkPaths(repo, paths);
  if (list && !list.length) throw httpError(400, 'No files selected to commit');
  return withLock(repo, async () => {
    const { st } = await guard(run, project, { allowBase });
    const [n, e] = await Promise.all([git(repo, ['config', 'user.name']), git(repo, ['config', 'user.email'])]);
    if (!n.out.trim() || !e.out.trim()) throw httpError(400, 'Your git identity is not set. Run: git config --global user.name "Your Name" and git config --global user.email "you@example.com"');
    if (list) {
      // Keep only paths that still have changes (a file the chat changed and later reverted would make git add fail).
      const changed = await changedPaths(repo);
      list = list.filter((p) => changed.has(p) || [...changed].some((c) => c.startsWith(p.replace(/\/?$/, '/'))));
      if (!list.length) throw httpError(409, 'Nothing to commit: the files this chat changed have no uncommitted changes');
    }
    const add = list ? await git(repo, ['--literal-pathspecs', 'add', '-A', '--', ...list]) : await git(repo, ['add', '-A']);
    if (!add.ok) throw httpError(400, `git add failed: ${explain(add.err)}`);
    const staged = await git(repo, ['--literal-pathspecs', 'diff', '--cached', '--name-only', '--', ...(list || [])]);
    const files = staged.out.split('\n').filter(Boolean);
    if (!files.length) throw httpError(409, 'Nothing to commit: no changes in the selected files');
    const args = ['--literal-pathspecs', 'commit', '--no-edit', '-F', '-', ...(list ? ['--', ...list] : [])];
    const c = await git(repo, args, { timeout: T.commit, input: msg });
    if (!c.ok) throw httpError(c.timedOut ? 504 : 400, `Commit failed: ${explain(c.err || c.out)}`);
    const sha = (await git(repo, ['rev-parse', 'HEAD'])).out.trim();
    const entry = { sha, short: sha.slice(0, 8), branch: st.branch, message: msg.split('\n')[0].slice(0, 120), files: files.length, at: Date.now() };
    run.git = { ...(run.git || {}), branch: run.git?.branch || st.branch, commits: [...(run.git?.commits || []), entry].slice(-50) };
    return { ok: true, ...entry, fileList: files.slice(0, 200) };
  });
}

/** Push the current branch to origin with upstream tracking. Never forces. */
async function push(run, project, { allowBase } = {}) {
  const repo = run.repoPath;
  return withLock(repo, async () => {
    const { cfg, st } = await guard(run, project, { allowBase });
    if (!st.hasHead) throw httpError(409, 'Nothing to push: no commit yet');
    const origin = st.remotes.find((r) => r.name === 'origin');
    if (!origin) throw httpError(400, cfg?.remoteUrl ? `No "origin" remote. Add it: git remote add origin ${cfg.remoteUrl}` : 'No "origin" remote and no remote URL configured for this project');
    if (cfg?.remoteUrl && !st.originMatches) throw httpError(409, `Refusing to push: origin points to ${origin.url}, not the configured ${redactUrl(cfg.remoteUrl)}`);
    const ref = `refs/heads/${st.branch}`;
    const r = await git(repo, ['push', '--porcelain', '--set-upstream', 'origin', `${ref}:${ref}`], { timeout: T.push });
    if (!r.ok) {
      if (r.timedOut) throw httpError(504, `Push did not finish within ${T.push / 1000} s`);
      const all = `${r.err}\n${r.out}`;
      if (/\[rejected\]|non-fast-forward|fetch first/i.test(all)) throw httpError(409, `Push rejected: origin/${st.branch} has commits you do not have. Pull or rebase first (this app never force-pushes).`);
      if (/\[remote rejected\]/i.test(all)) throw httpError(409, `The remote refused the push: ${firstLine((/\[remote rejected\].*$/m.exec(all) || [all])[0])}`);
      throw httpError(502, `Push failed: ${explain(r.err)}`);
    }
    const upToDate = /\[up to date\]/.test(r.out);
    run.git = { ...(run.git || {}), branch: run.git?.branch || st.branch, pushedAt: Date.now(), pushedBranch: st.branch };
    return { ok: true, branch: st.branch, remote: origin.url, upToDate, message: upToDate ? `origin/${st.branch} is already up to date` : `Pushed ${st.branch} to origin` };
  });
}

// ---------- repository setup for a project (existing folder, clone, or new repository) ----------

/**
 * Prepare the project's repository before (or after) the project is saved.
 *   mode 'existing': the folder must exist; reports whether it is a git repo and its origin.
 *   mode 'clone'   : clone remoteUrl into the folder (created when missing; must be empty).
 *   mode 'new'     : git init (branch, default main) in the folder (created when missing); when the folder has files,
 *                    commit them as "Initial commit"; with a remoteUrl, add it as origin and push the branch to it
 *                    (meant for a new, empty remote repository; never force-pushes).
 * → { repoPath, isRepo, branch, remoteUrl, notes[] } plus a suggested git config for the project.
 */
async function setupRepo({ mode, repoPath, remoteUrl, branch } = {}) {
  if (!['existing', 'clone', 'new'].includes(mode)) throw httpError(400, 'Pick how to set up the repository');
  const raw = String(repoPath || '').trim();
  if (!raw || !path.isAbsolute(raw)) throw httpError(400, 'Give the full folder path, e.g. C:\\projects\\my-app');
  const repo = path.resolve(raw);
  const v = validateRemoteUrl(remoteUrl);
  if (!v.ok) throw httpError(400, v.error);
  const br = String(branch || '').trim() || 'main';
  const bv = validateBranchName(br, 'Branch'); if (bv && bv.ok === false) throw httpError(400, bv.error);
  const notes = [];
  const result = async () => {
    const isRepo = (await git(repo, ['rev-parse', '--is-inside-work-tree'])).out.trim() === 'true';
    const origin = isRepo ? (await remotesOf(repo)).find((r) => r.name === 'origin')?.url || '' : '';
    return { repoPath: repo, isRepo, branch: isRepo ? await currentBranch(repo) : '', remoteUrl: origin, notes,
      git: isRepo ? { remoteUrl: origin, baseBranch: (isRepo && await currentBranch(repo)) || br, branchMode: 'none', branchPrefix: 'ai/' } : null };
  };

  if (mode === 'existing') {
    if (!exists(repo)) throw httpError(400, `Folder not found: ${repo}`);
    const r = await result();
    notes.push(r.isRepo ? `Existing git repository on branch ${r.branch || '?'}${r.remoteUrl ? `, origin ${redactUrl(r.remoteUrl)}` : ' (no origin remote)'}.` : 'This folder is not a git repository yet: use "Create a new repository" to initialise it.');
    return r;
  }

  if (mode === 'clone') {
    if (!v.value) throw httpError(400, 'Give the remote repository URL to clone');
    if (exists(repo) && !isEmptyDir(repo)) throw httpError(409, `${repo} is not empty. Clone into a new or empty folder.`);
    fs.mkdirSync(repo, { recursive: true });
    await clone({ repoPath: repo }, { remoteUrl: v.value, baseBranch: branch ? br : '' });
    notes.push(`Cloned ${redactUrl(v.value)} into ${repo}.`);
    return result();
  }

  // mode === 'new'
  fs.mkdirSync(repo, { recursive: true });
  return withLock(repo, async () => {
    if ((await git(repo, ['rev-parse', '--is-inside-work-tree'])).out.trim() === 'true') {
      const top = (await git(repo, ['rev-parse', '--show-toplevel'])).out.trim();
      if (path.resolve(top).toLowerCase() === repo.toLowerCase()) throw httpError(409, `${repo} is already a git repository: use "Existing folder"`);
      throw httpError(409, `${repo} is inside another git repository (${top}). Pick a folder outside it, or use that repository.`);
    }
    let r = await git(repo, ['init', '-b', br]);
    if (!r.ok) r = await git(repo, ['init']); // git older than 2.28: no -b
    if (!r.ok) throw httpError(502, `git init failed: ${explain(r.err)}`);
    await git(repo, ['symbolic-ref', 'HEAD', `refs/heads/${br}`]);
    notes.push(`Initialised a git repository on branch ${br}.`);
    const files = fs.readdirSync(repo).filter((f) => f !== '.git');
    if (files.length) {
      await git(repo, ['add', '-A']);
      const c = await git(repo, ['commit', '-m', 'Initial commit'], { timeout: T.commit });
      if (c.ok) notes.push(`Committed the ${files.length} existing item(s) as "Initial commit".`);
      else notes.push(`Files were not committed: ${explain(c.err)}${/user\.(name|email)|identity/i.test(c.err) ? ' (set git config --global user.name / user.email, then commit)' : ''}`);
    } else notes.push('The folder is empty: nothing to commit yet.');
    if (v.value) {
      const a = await git(repo, ['remote', 'add', 'origin', v.value]);
      if (!a.ok) throw httpError(502, `Could not add the remote: ${explain(a.err)}`);
      notes.push(`Added origin ${redactUrl(v.value)}.`);
      const hasCommit = (await git(repo, ['rev-parse', '--verify', 'HEAD'])).ok;
      if (hasCommit) {
        const p = await git(repo, ['push', '-u', 'origin', br], { timeout: T.push });
        notes.push(p.ok ? `Pushed ${br} to origin (upstream set).` : `Push to origin failed: ${explain(p.err)}. Use an empty remote repository, then push from the chat's Changes tab or with git.`);
      }
    }
    return result();
  });
}

module.exports = {
  setupRepo,
  git, validateRemoteUrl, validateBranchName, validatePrefix, normalizeConfig, validateConfig, publicConfig, redactUrl, checkBranch,
  status, branches, lsRemote, test, clone, prepareRun, runInfo, commit, push, runBranchKey, sameRemote, PROTECTED, BRANCH_MODES, MAX_MESSAGE,
};
