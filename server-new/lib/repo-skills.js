// The skills that live in a project's repository: the framework skills installed by project setup, the project's
// own skills, and the token-optimizer skill. Read live from disk (SKILL.md files), read-only.
// Folders: .claude/skills (Claude Code), .agents/skills and .github/skills (other agents / Copilot).

const fs = require('node:fs');
const path = require('node:path');
const { FRAMEWORK_DIR } = require('./framework');

const DIRS = [['.claude', 'skills'], ['.agents', 'skills'], ['.github', 'skills']];
const NAME_RE = /^[\w][\w.-]{0,79}$/;
const MAX_READ = 256 * 1024;
const CLIP = 8000;

/** Front matter (name, description) and the body of a SKILL.md. */
function parse(text) {
  const t = String(text).replace(/\r\n/g, '\n');
  const fm = t.match(/^---\n([\s\S]*?)\n---\n?/);
  const meta = {};
  if (fm) for (const line of fm[1].split('\n')) { const kv = line.match(/^(\w[\w-]*):\s*(.*)$/); if (kv) meta[kv[1].toLowerCase()] = kv[2].replace(/^["']|["']$/g, '').trim(); }
  return { meta, body: (fm ? t.slice(fm[0].length) : t).trim() };
}

/** A regular file inside dir (no symlinks), small enough to read; else null. */
function readSafe(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_READ) return null;
    return fs.readFileSync(file, 'utf8');
  } catch { return null; }
}

const frameworkHas = (name) => { try { return fs.existsSync(path.join(FRAMEWORK_DIR, '.claude', 'skills', name, 'SKILL.md')); } catch { return false; } };

/**
 * The skills in a repo, one entry per skill name (a skill can be in several folders).
 * install = the project's last setup result ({ frameworkSkills, projectSkills }), used to label where a skill came from.
 */
function list(repo, install = null, { dirs = DIRS, clip = CLIP } = {}) {
  const byName = new Map();
  if (!repo) return [];
  for (const parts of dirs) {
    const dir = path.join(repo, ...parts);
    let entries = [];
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch { continue; }
    for (const d of entries) {
      if (!d.isDirectory() || d.name.startsWith('_') || !NAME_RE.test(d.name)) continue;
      const rel = [...parts, d.name, 'SKILL.md'].join('/');
      const text = readSafe(path.join(dir, d.name, 'SKILL.md'));
      if (text === null) continue;
      const cur = byName.get(d.name);
      if (cur) { cur.folders.push(parts.join('/')); continue; }
      const { meta, body } = parse(text);
      const source = d.name === 'token-optimizer' ? 'token'
        : install?.frameworkSkills?.includes(d.name) || frameworkHas(d.name) ? 'framework' : 'project';
      byName.set(d.name, {
        name: d.name, title: (meta.name || d.name).slice(0, 80), description: (meta.description || '').slice(0, 400),
        source, path: rel, folders: [parts.join('/')], size: text.length,
        content: body.length > clip ? `${body.slice(0, clip)}\n… (truncated: ${body.length} characters in the file)` : body,
      });
    }
  }
  const order = { token: 0, project: 1, framework: 2 };
  return [...byName.values()].sort((a, b) => order[a.source] - order[b.source] || a.name.localeCompare(b.name));
}

/** The AI framework's own skills (ai-framework/.claude/skills), shown read-only on the Skills page, in full. */
const framework = () => list(FRAMEWORK_DIR, null, { dirs: [['.claude', 'skills']], clip: MAX_READ });

module.exports = { list, parse, framework };
