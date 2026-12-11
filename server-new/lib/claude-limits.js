// Claude plan and usage limits for the Usage page.
// - Limits: Claude Code reports them itself. Every headless run's stream-json output carries a "rate_limit_event" with
//   rate_limit_info { status, resetsAt, rateLimitType, overageStatus, isUsingOverage, unifiedWindows: { five_hour:
//   { utilization, resetsAt, status }, seven_day: {...}, ... } }. runs.js hands each one to note(); the latest is kept
//   in data/claude-limits.json. Until the first one arrives, the newest chat logs are searched once.
// - Plan: the Claude Code login on this computer (<CLAUDE_CONFIG_DIR or ~/.claude>/.credentials.json). Only the plan
//   name and rate-limit tier are read from it; the tokens in that file are never read into the response or logged.
//   On macOS the login lives in the Keychain, so the plan shows as unknown there.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const DATA = path.join(__dirname, '..', 'data');
const FILE = path.join(DATA, 'claude-limits.json');
const RUNS_DIR = path.join(__dirname, '..', 'runs');
const MAX_WINDOWS = 8;

let latest = null;
let loaded = false;
let backfilled = false;
let writeTimer = null;

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const word = (v) => (typeof v === 'string' ? v.slice(0, 40) : null);
/** resetsAt arrives in seconds since 1970; the page wants milliseconds. */
const ms = (v) => { const n = num(v); return n === null ? null : n < 1e12 ? n * 1000 : n; };

/** Keep only the known, harmless fields of a rate_limit_info object. */
function clean(info) {
  if (!info || typeof info !== 'object') return null;
  const windows = {};
  const src = info.unifiedWindows && typeof info.unifiedWindows === 'object' ? info.unifiedWindows : {};
  for (const [name, w] of Object.entries(src).slice(0, MAX_WINDOWS)) {
    if (!/^[a-z0-9_]{1,40}$/i.test(name) || !w || typeof w !== 'object') continue;
    const u = num(w.utilization);
    windows[name] = { utilization: u === null ? null : Math.max(0, Math.min(1.5, u)), resetsAt: ms(w.resetsAt), status: word(w.status) };
  }
  return {
    status: word(info.status), type: word(info.rateLimitType), resetsAt: ms(info.resetsAt),
    overageStatus: word(info.overageStatus), usingOverage: Boolean(info.isUsingOverage), windows,
  };
}

function load() {
  if (loaded) return;
  loaded = true;
  try { latest = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { latest = null; }
}

/** Called by runs.js for every rate_limit_event line of a Claude run. */
function note(info, at = Date.now()) {
  const c = clean(info);
  if (!c) return;
  load();
  if (latest && latest.at > at) return; // an older line (history replay)
  latest = { ...c, at };
  clearTimeout(writeTimer);
  writeTimer = setTimeout(() => {
    try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(latest)); } catch { /* best effort */ }
  }, 1000);
  writeTimer.unref?.();
}

/** First call without a saved value: look for the last rate_limit_event in the newest chat logs (tail only). */
function backfill() {
  if (backfilled) return;
  backfilled = true;
  let files = [];
  try {
    files = fs.readdirSync(RUNS_DIR).filter((f) => f.endsWith('.jsonl'))
      .map((f) => { const p = path.join(RUNS_DIR, f); try { return { p, t: fs.statSync(p).mtimeMs, size: fs.statSync(p).size }; } catch { return null; } })
      .filter(Boolean).sort((a, b) => b.t - a.t).slice(0, 15);
  } catch { return; }
  for (const f of files) {
    let text = '';
    try {
      const fd = fs.openSync(f.p, 'r');
      const len = Math.min(f.size, 2 * 1024 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, f.size - len);
      fs.closeSync(fd);
      text = buf.toString('utf8');
    } catch { continue; }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"rate_limit_event"')) continue;
      try {
        const ev = JSON.parse(lines[i]);
        const msg = ev.msg || ev.message || ev.data || ev;
        const info = msg.rate_limit_info || ev.rate_limit_info || findInfo(ev);
        if (info) { note(info, Number(ev.ts) || f.t); return; }
      } catch { /* a cut line */ }
    }
  }
}
function findInfo(o, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 4) return null;
  if (o.rate_limit_info) return o.rate_limit_info;
  for (const v of Object.values(o)) { const r = findInfo(v, depth + 1); if (r) return r; }
  return null;
}

const PLAN_NAMES = { free: 'Free', pro: 'Pro', max: 'Max', team: 'Team', enterprise: 'Enterprise' };
/** "default_claude_max_5x" -> "Max 5×" */
function tierLabel(tier) {
  const m = /max_(\d+)x/i.exec(String(tier || ''));
  if (m) return `Max ${m[1]}×`;
  return '';
}
function plan() {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  let o = null;
  try { o = JSON.parse(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8'))?.claudeAiOauth || null; } catch { o = null; }
  if (!o) return process.env.ANTHROPIC_API_KEY ? { type: 'api', label: 'API key (pay as you go)', tier: '' } : null;
  const type = word(o.subscriptionType) || '';
  const tier = word(o.rateLimitTier) || '';
  const base = PLAN_NAMES[type.toLowerCase()] || (type ? type[0].toUpperCase() + type.slice(1) : 'Claude');
  const extra = tierLabel(tier);
  return { type, tier, label: extra && !base.startsWith('Max') ? `${base} · ${extra}` : extra || base };
}

function get() {
  load();
  if (!latest) backfill();
  return { plan: plan(), limits: latest };
}

module.exports = { note, get, clean };
