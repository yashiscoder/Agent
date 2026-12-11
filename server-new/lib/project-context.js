// Project context for chats: a short summary taken from the project's real context files
// (ai-instructions/project-context/*.md, written by /ai-context-update), added to the prompt so Claude does not spend
// turns opening them. Nothing is generated here: the text is the files' own text, trimmed.

const fs = require('node:fs');
const path = require('node:path');

const DIR = 'ai-instructions/project-context';
const HUB = 'CODEBASE_CONTEXT.md';
const MAX = 3500; // characters of the hub file in the prompt
const OTHERS = {
  'ARCHITECTURE.md': 'design patterns, components, auth, integrations',
  'DEVELOPMENT.md': 'coding standards, naming, change recipes, testing',
  'CONFIGURATION.md': 'config keys, env vars, feature flags',
  'DATABASE.md': 'data stores, schema, entities, API and message contracts',
  'OPERATIONS.md': 'CI/CD, deployment, monitoring, security',
  'WORKFLOW.md': 'branches, PRs, commits, releases',
  'ENTRY_POINTS.md': 'run, build, test and verification commands',
};
// Sections of the hub worth putting first, when the file has them.
const PREFERRED = [/AI Quick Reference/i, /Project Overview/i, /Pitfalls|Gotchas/i, /Domain Glossary/i];

const cache = new Map(); // repo → { stamp, text }

function sections(md) {
  const out = [];
  const re = /^##\s+(.+)$/gm;
  let m, last = null;
  while ((m = re.exec(md))) {
    if (last) out.push({ title: last.title, body: md.slice(last.start, m.index).trim() });
    last = { title: m[1].trim(), start: m.index };
  }
  if (last) out.push({ title: last.title, body: md.slice(last.start).trim() });
  return out;
}

/** The summary block, or '' when the project has no populated context. */
function summary(repo) {
  if (!repo) return '';
  const dir = path.join(repo, DIR);
  const hub = path.join(dir, HUB);
  let st;
  try { st = fs.statSync(hub); } catch { return ''; }
  const others = Object.keys(OTHERS).filter((f) => fs.existsSync(path.join(dir, f)));
  const stamp = `${st.mtimeMs}:${st.size}:${others.join(',')}`;
  const hit = cache.get(repo);
  if (hit && hit.stamp === stamp) return hit.text;
  let md = '';
  try { md = fs.readFileSync(hub, 'utf8').replace(/\r\n/g, '\n'); } catch { return ''; }
  if (!/\*\*Status\*\*:\s*Active\b/.test(md.slice(0, 1500))) { cache.set(repo, { stamp, text: '' }); return ''; } // still a template
  const secs = sections(md);
  const ordered = [...PREFERRED.flatMap((re) => secs.filter((s) => re.test(s.title))), ...secs];
  const seen = new Set();
  let body = '';
  for (const s of ordered) {
    if (seen.has(s.title)) continue;
    seen.add(s.title);
    if (body.length + s.body.length + 2 > MAX) {
      if (!body) body = `${s.body.slice(0, MAX)} …`;
      break;
    }
    body += `${s.body}\n\n`;
  }
  const verified = (md.match(/\*\*Verified at commit\*\*:\s*(\S+)/) || [])[1] || '';
  const text = [
    `## Project context (from ${DIR}/${HUB}${verified ? `, verified at commit ${verified}` : ''})`,
    'This is the current text of the project\'s context file, already loaded for you: do not open it again. If the code contradicts it, trust the code and say so.',
    '', body.trim(),
    others.length ? `\nMore context, read only the file you need: ${others.map((f) => `${DIR}/${f} (${OTHERS[f]})`).join('; ')}.` : '',
  ].join('\n');
  cache.set(repo, { stamp, text });
  return text;
}

module.exports = { summary };
