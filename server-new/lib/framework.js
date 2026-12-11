// Installs the AI framework (skills, workflows, instructions) into a project repository.
// Follows the framework's own onboarding table (ai-framework/ai-instructions/README.md → "How to Adopt for a New Project"):
// copies the framework folder as it is, never another team's local state (telemetry logs, artifacts, audit baselines, cost config).
//
// Every install writes a version file into the project, ai-instructions/.framework.json: the framework version and a
// fingerprint (line-ending-insensitive sha256) of every file it installed. That makes the next install fast and safe:
//   - same version, nothing missing          → skipped (nothing copied)
//   - file missing in the project            → added
//   - identical (CRLF and LF count as equal) → left alone
//   - different, and still what we installed → UPDATED to the new framework version
//   - different, and edited in the project   → KEPT (the edit wins; listed in the report). `force` replaces it, backed up first.
//   - file with uncommitted git changes      → KEPT, like an edit
//   - removed from the framework             → deleted from the project if unchanged since install, else kept and reported
//   - project installed before the version file existed → differing files are replaced, backed up first (old behaviour)
//   - the project's own skills               → never touched
//   - .claude/settings.json                  → permissions.allow lists are merged (union); other keys stay the project's
//   - CLAUDE.md                              → created, or the "@ai-instructions/CLAUDE.main.md" line is appended
//   - .gitignore                             → missing framework entries are appended

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// The framework folder: FRAMEWORK_DIR, else ../ai-framework next to server/ (older checkouts: ../skills).
const FRAMEWORK_DIR = (() => {
  if (process.env.FRAMEWORK_DIR) return path.resolve(process.env.FRAMEWORK_DIR);
  const root = path.join(__dirname, '..', '..');
  // AGENTOVIX .NET installs the claude-agents-kit (next to server-new/)
  return path.resolve(path.join(root, 'claude-agents-kit'));
})();

/** The version file written into each project (committed with the project, so teammates share it). */
const MANIFEST_REL = '.claude/agents-kit.json';

/** What to copy: [source path relative to the framework root, filter(relPath) → false to skip]. */
const COPY = [
  // claude-agents-kit: the seven agents (incl. db-mapper), ready-made workflows, the permission allow-list (merged, see mergeSettings),
  // the workspace guide, docs, templates and example config. Real config (teams-notify.json) stays out of git.
  ['.claude/agents'], ['.claude/workflows'], ['CLAUDE.kit.md'],
  ['docs/workflow.md'], ['docs/conventions.md'], ['docs/db-mapping.md'], ['docs/code-search.md'], ['templates'],
  ['config/masking-rules.example.json'], ['config/teams-notify.example.json'], ['config/local-db.example.json'], ['tickets/TICKET-0000.example.md'],
  // The read-only database tool (DB/KD.DbTools: a .NET 8 solution, sources only) and the DB folder guide.
  ['DB/README.md'], ['DB/KD.DbTools', (rel) => !/\/(bin|obj)\//.test(rel)],
  // Starts KDBE + KDFE for the Playwright tester, aligned with each other (AGENTOVIX starts and stops it per ticket).
  ['tools/kd-stack.js'],
];

const GITIGNORE = [
  '.claude/settings.local.json', '.ai-backup/', 'config/teams-notify.json', 'config/local-db.json',
  'DB/KD.DbTools/**/bin/', 'DB/KD.DbTools/**/obj/', '.kd-stack/',
];

/** Where setup keeps the project's old versions of framework files it replaced (git-ignored). */
const BACKUP_ROOT = '.ai-backup';

const CLAUDE_LINE = '@CLAUDE.kit.md';
const toRel = (p) => p.split(path.sep).join('/');

/** All regular files under abs (symlinks are skipped so nothing outside the framework is copied). */
function* walk(abs) {
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink()) return;
  if (st.isFile()) { yield abs; return; }
  if (!st.isDirectory()) return;
  for (const name of fs.readdirSync(abs).sort()) yield* walk(path.join(abs, name));
}

const skillNames = (dir) => (fs.existsSync(dir)
  ? fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('_')).map((d) => d.name).sort()
  : []);

function sameFolder(a, b) {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

/** Fingerprint of a file's content. Text files ignore CR, so a CRLF checkout (git autocrlf) equals the LF original. */
function fingerprint(buf) {
  const text = !buf.subarray(0, 8000).includes(0);
  const data = text ? Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1') : buf;
  return crypto.createHash('sha256').update(data).digest('hex').slice(0, 32);
}

/** Is rel one of the paths the framework installs (and safe: no "..", no absolute path)? */
const isFrameworkPath = (rel) => typeof rel === 'string' && !rel.includes('..') && !path.isAbsolute(rel) && !rel.includes('\\') &&
  COPY.some(([src, filter]) => (rel === src || rel.startsWith(`${src}/`)) && (!filter || filter(rel)));

/** The framework's current files { rel → fingerprint } and its version (cached until a framework file changes). */
let fwCache = null;
function frameworkFiles() {
  const list = [];
  for (const [src, filter] of COPY) {
    const abs = path.join(FRAMEWORK_DIR, src);
    if (!fs.existsSync(abs)) continue;
    for (const file of walk(abs)) {
      const rel = toRel(path.relative(FRAMEWORK_DIR, file));
      if (filter && !filter(rel)) continue;
      const st = fs.statSync(file);
      list.push({ rel, file, stamp: `${st.size}:${st.mtimeMs}` });
    }
  }
  const key = list.map((f) => `${f.rel}|${f.stamp}`).join('\n');
  if (fwCache && fwCache.key === key) return fwCache;
  const files = {};
  for (const f of list) files[f.rel] = fingerprint(fs.readFileSync(f.file));
  const version = crypto.createHash('sha256').update(Object.entries(files).map(([r, h]) => `${r}:${h}`).join('\n')).digest('hex').slice(0, 16);
  fwCache = { key, files, version };
  return fwCache;
}

function readManifest(repo) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(repo, MANIFEST_REL), 'utf8'));
    if (j && typeof j.files === 'object' && j.files) return j;
  } catch { /* none yet */ }
  return null;
}

/** Is the framework in this project up to date? { installed, upToDate, version, current, installedAt } */
function status(repo) {
  if (!repo || !fs.existsSync(repo)) return { installed: false, upToDate: false, version: '', current: '' };
  let current = '';
  try { current = frameworkFiles().version; } catch { /* framework folder missing */ }
  if (sameFolder(repo, FRAMEWORK_DIR)) return { installed: true, upToDate: true, version: current, current, self: true };
  const m = readManifest(repo);
  const legacy = !m && fs.existsSync(path.join(repo, '.claude', 'skills', 'ai-context-update'));
  return { installed: Boolean(m) || legacy, upToDate: Boolean(m && current && m.version === current), version: m?.version || '', current,
    installedAt: m?.installedAt || '', legacy };
}

/**
 * Install into repo. log(text, level) receives progress lines. Returns a summary object.
 * opts: { force: replace the project's edits too (backed up), backupDir, dirty: Set of repo-relative paths with
 *         uncommitted git changes (kept like edits), log }
 * Throws when the framework folder is missing.
 */
function install(repo, { force = false, backupDir = '', dirty = new Set(), log = () => {} } = {}) {
  if (!fs.existsSync(path.join(FRAMEWORK_DIR, '.claude', 'agents'))) {
    throw new Error(`claude-agents-kit not found at ${FRAMEWORK_DIR} (expected .claude/agents there). Set FRAMEWORK_DIR.`);
  }
  const result = { added: 0, updated: 0, kept: 0, same: 0, removed: 0, skipped: false, keptFiles: [], replacedFiles: [], removedFiles: [],
    backupDir: '', frameworkSkills: [], projectSkills: [], notes: [], frameworkDir: FRAMEWORK_DIR, version: '' };
  const projectSkillsBefore = skillNames(path.join(repo, '.claude', 'skills'));
  result.frameworkSkills = skillNames(path.join(FRAMEWORK_DIR, '.claude', 'skills'));

  if (sameFolder(repo, FRAMEWORK_DIR)) {
    result.notes.push('This project is the framework folder itself: nothing to install.');
    log('This project is the framework folder itself: nothing to install.', 'info');
    result.projectSkills = projectSkillsBefore.filter((s) => !result.frameworkSkills.includes(s));
    return result;
  }

  const fw = frameworkFiles();
  result.version = fw.version;
  const old = readManifest(repo);
  const oldFiles = old?.files || {};
  const exists = (rel) => fs.existsSync(path.join(repo, rel));

  // Fast path: this exact framework version is installed and every file it installed is still there.
  if (!force && old?.version === fw.version && Object.keys(fw.files).every(exists)) {
    result.skipped = true;
    result.same = Object.keys(fw.files).length;
    log(`Framework ${fw.version} is already installed: nothing to copy.`, 'ok');
  } else {
    log(`Installing framework ${fw.version} from ${FRAMEWORK_DIR}${old ? ` (project has ${old.version || 'an older version'})` : ''}`, 'info');
    const next = {};
    const backup = (rel) => {
      if (!backupDir) return;
      const bak = path.join(backupDir, rel);
      fs.mkdirSync(path.dirname(bak), { recursive: true });
      fs.copyFileSync(path.join(repo, rel), bak);
      result.backupDir = toRel(path.relative(repo, backupDir));
      if (result.replacedFiles.length < 200) result.replacedFiles.push(rel);
    };
    const keep = (rel) => {
      result.kept++;
      if (result.keptFiles.length < 40) result.keptFiles.push(rel);
    };
    for (const [rel, hash] of Object.entries(fw.files)) {
      const dst = path.join(repo, rel);
      if (!fs.existsSync(dst)) {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(path.join(FRAMEWORK_DIR, rel), dst);
        result.added++; next[rel] = hash;
        continue;
      }
      const mine = fingerprint(fs.readFileSync(dst));
      if (mine === hash) { result.same++; next[rel] = hash; continue; }
      const untouched = old && oldFiles[rel] === mine; // still exactly what an earlier install wrote
      const edited = (old && !untouched) || dirty.has(rel);
      if (edited && !force) { keep(rel); next[rel] = oldFiles[rel] || hash; continue; } // the project's edit wins
      if (!untouched) backup(rel); // an edit (force) or a project without a version file: keep a copy
      fs.copyFileSync(path.join(FRAMEWORK_DIR, rel), dst);
      result.updated++; next[rel] = hash;
    }
    // Files an earlier install put there that the framework no longer has.
    for (const [rel, hash] of Object.entries(oldFiles)) {
      if (fw.files[rel] || !isFrameworkPath(rel) || !exists(rel)) continue;
      const mine = fingerprint(fs.readFileSync(path.join(repo, rel)));
      if (mine !== hash || dirty.has(rel)) { keep(rel); result.notes.push(`${rel} was removed from the framework but is edited in the project: kept.`); continue; }
      fs.unlinkSync(path.join(repo, rel));
      result.removed++;
      if (result.removedFiles.length < 60) result.removedFiles.push(rel);
      removeEmptyDirs(repo, path.dirname(path.join(repo, rel)));
    }
    if (result.added) log(`Added ${result.added} file(s)`, 'info');
    if (result.updated) log(`Updated ${result.updated} file(s) to the new framework version`, 'info');
    if (result.removed) log(`Removed ${result.removed} file(s) the framework no longer has: ${result.removedFiles.slice(0, 8).join(', ')}${result.removedFiles.length > 8 ? ' …' : ''}`, 'info');
    if (result.kept) log(`Kept ${result.kept} file(s) edited in the project (or with uncommitted changes): ${result.keptFiles.slice(0, 8).join(', ')}${result.keptFiles.length > 8 ? ' …' : ''}`, 'gate');
    fs.mkdirSync(path.dirname(path.join(repo, MANIFEST_REL)), { recursive: true });
    fs.writeFileSync(path.join(repo, MANIFEST_REL), `${JSON.stringify({
      version: fw.version, installedAt: new Date().toISOString(), source: path.basename(FRAMEWORK_DIR),
      note: 'Written by project setup. Fingerprints of the framework files as installed; do not edit.', files: next,
    }, null, 2)}\n`);
  }
  fs.mkdirSync(path.join(repo, 'docs', 'project-context'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'Tickets'), { recursive: true });

  mergeSettings(repo, result, log);
  ensureClaudeMd(repo, result, log);
  ensureGitignore(repo, result, log);

  const after = skillNames(path.join(repo, '.claude', 'skills'));
  result.projectSkills = after.filter((s) => !result.frameworkSkills.includes(s));
  const newSkills = result.frameworkSkills.filter((s) => !projectSkillsBefore.includes(s));
  log(`Skills now in the project: ${after.length} (${result.frameworkSkills.length} framework${result.projectSkills.length ? ` + ${result.projectSkills.length} of the project's own: ${result.projectSkills.join(', ')}` : ''}). Newly added: ${newSkills.length ? newSkills.join(', ') : 'none'}.`, 'ok');
  return result;
}

/** Remove empty folders from dir up to (not including) repo. */
function removeEmptyDirs(repo, dir) {
  const root = path.resolve(repo);
  let d = path.resolve(dir);
  while (d.startsWith(root + path.sep) && d !== root) {
    try { if (fs.readdirSync(d).length) return; fs.rmdirSync(d); } catch { return; }
    d = path.dirname(d);
  }
}

function mergeSettings(repo, result, log) {
  const srcFile = path.join(FRAMEWORK_DIR, '.claude', 'settings.json');
  if (!fs.existsSync(srcFile)) return;
  const dst = path.join(repo, '.claude', 'settings.json');
  const fw = JSON.parse(fs.readFileSync(srcFile, 'utf8'));
  if (!fs.existsSync(dst)) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, JSON.stringify(fw, null, 2) + '\n');
    log('.claude/settings.json: added the framework permissions (review the allow-list before committing)', 'info');
    return;
  }
  let mine;
  try { mine = JSON.parse(fs.readFileSync(dst, 'utf8')); } catch {
    result.notes.push('.claude/settings.json is not valid JSON: left unchanged, merge the framework permissions by hand.');
    log('.claude/settings.json is not valid JSON: left unchanged', 'err');
    return;
  }
  // The kit's deny rules always win: they are added, and a project allow rule the kit denies (e.g. an old
  // "sqlcmd -S localhost" from an earlier kit version, now that agents must use the sandbox DB) is removed.
  const deny = mine.permissions?.deny || [];
  const fwDeny = fw.permissions?.deny || [];
  const newDeny = fwDeny.filter((p) => !deny.includes(p));
  // "Bash(sqlcmd:*)" also covers an older, narrower allow such as "Bash(sqlcmd -S 172.18.177.203 -d …:*)".
  const prefixOf = (d) => (/^Bash\((.+):\*\)$/.exec(d) || [])[1];
  const deniedByKit = (p) => fwDeny.some((d) => d === p || (prefixOf(d) && new RegExp(`^Bash\\(${prefixOf(d).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s:)]`).test(p)));
  const allow = (mine.permissions?.allow || []).filter((p) => !deniedByKit(p));
  const dropped = (mine.permissions?.allow || []).length - allow.length;
  const missing = (fw.permissions?.allow || []).filter((p) => !allow.includes(p));
  if (!missing.length && !newDeny.length && !dropped) return;
  mine.permissions = { ...(mine.permissions || {}), allow: [...allow, ...missing], deny: [...deny, ...newDeny] };
  fs.writeFileSync(dst, JSON.stringify(mine, null, 2) + '\n');
  log(`.claude/settings.json: merged ${missing.length} framework permission(s) and ${newDeny.length} deny rule(s) into the project's own${dropped ? `, removed ${dropped} allow rule(s) the framework denies` : ''}`, 'info');
}

function ensureClaudeMd(repo, result, log) {
  const file = path.join(repo, 'CLAUDE.md');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, `# CLAUDE.md\n\n${CLAUDE_LINE}\n`);
    log('CLAUDE.md: created (loads CLAUDE.kit.md, the kit\'s workspace guide)', 'info');
    return;
  }
  const text = fs.readFileSync(file, 'utf8');
  if (text.includes(CLAUDE_LINE)) return;
  fs.appendFileSync(file, `${text.endsWith('\n') ? '' : '\n'}\n## claude-agents-kit\n\n${CLAUDE_LINE}\n`);
  log("CLAUDE.md: kept the project's file and appended the framework entry point", 'info');
}

function ensureGitignore(repo, result, log) {
  const file = path.join(repo, '.gitignore');
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const lines = new Set(text.split(/\r?\n/).map((l) => l.trim()));
  const missing = GITIGNORE.filter((l) => !lines.has(l));
  if (!missing.length) return;
  fs.appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}\n# AI framework: local state and generated output\n${missing.join('\n')}\n`);
  log(`.gitignore: added ${missing.length} framework entr${missing.length === 1 ? 'y' : 'ies'}`, 'info');
  if (/^\*\.md\s*$/m.test(text)) {
    result.notes.push('The .gitignore ignores *.md: add un-ignore rules for CLAUDE.md, AGENTS.md, .claude/**, .github/**, .agents/**, ai-instructions/** before those entries (see ai-instructions/README.md).');
  }
}

/** Short markdown report for the log / handoff. */
function report(r) {
  const lines = [
    r.skipped ? `Framework ${r.version} was already installed from \`${r.frameworkDir}\`: nothing copied.` : `Framework ${r.version} installed from \`${r.frameworkDir}\`.`,
    `- Files added: ${r.added}, already identical: ${r.same}, updated: ${r.updated}, removed: ${r.removed || 0}, kept (edited in the project): ${r.kept}`,
    `- Framework skills: ${r.frameworkSkills.join(', ') || 'none'}`,
    `- Project's own skills (kept): ${r.projectSkills.join(', ') || 'none'}`,
  ];
  if (r.replacedFiles.length) lines.push(`- Replaced (the project's old versions are backed up in ${r.backupDir}/): ${r.replacedFiles.slice(0, 15).join(', ')}${r.replacedFiles.length > 15 ? ' …' : ''}`);
  if (r.keptFiles.length) lines.push(`- Kept (edited in the project; re-run with "force" to replace): ${r.keptFiles.slice(0, 15).join(', ')}${r.keptFiles.length > 15 ? ' …' : ''}`);
  if (r.removedFiles?.length) lines.push(`- Removed (no longer in the framework): ${r.removedFiles.slice(0, 15).join(', ')}${r.removedFiles.length > 15 ? ' …' : ''}`);
  for (const n of r.notes) lines.push(`- Note: ${n}`);
  return lines.join('\n');
}

module.exports = { install, report, status, FRAMEWORK_DIR, BACKUP_ROOT, MANIFEST_REL };
