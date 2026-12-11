// Tester screenshots. When a chat has screenshots on (or "auto" and the project is an app with a UI), the Tester is
// asked to save screenshots of what it verified into <repo>/.cc-screenshots/<chat>-<stage>/. When it finishes, the
// server checks every file (real PNG/JPEG/WEBP, size limit), moves it to runs/shots/<chat>/ (out of the repo) and
// shows it in the chat's Overview and Report.

const fs = require('node:fs');
const path = require('node:path');

const SHOTS_ROOT = path.join(__dirname, '..', 'runs', 'shots');
const REPO_DIR = '.cc-screenshots';
const LIMITS = { files: 12, bytes: 5 * 1024 * 1024 };
const FILE_RE = /^[\w][\w.-]{0,120}$/;
const ANNOTATE = path.join(__dirname, '..', 'tools', 'annotate.js').split(path.sep).join('/');
/** Claude Code allow rule for the marking tool (null when its path cannot be used in a rule). */
const annotateRule = () => (/^[A-Za-z0-9:/._-]+$/.test(ANNOTATE) ? `Bash(node ${ANNOTATE}:*)` : null);
const UI_TYPES = ['Web app', 'Full-stack app', 'Mobile app', 'Desktop app', 'Plugin / extension'];

/** Whether screenshots make sense for a project, from its setup (app type / frontend technologies). */
function decide(mode, project) {
  const m = ['on', 'off', 'auto'].includes(mode) ? mode : 'auto';
  const tech = project?.setup?.tech || [];
  const front = tech.filter((t) => /frontend|mobile/i.test(t.category || '')).map((t) => t.name);
  const type = project?.setup?.profile?.appType || '';
  if (m === 'off') return { mode: m, on: false, why: 'switched off for this chat' };
  if (m === 'on') return { mode: m, on: true, why: 'switched on for this chat', ui: front, appType: type };
  if (UI_TYPES.includes(type) || front.length) return { mode: m, on: true, why: `${type || 'the project'} has a UI${front.length ? ` (${front.slice(0, 3).join(', ')})` : ''}`, ui: front, appType: type };
  return { mode: m, on: false, why: tech.length || type ? 'no user interface found in the tech stack' : 'the tech stack is unknown (run project setup)' };
}

const stageDir = (cwd, runId, stageId) => path.join(cwd, REPO_DIR, `${runId}-${stageId}`);

/** Create the folder and keep it out of git (.git/info/exclude), best effort. */
function prepare(cwd, runId, stageId) {
  const dir = stageDir(cwd, runId, stageId);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const gitDir = path.join(cwd, '.git');
    if (fs.statSync(gitDir).isDirectory()) {
      const ex = path.join(gitDir, 'info', 'exclude');
      fs.mkdirSync(path.dirname(ex), { recursive: true });
      const cur = fs.existsSync(ex) ? fs.readFileSync(ex, 'utf8') : '';
      if (!cur.split(/\r?\n/).includes(`${REPO_DIR}/`)) fs.appendFileSync(ex, `${cur && !cur.endsWith('\n') ? '\n' : ''}${REPO_DIR}/\n`);
    }
  } catch { /* not a git repo: nothing to exclude */ }
  return dir;
}

/** The prompt block for the Tester. */
function promptBlock(dir, info) {
  return ['## Screenshots (requested)',
    `This project has a user interface${info.appType ? ` (${info.appType})` : ''}${info.ui?.length ? ` built with ${info.ui.join(', ')}` : ''}. After testing, take screenshots of the screens and states you verified (the changed screens, and any failure you found).`,
    'Use what the project already has: its Playwright / Cypress / WebdriverIO setup, or Playwright via npx (`npx playwright screenshot --full-page <url> <file>`) against the dev server when you are allowed to start it. For a mobile or desktop app use its own test tooling.',
    `Save PNG files into this folder: ${dir}`,
    'Name them 01-what-it-shows.png, 02-…; at most 8. Use synthetic test data only: no real customer data, credentials or personal data may be visible.',
    `Mark EVERY screenshot, also when the test passed, so an end user sees what it proves: keep the original AND make a marked copy named <same name>-marked.png. GREEN box = what you verified, with a short note (e.g. "Feedback tab shows 10 stars"); RED box = a defect, with a note saying what is wrong. Run: node ${ANNOTATE} --in <shot.png> --out <shot>-marked.png --ok x,y,width,height --note "what was verified" or --box x,y,width,height --note "what is wrong" (repeat; pixels of the image). Never alter the original; mark only what you really verified or saw fail.`,
    'In your Handoff JSON add "screenshots": [{"file": "01-feedback-tab.png", "test_case": "TC-001", "result": "PASSED" or "FAILED" or "BLOCKED", "caption": "one plain sentence for the end user: what the screen shows and what it proves"}]. The server puts a header with the work item, test case, result and caption on every image it attaches to the ticket.',
    'In your report, list each file name with one line saying what it shows. If you cannot take screenshots (the app cannot run here, a tool is missing or not allowed), say why in one line; that is not a test failure.'].join('\n');
}

const kindOf = (buf) => (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG' ? 'png'
  : buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff ? 'jpg'
    : buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP' ? 'webp' : null);

/** Move the Tester's screenshots out of the repo into runs/shots/<chat>/. Returns [{ file, caption, bytes }]. */
function collect(cwd, runId, stageId, resultText) {
  const dir = stageDir(cwd, runId, stageId);
  const out = [];
  let names = [];
  try { names = fs.readdirSync(dir).sort(); } catch { return out; }
  const dest = path.join(SHOTS_ROOT, runId);
  for (const name of names) {
    if (out.length >= LIMITS.files) break;
    const src = path.join(dir, name);
    try {
      const st = fs.lstatSync(src);
      if (!st.isFile() || st.isSymbolicLink() || st.size > LIMITS.bytes || st.size < 8) continue;
      const buf = fs.readFileSync(src);
      const kind = kindOf(buf);
      if (!kind) continue;
      const base = name.replace(/\.[^.]+$/, '').replace(/[^\w.-]+/g, '-').slice(0, 80) || 'shot';
      const file = `${stageId}-${base}.${kind}`;
      fs.mkdirSync(dest, { recursive: true });
      fs.writeFileSync(path.join(dest, file), buf);
      const line = String(resultText || '').split('\n').find((l) => l.includes(name) || l.includes(base));
      const caption = (line || '').replace(name, '').replace(/[`*_|]/g, '').replace(/^[\s\-:•\d.)]+/, '').replace(/^[\s:–-]+/, '').trim().slice(0, 160);
      out.push({ file, caption: caption || base.replace(/^\d+-/, '').replace(/[-_]+/g, ' '), bytes: buf.length });
    } catch { /* skip that file */ }
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    const parent = path.join(cwd, REPO_DIR);
    if (!fs.readdirSync(parent).length) fs.rmSync(parent, { recursive: true, force: true });
  } catch { /* leave it */ }
  return out;
}

/** Path of one saved screenshot of a chat, or null (name checked: no path tricks). */
function fileOf(runId, file) {
  if (!FILE_RE.test(String(file)) || !/^[\w-]+$/.test(String(runId))) return null;
  const p = path.join(SHOTS_ROOT, runId, file);
  return fs.existsSync(p) ? p : null;
}
const removeRun = (runId) => { if (/^[\w-]+$/.test(String(runId))) fs.rmSync(path.join(SHOTS_ROOT, runId), { recursive: true, force: true }); };

module.exports = { annotateRule, ANNOTATE, decide, prepare, promptBlock, collect, fileOf, removeRun, REPO_DIR, LIMITS };
