#!/usr/bin/env node
// kd-stack: runs KDBE (the .NET API) and KDFE (the Angular app) together for the Playwright tester, aligned with each
// other: the FE is built and served with its runtime settings (/assets/appsettings.enc.json) pointing at the BE started
// here, and the BE uses the sandbox database from ConnectionStrings__DbConnection (set by AGENTOVIX from the project's
// central database setting). AGENTOVIX starts it before the tester stage and stops it when that stage ends.
//
//   node tools/kd-stack.js start     build + start both, print APP_URL / API_URL (takes a few minutes the first time)
//   node tools/kd-stack.js restart   stop, then start again (after switching KDFE/KDBE between base and fix branch)
//   node tools/kd-stack.js stop      stop both
//   node tools/kd-stack.js status    what runs, on which ports and commits
//
// State and logs: .kd-stack/ (git-ignored): state.json, be.log, fe-build.log, fe.log. Secrets are never printed.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(process.env.KD_WORKSPACE || path.join(__dirname, '..'));
const STATE_DIR = path.join(ROOT, '.kd-stack');
const STATE = path.join(STATE_DIR, 'state.json');
const BE_PROJECT = path.join(ROOT, 'KDBE', 'KD_API', 'Kaushal_Darpan.Api');
const FE_APP = path.join(ROOT, 'KDFE', 'KD_App', 'Kaushal_Darpan_Application');
const FE_DIST = path.join(STATE_DIR, 'fe-dist');
const SETTINGS_SERVICE = path.join(FE_APP, 'src', 'app', 'Common', 'appsetting.service.ts');
const DENY_SERVERS = ['192.168.10.23'];
const BE_WAIT_MS = 8 * 60 * 1000;
const WIN = process.platform === 'win32';

const log = (...a) => console.log('[kd-stack]', ...a);
class StackError extends Error {}

// ---------- helpers ----------
const readState = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return null; } };
const writeState = (s) => { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(s, null, 2)); };

/** Free on both loopbacks: `localhost` may resolve to ::1 (e.g. a developer's own `ng serve`) or to 127.0.0.1. */
function canListen(port, host) {
  return new Promise((resolve) => {
    const srv = net.createServer().once('error', (e) => resolve(e.code === 'EADDRNOTAVAIL' || e.code === 'EAFNOSUPPORT')).once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, host);
  });
}
async function portFree(port) {
  return (await canListen(port, '127.0.0.1')) && (await canListen(port, '::1')) && !(await portOpen(port)) && !(await portOpen(port, '::1'));
}
async function pickPort(preferred) {
  if (await portFree(preferred)) return preferred;
  return new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
}
const portOpen = (port, host = '127.0.0.1') => new Promise((resolve) => {
  const sock = net.connect(port, host).once('connect', () => { sock.destroy(); resolve(true); }).once('error', () => resolve(false));
  sock.setTimeout(1500, () => { sock.destroy(); resolve(false); });
});
const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

function killTree(pid) {
  if (!pid) return;
  if (WIN) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else { try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } } }
}

function git(repo, ...args) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : '';
}
const repoInfo = (repo) => ({ branch: git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), sha: git(repo, 'rev-parse', '--short', 'HEAD') });

/** Runs a command to completion with output in a log file; throws with the log tail when it fails. */
function runLogged(cmd, args, cwd, logFile, env = process.env) {
  return new Promise((resolve, reject) => {
    const out = fs.openSync(logFile, 'a');
    const child = spawn(cmd, args, { cwd, env, shell: WIN, windowsHide: true, stdio: ['ignore', out, out] });
    child.on('error', (e) => { fs.closeSync(out); reject(new StackError(`${cmd} could not start: ${e.message}`)); });
    child.on('exit', (code) => {
      fs.closeSync(out);
      if (code === 0) return resolve();
      reject(new StackError(`${cmd} ${args.join(' ')} failed (exit ${code}):\n${problemLines(logFile)}`));
    });
  });
}

/** The errors of a build/run log (compiler warnings left out), else its last lines; paths shortened to the workspace. */
function problemLines(logFile) {
  const lines = fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter((l) => l.trim());
  const errors = [...new Set(lines.filter((l) => /\berror\b|ERR!|Unhandled exception|\bfail:|EPERM|EBUSY/i.test(l) && !/\bwarning [A-Z]+\d+/.test(l)))];
  const pick = (errors.length ? errors.slice(0, 15) : lines.slice(-15))
    .map((l) => l.split(ROOT + path.sep).join('').replace(/\s*\[[^\]]+\.csproj\]\s*$/, ''));
  return `${pick.join('\n')}\n(full log: ${path.relative(ROOT, logFile)})`;
}

/** Starts a long-running process detached from this script (it keeps running after kd-stack exits). */
function startDetached(cmd, args, cwd, logFile, env) {
  if (WIN && cmd === 'dotnet') {
    // Detached on Windows, `dotnet run` loses the app's own output (a startup crash leaves an empty log): let cmd.exe
    // redirect it instead. Every argument is a fixed token, a workspace path or a localhost URL, quoted here.
    fs.writeFileSync(logFile, '');
    const q = (a) => `"${String(a).replace(/"/g, '')}"`;
    const line = `"${[cmd, ...args].map(q).join(' ')} >> ${q(logFile)} 2>&1"`;
    const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], { cwd, env, detached: true, windowsHide: true, stdio: 'ignore', windowsVerbatimArguments: true });
    child.unref();
    return child.pid;
  }
  const out = fs.openSync(logFile, 'w');
  const child = spawn(cmd, args, { cwd, env, detached: true, windowsHide: true, stdio: ['ignore', out, out] });
  fs.closeSync(out);
  child.unref();
  return child.pid;
}

function serverOf(conn) {
  const m = /(?:^|;)\s*(?:server|data source|address|addr|network address)\s*=\s*([^;]+)/i.exec(conn || '');
  return m ? m[1].trim().replace(/^tcp:/i, '').split(/[,\\]/)[0].trim().toLowerCase() : '';
}

// ---------- FE runtime settings (assets/appsettings.enc.json) ----------
function settingsCipher() {
  const src = fs.readFileSync(SETTINGS_SERVICE, 'utf8');
  const key = /\bkey\s*=\s*CryptoJS\.enc\.Utf8\.parse\(\s*['"]([^'"]+)['"]/.exec(src)?.[1];
  const iv = /\biv\s*=\s*CryptoJS\.enc\.Utf8\.parse\(\s*['"]([^'"]+)['"]/.exec(src)?.[1];
  if (!key || !iv) throw new StackError(`Cannot find the settings key/iv in ${path.relative(ROOT, SETTINGS_SERVICE)}`);
  const algo = { 16: 'aes-128-cbc', 24: 'aes-192-cbc', 32: 'aes-256-cbc' }[Buffer.byteLength(key)];
  if (!algo) throw new StackError('Unexpected settings key length');
  return { algo, key: Buffer.from(key, 'utf8'), iv: Buffer.from(iv, 'utf8') };
}

/** Points every API URL of the built app at the BE started here and the SSO login page at the FE. */
function alignSettings(file, beOrigin, feOrigin) {
  const c = settingsCipher();
  const enc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const d = crypto.createDecipheriv(c.algo, c.key, c.iv);
  const settings = JSON.parse(Buffer.concat([d.update(Buffer.from(enc.data, 'base64')), d.final()]).toString('utf8'));
  const api = settings.ApiUrls || settings;
  let oldOrigin = '';
  try { oldOrigin = new URL(api.BaseURL).origin; } catch { /* no BaseURL */ }
  const isLocal = (u) => { try { return ['localhost', '127.0.0.1'].includes(new URL(u).hostname); } catch { return false; } };
  const walk = (o) => {
    for (const [k, v] of Object.entries(o)) {
      if (v && typeof v === 'object') { walk(v); continue; }
      if (typeof v !== 'string') continue;
      if (k === 'SSOURL' && isLocal(v)) o[k] = feOrigin + new URL(v).pathname;
      else if (oldOrigin && isLocal(oldOrigin) && v.startsWith(oldOrigin)) o[k] = beOrigin + v.slice(oldOrigin.length);
    }
  };
  walk(settings);
  const e = crypto.createCipheriv(c.algo, c.key, c.iv);
  const data = Buffer.concat([e.update(JSON.stringify(settings), 'utf8'), e.final()]).toString('base64');
  fs.writeFileSync(file, JSON.stringify({ data }));
}

// ---------- static server for the built FE (run as: kd-stack.js serve <dir> <port>) ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.ico': 'image/x-icon', '.webp': 'image/webp',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.eot': 'application/vnd.ms-fontobject', '.map': 'application/json', '.pdf': 'application/pdf', '.txt': 'text/plain' };
function serve(dir, port) {
  const root = path.resolve(dir);
  const handler = (req, res) => {
    let rel;
    try { rel = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400); return res.end(); }
    let file = path.join(root, path.normalize(rel));
    if (file !== root && !file.startsWith(root + path.sep)) { res.writeHead(403); return res.end(); }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      // SPA fallback: routes go to index.html, missing files (with an extension) are 404.
      if (path.extname(rel) && !rel.endsWith('.html')) { res.writeHead(404); return res.end(); }
      file = path.join(root, 'index.html');
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  };
  // Both loopbacks (never other interfaces): browsers and Playwright may resolve `localhost` to either.
  http.createServer(handler).listen(port, '127.0.0.1', () => console.log(`serving ${root} on http://127.0.0.1:${port}`));
  http.createServer(handler).once('error', (e) => console.log(`no IPv6 loopback (${e.code})`)).listen(port, '::1', () => console.log(`serving on http://[::1]:${port}`));
}

/**
 * Installs KDFE packages only when needed: Angular CLI missing, or package-lock.json content changed since the last
 * install seen here (e.g. a branch switch). Never `npm ci` over an existing node_modules: it deletes the folder first and
 * fails half-way when a running `ng serve` holds esbuild.exe. A lock file npm rewrites is put back if it was clean before.
 */
async function ensurePackages() {
  const lock = path.join(FE_APP, 'package-lock.json');
  const seen = path.join(STATE_DIR, 'fe-lock.sha1');
  const hash = fs.existsSync(lock) ? crypto.createHash('sha1').update(fs.readFileSync(lock)).digest('hex') : '';
  const ngBin = path.join(FE_APP, 'node_modules', '.bin', WIN ? 'ng.cmd' : 'ng');
  const hasNg = fs.existsSync(ngBin);
  const last = fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8').trim() : null;
  if (hasNg && (last === null || last === hash)) { fs.writeFileSync(seen, hash); return; } // first sight of a working install: trust it
  const buildLog = path.join(STATE_DIR, 'fe-build.log');
  const feRepo = path.join(ROOT, 'KDFE', 'KD_App');
  const lockRel = path.relative(feRepo, lock).split(path.sep).join('/');
  const lockWasClean = git(feRepo, 'status', '--porcelain', '--', lockRel) === '';
  const hasModules = fs.existsSync(path.join(FE_APP, 'node_modules'));
  log(`KDFE: ${hasModules ? 'npm install' : 'npm ci'} (${hasNg ? 'packages changed' : 'Angular CLI missing'})…`);
  try {
    await runLogged('npm', [hasModules ? 'install' : 'ci', '--legacy-peer-deps', '--no-audit', '--no-fund'], FE_APP, buildLog);
  } catch (e) {
    if (/EPERM|EBUSY/.test(fs.readFileSync(buildLog, 'utf8'))) e.message += '\nA file in node_modules is in use: stop any running `ng serve` / esbuild for KDFE and retry.';
    throw e;
  } finally {
    if (lockWasClean && git(feRepo, 'status', '--porcelain', '--', lockRel) !== '') git(feRepo, 'checkout', '--', lockRel);
  }
  fs.writeFileSync(seen, hash);
}

// ---------- commands ----------
async function start() {
  const running = readState();
  if (running && (alive(running.be?.pid) || alive(running.fe?.pid))) {
    log(`already running (${running.appUrl}); use restart after a branch switch`);
    return printUrls(running);
  }
  const conn = process.env.ConnectionStrings__DbConnection;
  if (!conn) throw new StackError('ConnectionStrings__DbConnection is not set: set the sandbox database in AGENTOVIX (Edit project → Database).');
  if (DENY_SERVERS.includes(serverOf(conn))) throw new StackError('The database server is a production server: refused.');
  for (const [p, what] of [[BE_PROJECT, 'KDBE API project'], [FE_APP, 'KDFE app']]) if (!fs.existsSync(p)) throw new StackError(`${what} not found: ${path.relative(ROOT, p)}`);
  fs.mkdirSync(STATE_DIR, { recursive: true });

  const bePort = await pickPort(Number(process.env.KD_STACK_BE_PORT) || 5230);
  const fePort = await pickPort(Number(process.env.KD_STACK_FE_PORT) || 4200);
  const beOrigin = `http://localhost:${bePort}`, feOrigin = `http://localhost:${fePort}`;
  const state = { startedAt: new Date().toISOString(), appUrl: feOrigin, apiUrl: beOrigin,
    be: { port: bePort, ...repoInfo(path.join(ROOT, 'KDBE', 'KD_API')) }, fe: { port: fePort, ...repoInfo(path.join(ROOT, 'KDFE', 'KD_App')) } };

  // BE first (it builds while the FE builds).
  log(`KDBE (${state.be.branch} @ ${state.be.sha}) → ${beOrigin}`);
  const beEnv = { ...process.env, ASPNETCORE_ENVIRONMENT: 'Development', ASPNETCORE_URLS: beOrigin, DOTNET_NOLOGO: '1' };
  state.be.pid = startDetached('dotnet', ['run', '--project', BE_PROJECT, '--no-launch-profile', '--urls', beOrigin], ROOT, path.join(STATE_DIR, 'be.log'), beEnv);
  writeState(state);

  try {
    // FE: install packages when the lock file changed, build, align settings, serve.
    await ensurePackages();
    log(`KDFE (${state.fe.branch} @ ${state.fe.sha}): ng build…`);
    fs.rmSync(FE_DIST, { recursive: true, force: true });
    fs.writeFileSync(path.join(STATE_DIR, 'fe-build.log'), '');
    await runLogged('npx', ['ng', 'build', '--configuration', 'development', '--output-path', WIN ? `"${FE_DIST}"` : FE_DIST], FE_APP, path.join(STATE_DIR, 'fe-build.log'));
    const web = fs.existsSync(path.join(FE_DIST, 'browser', 'index.html')) ? path.join(FE_DIST, 'browser') : FE_DIST;
    const settingsFile = path.join(web, 'assets', 'appsettings.enc.json');
    if (fs.existsSync(settingsFile)) alignSettings(settingsFile, beOrigin, feOrigin);
    else log('warning: the build has no assets/appsettings.enc.json; API URLs not aligned');
    state.fe.pid = startDetached(process.execPath, [__filename, 'serve', web, String(fePort)], ROOT, path.join(STATE_DIR, 'fe.log'), process.env);
    writeState(state);

    // Wait for the BE.
    const t0 = Date.now();
    while (!(await portOpen(bePort))) {
      if (!alive(state.be.pid)) {
        const beLog = path.join(STATE_DIR, 'be.log');
        if (!/\berror\b|Unhandled exception/i.test(fs.readFileSync(beLog, 'utf8'))) {
          // Detached on Windows, a crashing KDBE writes nothing: run it once more attached (already built) to get the reason.
          log('KDBE stopped without a message; running it once more in the foreground to see why…');
          const text = await new Promise((resolve) => {
            const c = spawn('dotnet', ['run', '--project', BE_PROJECT, '--no-build', '--no-launch-profile', '--urls', beOrigin], { cwd: ROOT, env: beEnv, windowsHide: true });
            let out = '';
            c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
            const t = setTimeout(() => killTree(c.pid), 90 * 1000); // the whole tree: never leave the API running
            c.on('error', (e) => { clearTimeout(t); resolve(`${out}\n${e.message}`); });
            c.on('exit', () => { clearTimeout(t); resolve(out); });
          });
          fs.appendFileSync(beLog, `\n--- foreground run ---\n${text}`);
        }
        throw new StackError(`KDBE (${state.be.branch} @ ${state.be.sha}) stopped while starting:\n${problemLines(beLog)}`);
      }
      if (Date.now() - t0 > BE_WAIT_MS) throw new StackError('KDBE did not open its port within 8 minutes (see .kd-stack/be.log)');
      await new Promise((r) => setTimeout(r, 2000));
    }
    if (!(await portOpen(fePort))) await new Promise((r) => setTimeout(r, 1500));
    if (!(await portOpen(fePort))) throw new StackError('the KDFE server did not start (see .kd-stack/fe.log)');
  } catch (e) {
    stop(true);
    throw e;
  }
  log('ready');
  printUrls(state);
}

function printUrls(s) {
  console.log(`APP_URL=${s.appUrl}`);
  console.log(`API_URL=${s.apiUrl}`);
  console.log(`KDFE=${s.fe.branch}@${s.fe.sha} KDBE=${s.be.branch}@${s.be.sha}`);
}

function stop(quiet = false) {
  const s = readState();
  if (!s) { if (!quiet) log('not running'); return; }
  killTree(s.fe?.pid);
  killTree(s.be?.pid);
  try { fs.rmSync(STATE); } catch { /* already gone */ }
  if (!quiet) log('stopped');
}

async function status() {
  const s = readState();
  if (!s) return log('not running');
  const be = alive(s.be?.pid) && await portOpen(s.be.port), fe = alive(s.fe?.pid) && await portOpen(s.fe.port);
  log(`KDBE ${be ? 'up' : 'DOWN'} ${s.apiUrl} (${s.be.branch}@${s.be.sha}) · KDFE ${fe ? 'up' : 'DOWN'} ${s.appUrl} (${s.fe.branch}@${s.fe.sha}) · since ${s.startedAt}`);
  printUrls(s);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'start': return start();
    case 'stop': return stop();
    case 'restart': stop(true); return start();
    case 'status': return status();
    case 'serve': return serve(rest[0], Number(rest[1]));
    default:
      console.log('Usage: node tools/kd-stack.js start|restart|stop|status');
      process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`[kd-stack] ERROR: ${e instanceof StackError ? e.message : e.stack || e}`);
    process.exitCode = 2;
  });
}
module.exports = { alignSettings, settingsCipher, serverOf, ROOT };
