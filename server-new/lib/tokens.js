// Token optimization helpers (v3):
//   - the built-in "token-optimizer" skill (always-on rules appended to every headless Claude run, and installable per project)
//   - economy mode: lower effort / a lighter model for agents that only read or summarise
//   - token estimates
// No dependency on settings.js (settings.js requires this module).

const fs = require('node:fs');
const path = require('node:path');

const SKILL_DIR = path.join(__dirname, '..', 'builtin-skills', 'token-optimizer');
const SKILL_FILE = path.join(SKILL_DIR, 'SKILL.md');
const RULES_FILE = path.join(SKILL_DIR, 'rules.txt');
const SKILL_REL = ['.claude', 'skills', 'token-optimizer', 'SKILL.md'];

const httpError = (status, message) => Object.assign(new Error(message), { status });
/** Rough token estimate (≈ 4 characters per token). */
const estimateTokens = (s) => Math.ceil(String(s ?? '').length / 4);
const norm = (t) => String(t).replace(/\r\n/g, '\n');

/**
 * A server-controlled file path as one CLI argument. On Windows the CLI is spawned with shell:true (to resolve claude.cmd),
 * so the path is quoted for cmd.exe; a path with characters cmd.exe would still interpret is refused (null = skip the flag).
 */
function cliFileArg(file) {
  try { if (!fs.statSync(file).isFile()) return null; } catch { return null; }
  if (process.platform !== 'win32') return file;
  if (/["%!^&|<>\r\n]/.test(file)) return null;
  return `"${file}"`;
}

/** --append-system-prompt-file <rules.txt> (or nothing when the rules file is missing). */
function rulesArgs() {
  const arg = cliFileArg(RULES_FILE);
  return arg ? ['--append-system-prompt-file', arg] : [];
}

// ---------- economy mode ----------
const SCOUTS = ['scout_stack', 'scout_data', 'scout_build', 'scout_arch'];
const LOW_EFFORT = [...SCOUTS, 'writer', 'reviewer', 'security'];
const MEDIUM_EFFORT = ['planner', 'tester'];
const LIGHT_MODEL = [...SCOUTS, 'writer'];

/** { effort, model } overrides for one agent ({} for developers/integrator/chat turns, or when economy mode is off). */
function economyFor(agentId, t) {
  if (!t?.economy || !agentId) return {};
  const out = {};
  if (LOW_EFFORT.includes(agentId)) out.effort = 'low';
  else if (MEDIUM_EFFORT.includes(agentId)) out.effort = 'medium';
  if (LIGHT_MODEL.includes(agentId) && t.lightModel) out.model = t.lightModel;
  return out;
}

// ---------- the skill, installed into a project ----------
const builtinSkill = () => { try { return norm(fs.readFileSync(SKILL_FILE, 'utf8')); } catch { return null; } };
const skillTarget = (repo) => path.join(repo, ...SKILL_REL);

/** {installed, current} for the Projects page. */
function skillStatus(repo) {
  try {
    const file = skillTarget(repo);
    const st = fs.lstatSync(file);
    if (!st.isFile()) return { installed: false, current: false };
    const mine = builtinSkill();
    return { installed: true, current: mine !== null && norm(fs.readFileSync(file, 'utf8')) === mine };
  } catch { return { installed: false, current: false }; }
}

/**
 * Install/update <repo>/.claude/skills/token-optimizer/SKILL.md (only that file).
 * A different existing copy (e.g. edited by the team) is kept unless overwrite is true; with backupDir it is copied there first.
 * → { installed, updated, kept, current, path }
 */
function installSkill(repo, { overwrite = false, backupDir = '' } = {}) {
  const content = builtinSkill();
  if (content === null) throw httpError(500, 'The built-in token-optimizer skill is missing from the server (builtin-skills/token-optimizer/SKILL.md)');
  const root = path.resolve(String(repo || ''));
  if (!repo || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw httpError(400, `Repo path not found: ${root}`);
  // Never write through a symlink (it could point outside the repository).
  let p = root;
  for (const part of SKILL_REL) {
    p = path.join(p, part);
    try { if (fs.lstatSync(p).isSymbolicLink()) throw httpError(400, `${path.relative(root, p)} is a symbolic link: not installing the skill there`); } catch (e) { if (e.status) throw e; }
  }
  const file = skillTarget(root);
  const rel = SKILL_REL.join('/');
  let existing = null;
  try { existing = norm(fs.readFileSync(file, 'utf8')); } catch { /* missing */ }
  if (existing === content) return { installed: true, updated: false, kept: false, current: true, path: rel };
  if (existing !== null && !overwrite) return { installed: true, updated: false, kept: true, current: false, path: rel };
  let backup = '';
  if (existing !== null && backupDir) {
    const bak = path.join(backupDir, ...SKILL_REL);
    fs.mkdirSync(path.dirname(bak), { recursive: true });
    fs.copyFileSync(file, bak);
    backup = path.relative(root, bak).split(path.sep).join('/');
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return { installed: true, updated: existing !== null, kept: false, current: true, path: rel, ...(backup ? { backup } : {}) };
}

module.exports = { estimateTokens, cliFileArg, rulesArgs, economyFor, skillStatus, installSkill, RULES_FILE, SKILL_FILE };
