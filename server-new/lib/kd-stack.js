// AGENTOVIX .NET: runs the workspace's KDBE + KDFE (tools/kd-stack.js from the claude-agents-kit) for the playwright-tester.
// Started before a tester turn (already running → reused), stopped when the tester stage ends and when the run stops,
// fails or completes, so each ticket gets a fresh stack on its own branches and nothing keeps running afterwards.
// One stack per workspace (its ports and state live in <workspace>/.kd-stack/): runs sharing a workspace share it, and
// it stops when the last of them lets go.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const START_TIMEOUT = 15 * 60 * 1000; // first build + npm install can be slow
const TESTER_RE = /(^|[:/])playwright-tester$/;
const owners = new Map(); // workspace → Set of run ids using the stack
const starting = new Map(); // workspace → Promise of the running start

/** The workspace folder holding tools/kd-stack.js and KDFE/KDBE: the turn's folder first (a worktree), else the repo. */
function workspaceOf(run, cwd) {
  for (const dir of [cwd, run.repoPath].filter(Boolean)) {
    if (fs.existsSync(path.join(dir, 'tools', 'kd-stack.js')) && fs.existsSync(path.join(dir, 'KDFE'))) return path.resolve(dir);
  }
  return null;
}

const isTester = (stage) => Boolean(stage && TESTER_RE.test(String(stage.agent || '')));

function runScript(ws, cmd, env, timeout) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ws, 'tools', 'kd-stack.js'), cmd], { cwd: ws, env: { ...env, KD_WORKSPACE: ws }, windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } out += '\n[kd-stack] timed out'; }, timeout);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out: `${out}\n${e.message}` }); });
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}

/**
 * Starts the stack for a tester turn (or reuses it). env must hold the agent's database variables.
 * Returns { env: { KD_APP_URL, KD_API_URL }, note, error } or null when this turn needs no stack.
 */
async function ensure(run, stage, cwd, env) {
  if (!isTester(stage)) return null;
  const ws = workspaceOf(run, cwd);
  if (!ws) return null;
  if (!env.ConnectionStrings__DbConnection) return { env: {}, error: 'no sandbox database is set (Edit project → Database), so KDBE cannot start' };
  (owners.get(ws) || owners.set(ws, new Set()).get(ws)).add(run.id);
  if (!starting.has(ws)) starting.set(ws, runScript(ws, 'start', env, START_TIMEOUT).finally(() => starting.delete(ws)));
  const r = await starting.get(ws);
  const app = /^APP_URL=(\S+)/m.exec(r.out)?.[1];
  const api = /^API_URL=(\S+)/m.exec(r.out)?.[1];
  const branches = /^KDFE=.*$/m.exec(r.out)?.[0] || '';
  if (r.code !== 0 || !app) {
    release(run, ws);
    const why = (/\[kd-stack\] ERROR: ([\s\S]*)/.exec(r.out)?.[1] || r.out).trim().split('\n').slice(0, 12).join('\n');
    return { env: {}, error: why.slice(0, 1500) || `kd-stack exited with ${r.code}` };
  }
  return { env: { KD_APP_URL: app, KD_API_URL: api || '' }, note: `🚀 KDBE + KDFE started for the tester: app ${app}, API ${api} (${branches}). Stopped when the tester finishes.` };
}

/** Lets go of the stack for this run; the last run to let go stops it. */
function release(run, wsOnly) {
  for (const [ws, set] of owners) {
    if (wsOnly && ws !== wsOnly) continue;
    if (!set.delete(run.id) || set.size) continue;
    owners.delete(ws);
    const stopNow = () => runScript(ws, 'stop', process.env, 60 * 1000).catch(() => {});
    (starting.get(ws) || Promise.resolve()).then(stopNow, stopNow);
  }
}

const holds = (run) => [...owners.values()].some((s) => s.has(run.id));

/** Stops every stack this server started (server shutdown: synchronous, so it finishes before the process exits). */
function stopAll() {
  for (const ws of owners.keys()) spawnSync(process.execPath, [path.join(ws, 'tools', 'kd-stack.js'), 'stop'], { cwd: ws, env: { ...process.env, KD_WORKSPACE: ws }, windowsHide: true, timeout: 60 * 1000 });
  owners.clear();
}

module.exports = { ensure, release, holds, isTester, stopAll };
