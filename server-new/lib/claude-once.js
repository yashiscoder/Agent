// One short, tool-less Claude call (no files, no shell, no session saved): used for advice such as workflow suggestions.
// The input goes on stdin; the system prompt is a server-controlled file. Never rejects.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { cliFileArg } = require('./tokens');

const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';
const MODEL_RE = /^[A-Za-z0-9._:\[\]-]{1,64}$/;
const SYS_DIR = path.join(__dirname, '..', 'runs', 'system');

function killTree(proc) {
  if (!proc?.pid || proc.exitCode !== null) return;
  try { if (process.platform === 'win32') spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true }); else proc.kill('SIGTERM'); } catch { /* gone */ }
}

/** { ok, text, costUsd, usage, model, ms, note } */
// readOnlyIn: a folder the model may READ (Read, Grep, Glob only), e.g. the project for an agent test; else no tools at all.
function ask({ system, input, model = 'haiku', effort = 'low', timeoutMs = 90000, name = 'once', readOnlyIn = null }) {
  return new Promise((resolve) => {
    const started = Date.now();
    if (!MODEL_RE.test(model)) return resolve({ ok: false, note: 'bad model name' });
    fs.mkdirSync(SYS_DIR, { recursive: true });
    const sysFile = path.join(SYS_DIR, `${name.replace(/[^\w-]/g, '')}.system.md`);
    fs.writeFileSync(sysFile, system);
    const sys = cliFileArg(sysFile);
    if (!sys) return resolve({ ok: false, note: 'system prompt file path not usable' });
    const tools = readOnlyIn ? 'Read,Grep,Glob' : (process.platform === 'win32' ? '""' : '');
    const args = ['-p', '--output-format', 'json', '--tools', tools, '--disable-slash-commands',
      '--permission-mode', 'plan', '--no-session-persistence', '--system-prompt-file', sys, '--model', model];
    if (effort) args.push('--effort', effort);
    let proc;
    try { proc = spawn(CLAUDE_BIN, args, { cwd: readOnlyIn || os.tmpdir(), shell: process.platform === 'win32', env: process.env, windowsHide: true }); }
    catch (e) { return resolve({ ok: false, note: `could not start claude (${e.message})` }); }
    let out = '', done = false;
    const command = { line: [path.basename(CLAUDE_BIN), ...args].join(' '), cwd: readOnlyIn || os.tmpdir(), stdin: `input on stdin (${String(input).length.toLocaleString()} characters)`, systemFile: sysFile };
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve({ model, ms: Date.now() - started, command, ...r }); };
    const timer = setTimeout(() => { killTree(proc); finish({ ok: false, note: `timed out after ${Math.round(timeoutMs / 1000)} s` }); }, timeoutMs);
    proc.stdout.on('data', (c) => { if (out.length < 2e6) out += c.toString('utf8'); });
    proc.stderr.on('data', () => {});
    proc.stdin.on('error', () => {});
    proc.stdin.end(input);
    proc.on('error', (e) => finish({ ok: false, note: `could not start claude (${e.code || e.message})` }));
    proc.on('close', (code) => {
      let msg = null;
      for (const line of out.trim().split('\n').reverse()) { try { msg = JSON.parse(line); break; } catch { /* next */ } }
      if (!msg || typeof msg !== 'object') return finish({ ok: false, note: `claude exited with code ${code} without a result` });
      const u = msg.usage || {};
      const usage = { input: u.input_tokens || 0, output: u.output_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0 };
      const costUsd = Number.isFinite(msg.total_cost_usd) ? msg.total_cost_usd : 0;
      if (msg.is_error) return finish({ ok: false, costUsd, usage, note: String(msg.result || msg.subtype || 'error').slice(0, 200) });
      finish({ ok: true, text: String(msg.result || ''), costUsd, usage });
    });
  });
}

module.exports = { ask };
