// Which SKILL.md files each sub-agent opened. Claude Code does not stream a sub-agent's own tool calls to the parent's
// stream-json output (only "tool_progress" heartbeats), but it writes every sub-agent's transcript next to the
// session: <claude config>/projects/<project folder>/<session id>/subagents/agent-<id>.jsonl, with agent-<id>.meta.json
// holding "toolUseId" = the id of the Task call that started it. We read those after the agent finished.
// Read-only, local files of the Claude Code install that ran the agent; nothing is copied anywhere. If the layout is
// not there (another Claude Code version), the result is null and the check says "can't verify" instead of warning.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { skillFolderOf } = require('./agent-skills');

const SESSION_RE = /^[0-9a-f-]{8,64}$/i;
const MAX_FILE = 30 * 1024 * 1024; // skip giant transcripts
const configDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

/** <config>/projects/<any project>/<sessionId>/subagents, or null. */
function subagentsDir(sessionId) {
  if (!SESSION_RE.test(String(sessionId || ''))) return null;
  const root = path.join(configDir(), 'projects');
  let projects = [];
  try { projects = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return null; }
  for (const p of projects) {
    const dir = path.join(root, p.name, sessionId, 'subagents');
    try { if (fs.statSync(dir).isDirectory()) return dir; } catch { /* not this project */ }
  }
  return null;
}

/** Skill folders (lower case) read in one transcript file. */
function skillReadsIn(file) {
  const out = new Set();
  let text;
  try { if (fs.statSync(file).size > MAX_FILE) return out; text = fs.readFileSync(file, 'utf8'); } catch { return out; }
  for (const line of text.split('\n')) {
    if (!line.includes('SKILL.md') && !line.includes('skill.md')) continue; // fast skip
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const content = Array.isArray(o?.message?.content) ? o.message.content : [];
    for (const b of content) {
      if (b?.type !== 'tool_use' || b.name !== 'Read') continue;
      const f = skillFolderOf(b.input?.file_path);
      if (f) out.add(f);
    }
  }
  return out;
}

/**
 * For the Task call ids of one agent session → Map(callId → Set(skill folders read)), only for calls whose transcript
 * was found. null when the session has no transcripts folder at all.
 */
function skillReadsByCall(sessionId, callIds) {
  const dir = subagentsDir(sessionId);
  if (!dir) return null;
  const want = new Set(callIds || []);
  const out = new Map();
  let entries = [];
  try { entries = fs.readdirSync(dir).filter((n) => /^agent-[\w-]{1,80}\.meta\.json$/.test(n)); } catch { return out; }
  for (const metaName of entries.slice(0, 200)) {
    let meta;
    try { meta = JSON.parse(fs.readFileSync(path.join(dir, metaName), 'utf8')); } catch { continue; }
    const id = String(meta?.toolUseId || '');
    if (!want.has(id)) continue;
    const reads = skillReadsIn(path.join(dir, metaName.replace(/\.meta\.json$/, '.jsonl')));
    const cur = out.get(id) || new Set();
    for (const f of reads) cur.add(f);
    out.set(id, cur);
  }
  return out;
}

module.exports = { skillReadsByCall, subagentsDir };
