// Setup flow: which steps project setup runs, chosen per project (or the global default in Settings).
//
// Default (v2, fast): Installer (skipped when the framework version is already installed) → ONE Claude session that runs the
// framework's own /ai-context-update command as it is (Auto: incremental since the last audited commit). When the commit is
// the same as the last audit and the context files are fine, no Claude session starts at all.
// The older team layout (scouts, parallel writers, checker) is still available by turning those steps on.
//
// The context is written by the framework's own /ai-context-update skill, split into chunks: each Context Writer runs
// the skill for the files it owns (the skill itself says to audit files in parallel, one group per sub-agent), and the
// Context Checker runs the skill's cross-file steps once at the end (consistency, baseline, telemetry, report).
// The server then checks the result strictly (validateContext / validateBaseline): a file that breaks the schema
// fails its writer, so "Retry" re-runs only that writer with the problems listed.

const fs = require('node:fs');
const path = require('node:path');

const SCOUT_IDS = ['scout_stack', 'scout_data', 'scout_build', 'scout_arch'];
const CONTEXT_FILES = ['CODEBASE_CONTEXT.md', 'ENTRY_POINTS.md', 'ARCHITECTURE.md', 'WORKFLOW.md',
  'DEVELOPMENT.md', 'CONFIGURATION.md', 'DATABASE.md', 'OPERATIONS.md'];
const CHUNKS = [1, 2, 4, 8];
const CONTEXT_DIR = 'ai-instructions/project-context';
const BASELINE = `${CONTEXT_DIR}/.context-audit.json`;
const SKILL = '.claude/skills/ai-context-update/SKILL.md';

const VERSION = 2; // stored options without this version are from before the fast flow and are replaced by DEFAULTS
const MODEL_RE = /^[A-Za-z0-9._:\[\]-]{0,64}$/; // passed on a command line, so keep it strict

const DEFAULTS = Object.freeze({
  v: VERSION,
  installer: true, // copy / update the framework files (skipped when this framework version is already installed)
  scouts: [], // read-only scouts that analyse the repo (tech stack badges, profile); none by default: the skill does the reading
  writeContext: false, // AGENTOVIX .NET: no /ai-context-update; the kit's project-context + db-mapper agents write docs/project-context (workflow "KD-BuildProjectContext")
  chunks: 1, // 1 = ONE session runs the whole skill as it is; 2/4/8 = parallel Context Writers (8 files split between them)
  contextMode: 'auto', // 'auto' = the skill decides (Incremental when a usable baseline exists); 'full' = Full Audit every time
  approveBeforeWrite: false, // pause for "Continue" after the scan, before anything is written
  finalCheck: false, // Context Checker after parallel writers: cross-file consistency + baseline + telemetry + report
  skipUnchanged: true, // no Claude session when HEAD is the last audited commit and the context files pass the checks
  contextModel: 'sonnet', // model for the context run ('' = the project's model)
});

/** One session runs the whole skill (Steps 0-5) when there is one chunk and no separate checker. */
const isSolo = (o) => Number(o?.chunks) === 1 && !o?.finalCheck;

/** Validate options from the browser (missing keys keep `base`). Throws 400 on a bad value. */
function normalize(body, base = DEFAULTS) {
  const b = body && typeof body === 'object' ? body : {};
  const out = { ...DEFAULTS, ...base, v: VERSION };
  for (const k of ['installer', 'writeContext', 'approveBeforeWrite', 'finalCheck', 'skipUnchanged']) if (typeof b[k] === 'boolean') out[k] = b[k];
  if (b.contextModel !== undefined) {
    const m = String(b.contextModel || '').trim();
    if (!MODEL_RE.test(m)) throw Object.assign(new Error('Context model: letters, digits and . _ : [ ] - only'), { status: 400 });
    out.contextModel = m;
  }
  if (Array.isArray(b.scouts)) out.scouts = SCOUT_IDS.filter((id) => b.scouts.includes(id));
  if (b.chunks !== undefined) {
    const n = Number(b.chunks);
    if (!CHUNKS.includes(n)) throw Object.assign(new Error(`Context writers must be one of ${CHUNKS.join(', ')}`), { status: 400 });
    out.chunks = n;
  }
  if (b.contextMode !== undefined) {
    if (!['full', 'auto'].includes(b.contextMode)) throw Object.assign(new Error('Context mode must be "full" or "auto"'), { status: 400 });
    out.contextMode = b.contextMode;
  }
  // AGENTOVIX .NET: the claude-agents-kit has no /ai-context-update skill; the project-context and db-mapper agents write the context
  // (flow KD-BuildProjectContext). Options saved before (writeContext on) are overridden here.
  out.writeContext = false;
  if (!out.installer && !out.scouts.length && !out.writeContext) throw Object.assign(new Error('The setup flow has no steps: turn on at least one'), { status: 400 });
  if (!out.writeContext) { out.approveBeforeWrite = false; out.finalCheck = false; }
  return out;
}

/** The options a setup of this project uses: the project's own, else the global default. */
// A project's own options from before v2 are ignored (the project then uses the global default).
const effective = (project, globalDefaults) => {
  const own = project?.setupFlow?.v === VERSION ? project.setupFlow : {};
  const glob = globalDefaults?.v === VERSION ? globalDefaults : {};
  return normalize(own, normalize(glob));
};

/** The 8 files split into `chunks` groups; files that share facts stay together, no file has two writers. */
function contextGroups(chunks) {
  switch (Number(chunks)) {
    case 1: return [CONTEXT_FILES.slice()];
    case 2: return [CONTEXT_FILES.slice(0, 4), CONTEXT_FILES.slice(4)];
    case 8: return CONTEXT_FILES.map((f) => [f]);
    default: return [CONTEXT_FILES.slice(0, 2), CONTEXT_FILES.slice(2, 4), CONTEXT_FILES.slice(4, 6), CONTEXT_FILES.slice(6)];
  }
}

// Read-it-later placeholders the skill forbids (Step 3D) — anything readable in the repo must be written as a fact.
const BANNED = [/\bTBD\b/, /\(check [^)]*\)/i, /\(see source\)/i, /\(verify against source\)/i, /\bTODO: fill\b/i, /lorem ipsum/i];

/**
 * Strict check of context files after a writer: exists, schema header (Last Updated, Verified at commit, Status: Active),
 * real content, no forbidden placeholders, no secrets. Returns a list of problems (empty = fine).
 */
function validateContext(repo, files) {
  const problems = [];
  for (const f of files) {
    const rel = `${CONTEXT_DIR}/${f}`;
    let text;
    try { text = fs.readFileSync(path.join(repo, rel), 'utf8'); } catch { problems.push(`${rel}: missing`); continue; }
    const head = text.slice(0, 1500);
    if (!/\*\*Last Updated\*\*:\s*\d{4}-\d{2}-\d{2}/.test(head)) problems.push(`${rel}: header has no "**Last Updated**: YYYY-MM-DD"`);
    if (!/\*\*Verified at commit\*\*:\s*\S+/.test(head)) problems.push(`${rel}: header has no "**Verified at commit**"`);
    if (!/\*\*Status\*\*:\s*Active\b/.test(head)) problems.push(`${rel}: header is not "**Status**: Active" (still a template?)`);
    const body = text.replace(/^[\s\S]*?\*\*Status\*\*:[^\n]*\n/, '');
    if ((body.match(/^#{2,3} /gm) || []).length < 2) problems.push(`${rel}: has fewer than 2 sections: write every section context-schema.md lists`);
    if (body.replace(/\s+/g, ' ').length < 400) problems.push(`${rel}: almost empty`);
    for (const re of BANNED) {
      const m = re.exec(body);
      if (m) problems.push(`${rel}: forbidden placeholder "${m[0]}": read the code and write the fact, or use the schema's "N/A — <reason>" line`);
    }
    if (/\b(sk-[\w-]{20,}|gh[pousr]_[\w]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/.test(text)) problems.push(`${rel}: contains what looks like a secret: remove it`);
  }
  return problems;
}

/** The baseline the Context Checker must write (skill Step 5). Returns problems (empty = fine). */
function validateBaseline(repo, commit) {
  let j;
  try { j = JSON.parse(fs.readFileSync(path.join(repo, BASELINE), 'utf8')); } catch (e) { return [`${BASELINE}: ${e.code === 'ENOENT' ? 'missing' : 'not valid JSON'}`]; }
  const problems = [];
  if (!j?.last_run?.commit) problems.push(`${BASELINE}: no last_run.commit`);
  else if (commit && commit !== 'none' && !String(j.last_run.commit).startsWith(commit.slice(0, 7)) && !commit.startsWith(String(j.last_run.commit).slice(0, 7))) {
    problems.push(`${BASELINE}: last_run.commit is ${j.last_run.commit}, expected the pre-edit HEAD ${commit}`);
  }
  if (!j?.policy) problems.push(`${BASELINE}: no policy`);
  if (!Array.isArray(j?.open_conflicts)) problems.push(`${BASELINE}: open_conflicts must be a list`);
  return problems;
}

// Paths that are AI tooling, not the product: a change there never makes the project context stale.
const AI_PATHS = ['ai-instructions/', '.claude/', '.agents/', '.github/skills/', '.github/prompts/', '.github/instructions/',
  '.github/copilot-instructions.md', 'AGENTS.md', 'CLAUDE.md', '.telemetry/', '.token-usage/', '.plan/', '.ba-artifact/',
  '.tech-design/', '.manual-test/', '.code-review/', '.ui-prototype/', '.ai-backup/'];
const isAiPath = (p) => AI_PATHS.some((a) => p === a || p.startsWith(a));

/** The commit the last /ai-context-update run recorded in the baseline ('' when there is none). */
function baselineCommit(repo) {
  try { return String(JSON.parse(fs.readFileSync(path.join(repo, BASELINE), 'utf8'))?.last_run?.commit || ''); } catch { return ''; }
}

/** Paths changed while the writers ran that are outside what setup may write (git status, before vs after). */
function outsideChanges(before, after) {
  const allowed = (p) => p.startsWith(`${CONTEXT_DIR}/`) || p.startsWith('.telemetry/') || p.startsWith('.ai-backup/');
  return [...after].filter((p) => !before.has(p) && !allowed(p));
}

module.exports = { VERSION, isSolo, isAiPath, baselineCommit, DEFAULTS, SCOUT_IDS, CONTEXT_FILES, CHUNKS, CONTEXT_DIR, BASELINE, SKILL, normalize, effective, contextGroups, validateContext, validateBaseline, outsideChanges };
