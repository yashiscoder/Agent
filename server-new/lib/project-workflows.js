// Workflows live in the project they belong to: <repo>/.claude/workflows/<name>.json (one file per workflow, the graph
// as the workflow editor saved it). Nothing is shared between projects. The files contain no secrets (checked on save):
// connections and tokens stay in the server's encrypted settings. They can be committed with the project.
const fs = require('node:fs');
const path = require('node:path');
const { assertNoSecrets } = require('./secret-scan');

const dirOf = (repo) => path.join(repo, '.claude', 'workflows');
const FILE_RE = /^[a-z0-9][a-z0-9-]{0,60}\.json$/;
const slug = (name) => String(name || 'workflow').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'workflow';

/** The workflows saved in a project ([{ ...workflow, file }]); unreadable files are skipped with a warning. */
function read(repo) {
  let files = [];
  try { files = fs.readdirSync(dirOf(repo)).filter((f) => FILE_RE.test(f)); } catch { return []; }
  const out = [];
  for (const f of files.sort()) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dirOf(repo), f), 'utf8'));
      if (j && typeof j === 'object' && j.id && j.name) out.push({ ...j, file: `.claude/workflows/${f}` });
    } catch (e) { console.warn(`Skipped ${path.join(dirOf(repo), f)}: ${e.message}`); }
  }
  return out;
}

const fileFor = (repo, id) => {
  try { return fs.readdirSync(dirOf(repo)).filter((f) => FILE_RE.test(f)).find((f) => { try { return JSON.parse(fs.readFileSync(path.join(dirOf(repo), f), 'utf8')).id === id; } catch { return false; } }) || null; } catch { return null; }
};

/** Write one workflow (atomic). The file is named after the workflow; a rename moves the file. */
function write(repo, wf) {
  const dir = dirOf(repo);
  fs.mkdirSync(dir, { recursive: true });
  const { file: _f, projectId: _p, ...data } = wf;
  const text = `${JSON.stringify({ version: 2, ...data }, null, 2)}\n`;
  assertNoSecrets(text, `The workflow "${wf.name}"`);
  const old = fileFor(repo, wf.id);
  let name = `${slug(wf.name)}.json`;
  if (name !== old && fs.existsSync(path.join(dir, name))) name = `${slug(wf.name)}-${String(wf.id).replace(/[^a-z0-9]/gi, '').slice(-6).toLowerCase()}.json`;
  const tmp = path.join(dir, `.${name}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, path.join(dir, name));
  if (old && old !== name) { try { fs.unlinkSync(path.join(dir, old)); } catch { /* gone */ } }
  return `.claude/workflows/${name}`;
}

function remove(repo, id) {
  const f = fileFor(repo, id);
  if (f) fs.unlinkSync(path.join(dirOf(repo), f));
}

module.exports = { read, write, remove, dirOf };
