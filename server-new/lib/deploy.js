// Deployment targets: where a chat's result goes live (FTP, SFTP, GitHub Actions, GitLab CI, Azure Pipelines,
// Jenkins, deploy hooks, git push, or any command line such as Vercel / Netlify / Firebase / AWS / Docker / kubectl).
//
// A target = { id, name, type, projectId, config: {non-secret fields}, secrets: {secret fields} }.
// Secrets are encrypted at rest by settings.js (secure-store) and never sent to the browser or written to a chat;
// every log line is masked so a secret that a tool prints is replaced by ••••.
// Deploys run from the chat's folder: from the "Deploy" button of a chat, or as a 🚀 Deploy node of a workflow.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const netx = require('./net');
const ftp = require('./ftp');
const gitops = require('./gitops');
const { safeUrl } = require('./trackers/auth');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const POLL_MS = () => Number(process.env.CC_DEPLOY_POLL_MS) || 8000;
const WAIT_MAX_MS = 90 * 60 * 1000;

// ---------- field kinds shared by the types ----------
const F = {
  buildCommand: { key: 'buildCommand', label: 'Build command (optional)', type: 'text', placeholder: 'npm ci && npm run build', help: 'Runs in the chat folder before the upload. Leave empty to upload as is.' },
  localDir: { key: 'localDir', label: 'Folder to upload', type: 'text', default: 'dist', placeholder: 'dist', help: 'Relative to the chat folder (the repository). "." = the whole folder.' },
  remoteDir: { key: 'remoteDir', label: 'Remote folder', type: 'text', default: '/', placeholder: '/public_html' },
  pushFirst: { key: 'pushFirst', label: 'Push the current branch to origin first', type: 'checkbox', default: true, help: 'The pipeline builds what is on the server, so local commits are pushed before it starts (never force-pushed).' },
  wait: { key: 'wait', label: 'Wait for the result and show the progress', type: 'checkbox', default: true },
  approval: { key: 'approval', label: 'Ask before deploying when a workflow reaches this step', type: 'checkbox', default: true, help: 'Workflows pause with "Continue" before this deploy (recommended for production).' },
  caPem: { key: 'caPem', label: 'Custom CA certificate (optional, PEM)', type: 'textarea', placeholder: '-----BEGIN CERTIFICATE-----', help: 'For servers with a company / self-signed certificate. Certificates are always checked.' },
};

const COMMAND_PRESETS = [
  { id: 'vercel', label: 'Vercel', icon: '▲', command: 'npx --yes vercel deploy --prod --yes', env: 'VERCEL_TOKEN=\nVERCEL_ORG_ID=\nVERCEL_PROJECT_ID=' },
  { id: 'netlify', label: 'Netlify', icon: '🟢', command: 'npx --yes netlify-cli deploy --prod --dir dist', env: 'NETLIFY_AUTH_TOKEN=\nNETLIFY_SITE_ID=' },
  { id: 'firebase', label: 'Firebase Hosting', icon: '🔥', command: 'npx --yes firebase-tools deploy --only hosting --non-interactive', env: 'GOOGLE_APPLICATION_CREDENTIALS=' },
  { id: 'aws-s3', label: 'AWS S3 (static site)', icon: '🪣', command: 'aws s3 sync dist s3://my-bucket --delete', env: 'AWS_ACCESS_KEY_ID=\nAWS_SECRET_ACCESS_KEY=\nAWS_DEFAULT_REGION=' },
  { id: 'azure-swa', label: 'Azure Static Web Apps', icon: '🟦', command: 'npx --yes @azure/static-web-apps-cli deploy ./dist --env production', env: 'SWA_CLI_DEPLOYMENT_TOKEN=' },
  { id: 'azure-webapp', label: 'Azure App Service', icon: '🟦', command: 'az webapp deploy --resource-group my-rg --name my-app --src-path app.zip', env: '' },
  { id: 'cloudflare', label: 'Cloudflare Pages', icon: '🟠', command: 'npx --yes wrangler pages deploy dist --project-name my-site', env: 'CLOUDFLARE_API_TOKEN=\nCLOUDFLARE_ACCOUNT_ID=' },
  { id: 'docker', label: 'Docker image', icon: '🐳', command: 'docker build -t registry.example.com/app:latest .\ndocker push registry.example.com/app:latest', env: '' },
  { id: 'kubectl', label: 'Kubernetes', icon: '☸', command: 'kubectl apply -f k8s/', env: '' },
  { id: 'npm', label: 'npm script', icon: '📦', command: 'npm run deploy', env: '' },
];

const TYPES = {
  ftp: {
    label: 'FTP / FTPS', icon: '📁', group: 'Upload files', help: 'Uploads a folder to a web host over FTPS (or plain FTP).',
    fields: [
      { key: 'host', label: 'Host', type: 'text', required: true, placeholder: 'ftp.example.com' },
      { key: 'security', label: 'Encryption', type: 'select', default: 'explicit', choices: [
        { value: 'explicit', label: 'FTPS: explicit TLS (port 21, recommended)' }, { value: 'implicit', label: 'FTPS: implicit TLS (port 990)' },
        { value: 'none', label: 'None: plain FTP (password and files are NOT encrypted)' }] },
      { key: 'port', label: 'Port', type: 'number', placeholder: '21' },
      { key: 'user', label: 'User', type: 'text', required: true },
      { key: 'password', label: 'Password', type: 'secret', required: true },
      F.localDir, F.remoteDir, F.buildCommand, F.caPem, F.approval,
    ],
  },
  sftp: {
    label: 'SFTP (SSH)', icon: '🔐', group: 'Upload files', help: 'Uploads a folder with OpenSSH sftp (key-based login; the host must already be in known_hosts).',
    fields: [
      { key: 'host', label: 'Host', type: 'text', required: true, placeholder: 'server.example.com' },
      { key: 'port', label: 'Port', type: 'number', placeholder: '22' },
      { key: 'user', label: 'User', type: 'text', required: true },
      { key: 'keyFile', label: 'Private key file (optional)', type: 'text', placeholder: 'C:\\Users\\me\\.ssh\\id_ed25519', help: 'Empty = your default SSH keys / ssh-agent. Password logins are not supported (no prompts in the background).' },
      F.localDir, { ...F.remoteDir, default: '/var/www/html', placeholder: '/var/www/html' }, F.buildCommand, F.approval,
    ],
  },
  github_actions: {
    label: 'GitHub Actions', icon: '🐙', group: 'CI/CD pipeline', help: 'Starts a workflow_dispatch workflow and follows its jobs.',
    fields: [
      { key: 'repo', label: 'Repository (owner/name)', type: 'text', required: true, placeholder: 'acme/web-app' },
      { key: 'workflow', label: 'Workflow file', type: 'text', required: true, placeholder: 'deploy.yml', help: 'Must have "on: workflow_dispatch".' },
      { key: 'ref', label: 'Branch', type: 'text', placeholder: 'empty = the chat\'s current branch' },
      { key: 'inputs', label: 'Inputs (optional, one KEY=value per line)', type: 'textarea', placeholder: 'environment=production' },
      { key: 'token', label: 'Token (fine-grained: Actions read & write)', type: 'secret', required: true },
      { key: 'apiUrl', label: 'API URL', type: 'text', default: 'https://api.github.com', help: 'GitHub Enterprise: https://github.example.com/api/v3' },
      F.pushFirst, F.wait, F.approval,
    ],
  },
  gitlab_ci: {
    label: 'GitLab CI/CD', icon: '🦊', group: 'CI/CD pipeline', help: 'Creates a pipeline for a branch and follows its jobs.',
    fields: [
      { key: 'baseUrl', label: 'GitLab URL', type: 'text', default: 'https://gitlab.com' },
      { key: 'project', label: 'Project (id or group/name)', type: 'text', required: true, placeholder: 'acme/web-app' },
      { key: 'ref', label: 'Branch', type: 'text', placeholder: 'empty = the chat\'s current branch' },
      { key: 'variables', label: 'Variables (optional, KEY=value per line)', type: 'textarea', placeholder: 'DEPLOY_ENV=production' },
      { key: 'token', label: 'Access token (api scope)', type: 'secret', required: true },
      F.pushFirst, F.wait, F.approval,
    ],
  },
  azure_pipelines: {
    label: 'Azure Pipelines', icon: '🔷', group: 'CI/CD pipeline', help: 'Runs an Azure DevOps pipeline and follows it.',
    fields: [
      { key: 'orgUrl', label: 'Organization URL', type: 'text', required: true, placeholder: 'https://dev.azure.com/acme' },
      { key: 'project', label: 'Project', type: 'text', required: true },
      { key: 'pipelineId', label: 'Pipeline id', type: 'number', required: true, help: 'The number in the pipeline URL (?definitionId=12).' },
      { key: 'ref', label: 'Branch', type: 'text', placeholder: 'empty = the chat\'s current branch' },
      { key: 'parameters', label: 'Parameters (optional, KEY=value per line)', type: 'textarea' },
      { key: 'token', label: 'Personal access token (Build: read & execute)', type: 'secret', required: true },
      F.pushFirst, F.wait, F.approval,
    ],
  },
  jenkins: {
    label: 'Jenkins', icon: '🤵', group: 'CI/CD pipeline', help: 'Builds a Jenkins job (with parameters) and follows it.',
    fields: [
      { key: 'url', label: 'Jenkins URL', type: 'text', required: true, placeholder: 'https://jenkins.example.com' },
      { key: 'job', label: 'Job (folder/name)', type: 'text', required: true, placeholder: 'web/deploy-prod' },
      { key: 'parameters', label: 'Parameters (optional, KEY=value per line)', type: 'textarea', placeholder: 'BRANCH=main' },
      { key: 'user', label: 'User', type: 'text', required: true },
      { key: 'token', label: 'API token', type: 'secret', required: true },
      F.pushFirst, F.wait, F.caPem, F.approval,
    ],
  },
  hook: {
    label: 'Deploy hook (Vercel, Netlify, Render, Cloudflare…)', icon: '🪝', group: 'Hosting', help: 'Calls a deploy hook URL. The host then builds from your repository, so push first.',
    fields: [
      { key: 'url', label: 'Deploy hook URL', type: 'secret', required: true, help: 'Kept secret: the URL itself is the password.' },
      { key: 'method', label: 'Method', type: 'select', default: 'POST', choices: [{ value: 'POST', label: 'POST' }, { value: 'GET', label: 'GET' }] },
      { key: 'pushFirst', label: 'Push the current branch to origin first', type: 'checkbox', default: true },
      F.approval,
    ],
  },
  git_push: {
    label: 'Git push (Heroku, Dokku, Azure local git, Pages…)', icon: '⬆', group: 'Hosting', help: 'Pushes the chat\'s commits to a remote branch that deploys on push. Never force-pushes.',
    fields: [
      { key: 'remote', label: 'Remote name', type: 'text', default: 'origin', help: 'Must already exist in the repository (git remote add heroku …).' },
      { key: 'branch', label: 'Remote branch', type: 'text', required: true, default: 'main' },
      F.approval,
    ],
  },
  command: {
    label: 'Command line (Vercel, Netlify, Firebase, AWS, Azure, Docker, kubectl…)', icon: '⌨', group: 'Custom', help: 'Runs your deploy commands in the chat folder, one line at a time; stops at the first failure.',
    fields: [
      { key: 'command', label: 'Commands (one per line)', type: 'textarea', required: true, placeholder: 'npm run build\nnpx vercel deploy --prod --yes' },
      { key: 'env', label: 'Secret environment variables (KEY=value per line)', type: 'secret', multiline: true, help: 'Passed to the commands, masked in the log.' },
      { key: 'timeoutMin', label: 'Time limit (minutes)', type: 'number', default: 30 },
      F.approval,
    ],
    presets: COMMAND_PRESETS,
  },
};

const LIMITS = { name: 60, text: 300, textarea: 4000, targets: 50 };
const ID_RE = /^dt_[a-f0-9]{6,16}$/;
const HOST_RE = /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$|^\[?[0-9a-fA-F:.]+\]?$/;

function describe() {
  return Object.entries(TYPES).map(([id, t]) => ({
    id, label: t.label, icon: t.icon, group: t.group, help: t.help, presets: t.presets || null,
    fields: t.fields.map((f) => ({ ...f, secret: f.type === 'secret' })),
  }));
}

/** KEY=value lines → object (blank lines and # comments skipped). */
function kv(text) {
  const out = {};
  for (const raw of String(text || '').split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || l.startsWith('#')) continue;
    const i = l.indexOf('=');
    if (i <= 0) throw httpError(400, `"${l.slice(0, 40)}" is not KEY=value`);
    const k = l.slice(0, i).trim();
    if (!/^[A-Za-z_][\w.-]{0,79}$/.test(k)) throw httpError(400, `"${k.slice(0, 40)}" is not a valid name`);
    out[k] = l.slice(i + 1).trim();
  }
  return out;
}

// ---------- validation ----------
function checkField(t, f, v) {
  if (f.type === 'checkbox') return v === undefined || v === null ? Boolean(f.default) : v === true || v === 'true' || v === 'on';
  if (f.type === 'number') {
    if (v === '' || v === undefined || v === null) return f.default ?? null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 65535) throw httpError(400, `${f.label} must be a whole number`);
    return n;
  }
  let s = typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim() : v === undefined || v === null ? '' : String(v);
  if (!s && f.default !== undefined) s = String(f.default);
  const max = f.type === 'textarea' ? LIMITS.textarea : LIMITS.text;
  if (s.length > max) throw httpError(400, `${f.label} is too long`);
  if (f.type !== 'textarea' && /[\r\n]/.test(s)) throw httpError(400, `${f.label} must be one line`);
  if (f.type === 'select' && !f.choices.some((c) => c.value === s)) s = f.default;
  if (!s) return '';
  const k = f.key;
  if (k === 'host' && !HOST_RE.test(s)) throw httpError(400, 'Host must be a host name or IP address (no ftp:// and no path)');
  if (['apiUrl', 'baseUrl', 'orgUrl', 'url'].includes(k)) {
    const u = safeUrl(s);
    if (!u || u.search || u.hash) throw httpError(400, `${f.label} must be an https URL without ?query (http only for localhost)`);
    s = u.href.replace(/\/+$/, '');
  }
  if (k === 'repo' && !/^[\w.-]+\/[\w.-]+$/.test(s)) throw httpError(400, 'Repository must look like owner/name');
  if (k === 'workflow' && !/^([\w.-]+\.ya?ml|\d+)$/.test(s)) throw httpError(400, 'Workflow must be a file name like deploy.yml (or its numeric id)');
  if (k === 'job' && !/^[\w .()-]+(\/[\w .()-]+)*$/.test(s)) throw httpError(400, 'Job must look like folder/name');
  if (k === 'project' && t === 'gitlab_ci' && !/^(\d+|[\w.-]+(\/[\w.-]+)+)$/.test(s)) throw httpError(400, 'Project must be a number or group/name');
  if ((k === 'ref' || k === 'branch') && s) { const r = gitops.validateBranchName(s, f.label); if (!r.ok) throw httpError(400, r.error); }
  if (k === 'remote' && !/^[\w.-]{1,60}$/.test(s)) throw httpError(400, 'Remote must be a remote name such as origin or heroku');
  if (['inputs', 'variables', 'parameters'].includes(k)) kv(s);
  if (k === 'localDir' || k === 'remoteDir') {
    if (s.includes('\0')) throw httpError(400, `${f.label} is invalid`);
    if (k === 'localDir' && (path.isAbsolute(s) || s.split(/[\\/]/).includes('..'))) throw httpError(400, 'Folder to upload must be inside the repository (a relative path without "..")');
  }
  if (k === 'caPem' && s) { try { if (!netx.parseCaPem(s).pem) throw new Error('no certificate found'); } catch (e) { throw httpError(400, `Custom CA: ${e.message}`); } }
  return s;
}

/** Validate a target from the browser. Secrets: a new value replaces, empty keeps the stored one, clearSecrets removes. */
function normalizeTarget(body, existing, others = []) {
  const b = body && typeof body === 'object' ? body : {};
  const type = existing?.type || b.type;
  const t = TYPES[type];
  if (!t) throw httpError(400, 'Pick a deployment type');
  const name = String(b.name ?? existing?.name ?? '').trim().slice(0, LIMITS.name);
  if (!name) throw httpError(400, 'The deployment needs a name');
  if (others.some((o) => o.id !== existing?.id && o.name.toLowerCase() === name.toLowerCase())) throw httpError(400, `A deployment named "${name}" already exists`);
  const config = {}, secrets = { ...(existing?.secrets || {}) };
  const clear = Array.isArray(b.clearSecrets) ? b.clearSecrets : [];
  for (const f of t.fields) {
    if (f.type === 'secret') {
      const v = b.secrets?.[f.key];
      if (clear.includes(f.key)) delete secrets[f.key];
      if (typeof v === 'string' && v.trim()) {
        const val = f.multiline ? v.replace(/\r\n/g, '\n').trim() : v.trim();
        if (val.length > LIMITS.textarea) throw httpError(400, `${f.label} is too long`);
        if (!f.multiline && /[\r\n]/.test(val)) throw httpError(400, `${f.label} must be one line`);
        if (f.key === 'env') kv(val);
        if (f.key === 'url' && type === 'hook') { const u = safeUrl(val); if (!u) throw httpError(400, 'Deploy hook URL must be an https URL'); }
        secrets[f.key] = val;
      }
      continue;
    }
    const given = b.config && Object.prototype.hasOwnProperty.call(b.config, f.key) ? b.config[f.key] : existing?.config?.[f.key];
    config[f.key] = checkField(type, f, given);
    if (f.required && (config[f.key] === '' || config[f.key] === null)) throw httpError(400, `${f.label} is required`);
  }
  const projectId = typeof b.projectId === 'string' ? b.projectId.slice(0, 40) : existing?.projectId || '';
  return { id: existing?.id || `dt_${crypto.randomBytes(4).toString('hex')}`, name, type, projectId, config, secrets, updatedAt: Date.now(), last: existing?.last || null };
}

const missingSecrets = (t) => (TYPES[t.type]?.fields || []).filter((f) => f.type === 'secret' && f.required && !t.secrets?.[f.key]).map((f) => f.label);

/** What the browser may see: no secret values, only whether each one is set. */
function publicTarget(t) {
  return {
    id: t.id, name: t.name, type: t.type, projectId: t.projectId || '', config: t.config, updatedAt: t.updatedAt, last: t.last || null,
    secrets: Object.fromEntries((TYPES[t.type]?.fields || []).filter((f) => f.type === 'secret').map((f) => [f.key, Boolean(t.secrets?.[f.key])])),
    ready: missingSecrets(t).length === 0, icon: TYPES[t.type]?.icon || '🚀', typeLabel: TYPES[t.type]?.label || t.type,
  };
}

// ---------- running ----------
/** Replaces every secret value (and URL credentials) in text with ••••. */
function masker(target) {
  const vals = [];
  for (const [k, v] of Object.entries(target.secrets || {})) {
    if (!v) continue;
    if (k === 'env') { try { for (const x of Object.values(kv(v))) if (x.length >= 4) vals.push(x); } catch { /* ignore */ } } else vals.push(v);
    if (k === 'token' && v.length >= 4) vals.push(Buffer.from(`:${v}`).toString('base64'), Buffer.from(`${target.config?.user || ''}:${v}`).toString('base64'));
  }
  vals.sort((a, b) => b.length - a.length);
  return (text) => {
    let s = String(text ?? '');
    for (const v of vals) if (v.length >= 4) s = s.split(v).join('••••');
    return s.replace(/(\w+:\/\/)[^\s/@:]+:[^\s/@]+@/g, '$1••••@');
  };
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new Error('Deployment stopped'));
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('Deployment stopped')); }, { once: true });
});

function killTree(p) {
  if (!p?.pid || p.exitCode !== null) return;
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true });
  else p.kill('SIGTERM');
}

/** Run one shell command line in cwd, streaming its output to log. Resolves with the exit code. */
function shell(line, { cwd, env, log, signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Deployment stopped'));
    const p = spawn(line, { cwd, env: { ...process.env, ...env }, shell: true, windowsHide: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(p); }, timeoutMs);
    const onAbort = () => killTree(p);
    signal?.addEventListener('abort', onAbort, { once: true });
    for (const [stream, level] of [[p.stdout, 'info'], [p.stderr, 'info']]) {
      let buf = '';
      stream.setEncoding('utf8');
      stream.on('data', (d) => {
        buf += d;
        const parts = buf.split(/\r?\n/);
        buf = parts.pop();
        for (const l of parts) if (l.trim()) log(l, level);
      });
      stream.on('end', () => { if (buf.trim()) log(buf, level); });
    }
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) return reject(new Error('Deployment stopped'));
      if (timedOut) return reject(new Error(`"${line.slice(0, 60)}" did not finish within ${Math.round(timeoutMs / 60000)} min`));
      resolve(code);
    });
  });
}

async function runLines(text, ctx, what = 'Command') {
  for (const line of String(text || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))) {
    ctx.log(`$ ${line}`, 'cmd');
    const code = await shell(line, ctx);
    if (code !== 0) throw new Error(`${what} failed (exit code ${code}): ${line.slice(0, 80)}`);
  }
}

async function currentBranch(cwd) {
  const r = await gitops.git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const b = r.ok ? r.out.trim() : '';
  if (!b || b === 'HEAD') throw new Error('Cannot tell the current branch (not a git repository, or a detached HEAD): set the branch on the deployment');
  return b;
}

async function pushBranch(cwd, log, remote = 'origin', target = null) {
  const branch = await currentBranch(cwd);
  const dest = target || branch;
  log(`$ git push ${remote} ${branch}${dest !== branch ? `:${dest}` : ''}`, 'cmd');
  const r = await gitops.git(cwd, ['push', '--porcelain', remote, `refs/heads/${branch}:refs/heads/${dest}`], { timeout: 5 * 60 * 1000 });
  if (!r.ok) {
    const all = `${r.err}\n${r.out}`;
    if (/\[rejected\]|non-fast-forward|fetch first/i.test(all)) throw new Error(`Push rejected: ${remote}/${dest} has commits you do not have. Pull or rebase first (never force-pushed).`);
    throw new Error(`git push failed: ${(r.err || r.out).split('\n').filter(Boolean).slice(-2).join(' ')}`);
  }
  log(/\[up to date\]/.test(r.out) ? `${remote}/${dest} is already up to date` : `Pushed ${branch} → ${remote}/${dest}`, 'ok');
  return branch;
}

/** HTTP JSON helper: throws a short, masked error for non-2xx. */
async function api(ctx, url, { method = 'GET', headers = {}, body, okStatus } = {}) {
  let res;
  try {
    res = await netx.request(url, { method, headers: { Accept: 'application/json', 'User-Agent': 'flowvane-ai-deploy', ...headers, ...(body !== undefined && !(body instanceof URLSearchParams) ? { 'Content-Type': 'application/json' } : {}) },
      body: body === undefined ? undefined : body instanceof URLSearchParams ? body : JSON.stringify(body), ca: ctx.target.config.caPem || undefined, timeoutMs: 30000 });
  } catch (e) { throw new Error(ctx.mask(netx.explain(e, new URL(url).host))); }
  const text = await res.text();
  if (!(okStatus ? okStatus.includes(res.status) : res.ok)) {
    let msg = text;
    try { const j = JSON.parse(text); msg = j.message || j.error || j.errorMessage || (Array.isArray(j.errors) ? j.errors.map((x) => x.message || x).join('; ') : '') || text; } catch { /* not JSON */ }
    const hint = res.status === 401 ? ' (check the token)' : res.status === 403 ? ' (the token lacks permission)' : res.status === 404 ? ' (check the names / ids, and that the token can see them)' : '';
    throw new Error(ctx.mask(`${method} ${new URL(url).pathname} → HTTP ${res.status}${hint}: ${String(msg).replace(/\s+/g, ' ').slice(0, 300)}`));
  }
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: res.status, json, headers: res.headers };
}

/** Poll until done() returns a result; logs job/step changes reported by progress(). */
async function follow(ctx, { fetch, done, progress }) {
  const until = Date.now() + WAIT_MAX_MS;
  const seen = new Map();
  for (;;) {
    const cur = await fetch();
    for (const [k, line] of progress ? progress(cur) : []) if (seen.get(k) !== line) { seen.set(k, line); ctx.log(line, 'step'); }
    const r = done(cur);
    if (r) return r;
    if (Date.now() > until) throw new Error('Still running after 90 minutes: stopped waiting (the pipeline keeps running)');
    await sleep(POLL_MS(), ctx.signal);
  }
}

const RUNNERS = {
  async ftp(ctx) {
    const c = ctx.target.config, s = ctx.target.secrets;
    if (c.buildCommand) await runLines(c.buildCommand, ctx, 'Build');
    const local = localDirOf(ctx);
    if (c.security === 'none') ctx.log('⚠ Plain FTP: the password and files travel unencrypted.', 'warn');
    await netx.ensureSystemCas();
    const r = await ftp.uploadDir({ host: c.host, port: c.port, security: c.security, user: c.user, password: s.password, ca: netx.caBundle(c.caPem),
      localDir: local, remoteDir: c.remoteDir || '/', log: (t) => ctx.log(t), signal: ctx.signal });
    return { summary: `Uploaded ${r.files} file(s) to ${c.host}${r.remoteDir}` };
  },

  async sftp(ctx) {
    const c = ctx.target.config;
    if (c.buildCommand) await runLines(c.buildCommand, ctx, 'Build');
    const local = localDirOf(ctx);
    const remote = (c.remoteDir || '.').replace(/"/g, '');
    const batch = path.join(require('node:os').tmpdir(), `cc-sftp-${crypto.randomBytes(4).toString('hex')}.txt`);
    // "-" prefix: mkdir errors (folder exists) do not stop the batch
    const dirs = [...new Set(ftp.walk(local).map((f) => path.posix.dirname(f)).filter((d) => d !== '.'))].sort();
    const lines = [`-mkdir "${remote}"`, ...dirs.map((d) => `-mkdir "${remote}/${d}"`), `lcd "${local}"`, `cd "${remote}"`, 'put -r .', 'bye'];
    fs.writeFileSync(batch, lines.join('\n'));
    const args = ['-b', batch, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-P', String(c.port || 22), ...(c.keyFile ? ['-i', c.keyFile] : []), `${c.user}@${c.host}`];
    ctx.log(`$ sftp -P ${c.port || 22} ${c.user}@${c.host} (upload ${path.basename(local)} → ${remote})`, 'cmd');
    try {
      const code = await new Promise((resolve, reject) => {
        const p = spawn('sftp', args, { cwd: ctx.cwd, windowsHide: true });
        const onAbort = () => killTree(p);
        ctx.signal?.addEventListener('abort', onAbort, { once: true });
        for (const st of [p.stdout, p.stderr]) { st.setEncoding('utf8'); st.on('data', (d) => { for (const l of d.split(/\r?\n/)) if (l.trim()) ctx.log(l); }); }
        p.on('error', (e) => reject(e.code === 'ENOENT' ? new Error('sftp was not found: install the OpenSSH client (Windows: Settings → Optional features → OpenSSH Client)') : e));
        p.on('close', (code2) => (ctx.signal?.aborted ? reject(new Error('Deployment stopped')) : resolve(code2)));
      });
      if (code !== 0) throw new Error(`sftp failed (exit code ${code}). Is the host in known_hosts and the key accepted? Try "ssh ${c.user}@${c.host}" once in a terminal.`);
    } finally { fs.rmSync(batch, { force: true }); }
    return { summary: `Uploaded ${path.basename(local)} to ${c.host}:${remote}` };
  },

  async github_actions(ctx) {
    const c = ctx.target.config, token = ctx.target.secrets.token;
    const ref = c.pushFirst ? (c.ref ? (await pushBranch(ctx.cwd, ctx.log), c.ref) : await pushBranch(ctx.cwd, ctx.log)) : c.ref || await currentBranch(ctx.cwd);
    const base = `${c.apiUrl || 'https://api.github.com'}/repos/${c.repo}/actions`;
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    const started = Date.now();
    ctx.log(`Starting GitHub Actions workflow ${c.workflow} on ${c.repo}@${ref}…`);
    await api(ctx, `${base}/workflows/${encodeURIComponent(c.workflow)}/dispatches`, { method: 'POST', headers, body: { ref, inputs: kv(c.inputs) }, okStatus: [204, 200] });
    ctx.log('Workflow dispatched. Waiting for the run to appear…');
    let run = null;
    for (let i = 0; i < 30 && !run; i++) {
      await sleep(Math.min(POLL_MS(), 4000), ctx.signal);
      const { json } = await api(ctx, `${base}/workflows/${encodeURIComponent(c.workflow)}/runs?event=workflow_dispatch&branch=${encodeURIComponent(ref)}&per_page=10`, { headers });
      run = (json?.workflow_runs || []).filter((r) => Date.parse(r.created_at) >= started - 60000).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0] || null;
    }
    if (!run) throw new Error('The workflow was dispatched but no run appeared within 2 minutes. Check the Actions tab on GitHub.');
    ctx.log(`Run #${run.run_number}: ${run.html_url}`, 'link');
    ctx.url(run.html_url);
    if (!c.wait) return { url: run.html_url, summary: `GitHub Actions run #${run.run_number} started` };
    const fin = await follow(ctx, {
      fetch: async () => {
        const r = (await api(ctx, `${base}/runs/${run.id}`, { headers })).json;
        const jobs = (await api(ctx, `${base}/runs/${run.id}/jobs?per_page=50`, { headers }).catch(() => ({ json: null }))).json?.jobs || [];
        return { r, jobs };
      },
      progress: ({ jobs }) => jobs.flatMap((j) => [[`j${j.id}`, `${mark(j.status, j.conclusion)} ${j.name}: ${j.conclusion || j.status}`],
        ...(j.steps || []).filter((st) => st.status !== 'queued').map((st) => [`j${j.id}s${st.number}`, `   ${mark(st.status, st.conclusion)} ${st.name}${st.conclusion ? ` (${st.conclusion})` : ''}`])]),
      done: ({ r }) => (r.status === 'completed' ? r : null),
    });
    if (fin.conclusion !== 'success') throw new Error(`GitHub Actions run #${run.run_number} finished: ${fin.conclusion}. ${run.html_url}`);
    return { url: run.html_url, summary: `GitHub Actions run #${run.run_number} succeeded` };
  },

  async gitlab_ci(ctx) {
    const c = ctx.target.config;
    const ref = c.pushFirst ? (c.ref ? (await pushBranch(ctx.cwd, ctx.log), c.ref) : await pushBranch(ctx.cwd, ctx.log)) : c.ref || await currentBranch(ctx.cwd);
    const base = `${c.baseUrl || 'https://gitlab.com'}/api/v4/projects/${encodeURIComponent(c.project)}`;
    const headers = { 'PRIVATE-TOKEN': ctx.target.secrets.token };
    ctx.log(`Creating a GitLab pipeline for ${c.project}@${ref}…`);
    const vars = Object.entries(kv(c.variables)).map(([key, value]) => ({ key, value }));
    const p = (await api(ctx, `${base}/pipeline`, { method: 'POST', headers, body: { ref, variables: vars } })).json;
    ctx.log(`Pipeline #${p.id}: ${p.web_url}`, 'link');
    ctx.url(p.web_url);
    if (!c.wait) return { url: p.web_url, summary: `GitLab pipeline #${p.id} started` };
    const fin = await follow(ctx, {
      fetch: async () => ({ p: (await api(ctx, `${base}/pipelines/${p.id}`, { headers })).json, jobs: (await api(ctx, `${base}/pipelines/${p.id}/jobs?per_page=100`, { headers }).catch(() => ({ json: [] }))).json || [] }),
      progress: ({ jobs }) => jobs.map((j) => [`j${j.id}`, `${mark(['success', 'failed', 'canceled', 'skipped'].includes(j.status) ? 'completed' : j.status, j.status)} ${j.stage} › ${j.name}: ${j.status}`]),
      done: ({ p: x }) => (['success', 'failed', 'canceled', 'skipped'].includes(x.status) ? x : null),
    });
    if (fin.status !== 'success') throw new Error(`GitLab pipeline #${p.id} finished: ${fin.status}. ${p.web_url}`);
    return { url: p.web_url, summary: `GitLab pipeline #${p.id} succeeded` };
  },

  async azure_pipelines(ctx) {
    const c = ctx.target.config;
    const ref = c.pushFirst ? (c.ref ? (await pushBranch(ctx.cwd, ctx.log), c.ref) : await pushBranch(ctx.cwd, ctx.log)) : c.ref || await currentBranch(ctx.cwd);
    const base = `${c.orgUrl}/${encodeURIComponent(c.project)}/_apis/pipelines/${c.pipelineId}/runs`;
    const headers = { Authorization: `Basic ${Buffer.from(`:${ctx.target.secrets.token}`).toString('base64')}` };
    ctx.log(`Running Azure pipeline ${c.pipelineId} in ${c.project} on ${ref}…`);
    const r = (await api(ctx, `${base}?api-version=7.1`, { method: 'POST', headers, body: { resources: { repositories: { self: { refName: `refs/heads/${ref}` } } }, templateParameters: kv(c.parameters) } })).json;
    const web = r?._links?.web?.href || '';
    ctx.log(`Run ${r.name || r.id}${web ? `: ${web}` : ''}`, 'link');
    if (web) ctx.url(web);
    if (!c.wait) return { url: web, summary: `Azure pipeline run ${r.name || r.id} started` };
    const fin = await follow(ctx, {
      fetch: async () => (await api(ctx, `${base}/${r.id}?api-version=7.1`, { headers })).json,
      progress: (x) => [['state', `${mark(x.state === 'completed' ? 'completed' : 'in_progress', x.result)} ${x.name || 'run'}: ${x.result || x.state}`]],
      done: (x) => (x.state === 'completed' ? x : null),
    });
    if (fin.result !== 'succeeded') throw new Error(`Azure pipeline run ${fin.name || r.id} finished: ${fin.result}. ${web}`);
    return { url: web, summary: `Azure pipeline run ${fin.name || r.id} succeeded` };
  },

  async jenkins(ctx) {
    const c = ctx.target.config;
    if (c.pushFirst) await pushBranch(ctx.cwd, ctx.log);
    const jobPath = c.job.split('/').map((p) => `job/${encodeURIComponent(p)}`).join('/');
    const headers = { Authorization: `Basic ${Buffer.from(`${c.user}:${ctx.target.secrets.token}`).toString('base64')}` };
    const params = kv(c.parameters);
    const has = Object.keys(params).length > 0;
    ctx.log(`Building Jenkins job ${c.job}…`);
    const r = await api(ctx, `${c.url}/${jobPath}/${has ? 'buildWithParameters' : 'build'}`, { method: 'POST', headers, body: has ? new URLSearchParams(params) : new URLSearchParams(), okStatus: [200, 201] });
    const queue = r.headers.get('location');
    if (!queue) return { summary: `Jenkins job ${c.job} queued` };
    const qUrl = new URL(queue, c.url);
    if (qUrl.origin !== new URL(c.url).origin) throw new Error('Jenkins returned a queue URL on another host: refusing to send the token there');
    if (!c.wait) return { summary: `Jenkins job ${c.job} queued` };
    const build = await follow(ctx, {
      fetch: async () => (await api(ctx, `${qUrl.href.replace(/\/?$/, '/')}api/json`, { headers })).json,
      progress: (q) => [['q', q.executable ? `Build #${q.executable.number} started` : `⏳ queued${q.why ? `: ${q.why}` : ''}`]],
      done: (q) => { if (q.cancelled) throw new Error('The Jenkins build was cancelled in the queue'); return q.executable || null; },
    });
    const bUrl = new URL(build.url, c.url);
    if (bUrl.origin !== new URL(c.url).origin) throw new Error('Jenkins returned a build URL on another host');
    ctx.log(`Build #${build.number}: ${bUrl.href}`, 'link');
    ctx.url(bUrl.href);
    const fin = await follow(ctx, {
      fetch: async () => (await api(ctx, `${bUrl.href.replace(/\/?$/, '/')}api/json`, { headers })).json,
      progress: (b) => [['b', `${b.building ? '⏳' : b.result === 'SUCCESS' ? '✔' : '✗'} #${b.number}: ${b.building ? 'building' : b.result}`]],
      done: (b) => (!b.building && b.result ? b : null),
    });
    if (fin.result !== 'SUCCESS') throw new Error(`Jenkins build #${fin.number} finished: ${fin.result}. ${bUrl.href}`);
    return { url: bUrl.href, summary: `Jenkins build #${fin.number} succeeded` };
  },

  async hook(ctx) {
    const c = ctx.target.config;
    if (c.pushFirst) await pushBranch(ctx.cwd, ctx.log);
    const url = ctx.target.secrets.url;
    ctx.log(`Calling the deploy hook (${new URL(url).host})…`);
    const r = await api(ctx, url, { method: c.method || 'POST', okStatus: [200, 201, 202, 204] });
    const id = r.json?.job?.id || r.json?.id || r.json?.deploy?.id || '';
    return { summary: `Deploy hook accepted (HTTP ${r.status})${id ? `, job ${String(id).slice(0, 40)}` : ''}. The host builds and publishes now.` };
  },

  async git_push(ctx) {
    const c = ctx.target.config;
    const remotes = await gitops.git(ctx.cwd, ['remote']);
    if (!remotes.ok || !remotes.out.split(/\r?\n/).includes(c.remote || 'origin')) throw new Error(`The repository has no remote "${c.remote || 'origin'}". Add it first: git remote add ${c.remote || 'origin'} <url>`);
    await pushBranch(ctx.cwd, ctx.log, c.remote || 'origin', c.branch);
    return { summary: `Pushed to ${c.remote || 'origin'}/${c.branch}` };
  },

  async command(ctx) {
    const c = ctx.target.config;
    const env = kv(ctx.target.secrets.env || '');
    await runLines(c.command, { ...ctx, env, timeoutMs: Math.max(1, Math.min(240, Number(c.timeoutMin) || 30)) * 60000 });
    return { summary: 'Deploy commands finished' };
  },
};

function mark(status, conclusion) {
  if (status !== 'completed') return status === 'queued' || status === 'waiting' || status === 'pending' || status === 'created' ? '⏳' : '▶';
  return ['success', 'succeeded', 'skipped'].includes(conclusion) ? '✔' : '✗';
}

function localDirOf(ctx) {
  const rel = ctx.target.config.localDir || '.';
  const abs = path.resolve(ctx.cwd, rel);
  const root = path.resolve(ctx.cwd);
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error('The folder to upload must be inside the repository');
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`Folder "${rel}" does not exist in ${ctx.cwd}${ctx.target.config.buildCommand ? '' : ' (add a build command, or check the folder name)'}`);
  return abs;
}

/**
 * Deploy target into cwd. log(text, level) receives masked lines. Resolves { ok, url, summary, error }.
 * Never throws: failures come back as { ok:false, error }.
 */
async function run(target, { cwd, log, signal, onUrl }) {
  const mask = masker(target);
  let url = '';
  const ctx = { target, cwd, signal, mask, log: (t, level = 'info') => log(mask(t), level), url: (u) => { url = u; onUrl?.(u); }, env: {}, timeoutMs: 30 * 60000 };
  const missing = missingSecrets(target);
  if (missing.length) return { ok: false, error: `Missing: ${missing.join(', ')} (Deployments → ${target.name})` };
  if (!RUNNERS[target.type]) return { ok: false, error: `Unknown deployment type ${target.type}` };
  try {
    if (!fs.existsSync(cwd)) throw new Error(`The folder ${cwd} does not exist`);
    const r = await RUNNERS[target.type](ctx);
    return { ok: true, url: r.url || url, summary: mask(r.summary || 'Deployed') };
  } catch (e) {
    return { ok: false, url, error: mask(signal?.aborted ? 'Deployment stopped' : e.message) };
  }
}

/** "Test connection" without deploying anything. */
async function test(target) {
  const mask = masker(target);
  const ctx = { target, mask, log: () => {} };
  const c = target.config, s = target.secrets;
  const missing = missingSecrets(target);
  if (missing.length) return { ok: false, message: `Missing: ${missing.join(', ')}` };
  try {
    switch (target.type) {
      case 'ftp': await netx.ensureSystemCas(); return { ok: true, message: mask(await ftp.test({ host: c.host, port: c.port, security: c.security, user: c.user, password: s.password, ca: netx.caBundle(c.caPem) })) };
      case 'github_actions': {
        const { json } = await api(ctx, `${c.apiUrl || 'https://api.github.com'}/repos/${c.repo}/actions/workflows/${encodeURIComponent(c.workflow)}`, { headers: { Authorization: `Bearer ${s.token}`, Accept: 'application/vnd.github+json' } });
        return { ok: true, message: `Found workflow "${json?.name || c.workflow}" (${json?.state || 'active'})` };
      }
      case 'gitlab_ci': {
        const { json } = await api(ctx, `${c.baseUrl || 'https://gitlab.com'}/api/v4/projects/${encodeURIComponent(c.project)}`, { headers: { 'PRIVATE-TOKEN': s.token } });
        return { ok: true, message: `Found project ${json?.path_with_namespace || c.project}` };
      }
      case 'azure_pipelines': {
        const { json } = await api(ctx, `${c.orgUrl}/${encodeURIComponent(c.project)}/_apis/pipelines/${c.pipelineId}?api-version=7.1`, { headers: { Authorization: `Basic ${Buffer.from(`:${s.token}`).toString('base64')}` } });
        return { ok: true, message: `Found pipeline "${json?.name || c.pipelineId}"` };
      }
      case 'jenkins': {
        const jobPath = c.job.split('/').map((p) => `job/${encodeURIComponent(p)}`).join('/');
        const { json } = await api(ctx, `${c.url}/${jobPath}/api/json`, { headers: { Authorization: `Basic ${Buffer.from(`${c.user}:${s.token}`).toString('base64')}` } });
        return { ok: true, message: `Found job "${json?.fullName || c.job}"${json?.buildable === false ? ' (disabled!)' : ''}` };
      }
      case 'hook': return { ok: true, message: 'A deploy hook cannot be tested without deploying: it is saved and ready.' };
      case 'git_push': return { ok: true, message: `Pushes to ${c.remote || 'origin'}/${c.branch} of the chat's repository.` };
      case 'sftp': return { ok: true, message: `Uses OpenSSH sftp as ${c.user}@${c.host}. Run "ssh ${c.user}@${c.host}" once in a terminal to trust the host key.` };
      case 'command': return { ok: true, message: `${String(c.command).split(/\r?\n/).filter((l) => l.trim()).length} command line(s) ready.` };
      default: return { ok: false, message: 'Unknown type' };
    }
  } catch (e) { return { ok: false, message: mask(e.message) }; }
}

module.exports = { TYPES, COMMAND_PRESETS, ID_RE, describe, normalizeTarget, publicTarget, missingSecrets, masker, run, test, kv };
