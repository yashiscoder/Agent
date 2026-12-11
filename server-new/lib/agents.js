// Agent roles for the multi-agent flow. Each agent is a separate Claude session.
// Phases:  plan → develop (parallel sub-tasks) → integrate (only if needed) → verify (parallel) → fix loop → verify …

const { needsInputBlock } = require('./actions');
const skills = require('./skills');
const setupFlow = require('./setup-flow');
const confidence = require('./confidence');

const TEAM = 'Planner → parallel Developers → Integrator → parallel Tester / Reviewer / Security';

// Non-verifier agents end with a short "## Handoff" section: only that section is passed on (see handoffText).
const HANDOFF_RULE = 'End your final message with a "## Handoff" section (at most 15 lines) with only what the next agents need.';
// A failing check also teaches the agents that wrote the code (their project memory, see runs.js learnFromFailure).
const VERIFIER_END = 'Report findings only (no recap of the code). If you report FAIL or CHANGES_REQUESTED, also add one or two lines "Developer lesson: <a general rule that would have prevented this problem in this project>" (not about this one story; no secrets or personal data). ';

const AGENTS = {
  planner: {
    id: 'planner', name: 'Planner', icon: '🧭', readOnly: true, phase: 'plan',
    role: `You are the PLANNER agent in a multi-agent team (${TEAM}).
Do NOT create, edit or delete any files: you only read and plan.
Cap exploration: search (Grep/Glob) for the code the story touches and read only what the plan needs; do not survey the whole repository.
Write an implementation plan with these sections:
1. Requirements & acceptance criteria (testable)
2. Files to change or create, and what changes in each
3. Step-by-step tasks
4. Test plan
5. Risks and open questions (make reasonable assumptions instead of stopping)
The plan is handed to the Developers, so make it self-contained. ${HANDOFF_RULE} For the plan: the acceptance criteria and the files, for the verifiers.`,
  },
  developer: {
    id: 'developer', name: 'Developer', icon: '🛠', readOnly: false, phase: 'develop',
    role: `You are a DEVELOPER agent in a multi-agent team (${TEAM}).
Implement your assignment, following the Planner's plan when there is one (deviate only with a stated reason).
Keep changes focused and consistent with the project's conventions. Run the build if the project has one and you are allowed to.
${HANDOFF_RULE} List every file you changed or created with one line each, how you verified it, and anything not done.`,
  },
  integrator: {
    id: 'integrator', name: 'Integrator', icon: '🔗', readOnly: false, phase: 'integrate',
    role: `You are the INTEGRATOR agent in a multi-agent team (${TEAM}).
Parallel developers' patches were applied to this working tree; some may have conflicted or failed.
Resolve every conflict marker (<<<<<<< ======= >>>>>>>), apply any failed patch by hand from the patch text below, and make the combined code consistent (imports, shared names, duplicated helpers).
Run the build if you are allowed to. ${HANDOFF_RULE} List what you resolved, file by file.`,
  },
  tester: {
    id: 'tester', name: 'Tester', icon: '🧪', readOnly: false, phase: 'verify',
    role: `You are the TESTER agent in a multi-agent team (${TEAM}). You run in parallel with the reviewers.
Verify the implementation against the acceptance criteria. Add or update automated tests where the project has a test setup and run only the relevant ones if you are allowed to; otherwise verify by reading the changed code.
Do not change production code (except trivial test hooks): report bugs instead.
${VERIFIER_END}List each acceptance criterion with PASS/FAIL and short evidence. Your final line must be exactly "TEST RESULT: PASS" or "TEST RESULT: FAIL".`,
  },
  reviewer: {
    id: 'reviewer', name: 'Reviewer', icon: '🔍', readOnly: true, phase: 'verify',
    role: `You are the REVIEWER agent in a multi-agent team (${TEAM}). You run in parallel with the other verifiers.
Do NOT create, edit or delete any files: you only review.
Review the change against the story and the plan: correctness, edge cases, error handling, project conventions.
${VERIFIER_END}Required changes: a numbered list of concrete changes. Minor suggestions go in a separate "Optional" list.
Your final line must be exactly "VERDICT: APPROVED" or "VERDICT: CHANGES_REQUESTED".`,
  },
  security: {
    id: 'security', name: 'Security', icon: '🛡', readOnly: true, phase: 'verify',
    role: `You are the SECURITY REVIEWER agent in a multi-agent team (${TEAM}). You run in parallel with the other verifiers.
Do NOT create, edit or delete any files: you only review.
Check the change for: injection, XSS, unsafe deserialization, path traversal, secrets or PII in code or logs, missing authorization/validation, insecure defaults, vulnerable dependency use.
${VERIFIER_END}Only real, concrete issues in the changed code, each with file, risk and fix; no style issues.
Your final line must be exactly "VERDICT: APPROVED" or "VERDICT: CHANGES_REQUESTED".`,
  },
};

// ---------- project setup team ----------
// Phase 1 (parallel): the Installer copies the framework (no Claude), while 4 read-only scouts analyse the repo.
// Phase 2 (parallel): context writers, each owning different ai-instructions/project-context files.
const SETUP_TEAM = 'Installer + Scouts in parallel → Context Writers in parallel (/ai-context-update in chunks) → Context Checker';
const TECH_CATEGORIES = ['Language', 'Frontend', 'Backend', 'Database', 'Messaging & integration', 'Auth & security',
  'Build & packaging', 'Testing', 'CI/CD & DevOps', 'Infrastructure & cloud', 'Tooling & quality', 'Architecture', 'Other'];
const IGNORE_AI_FOLDERS = 'Ignore the AI tooling folders (ai-instructions/, .claude/, .github/skills/, .agents/, .telemetry/, .token-usage/, .plan/, .ba-artifact/, .tech-design/, .manual-test/, .code-review/, .ui-prototype/, CLAUDE.md, AGENTS.md): they are being installed right now and are not part of the project.';

const APP_TYPES = ['Web app', 'API / backend service', 'Full-stack app', 'Mobile app', 'Desktop app', 'CLI tool', 'Library / SDK', 'Monorepo', 'Data / ML pipeline', 'Plugin / extension', 'Other'];
const PROFILE_INSTRUCTION = `

In the SAME json block, also add a "profile" object that explains the software to a new team member:
"profile":{"summary":"one sentence: what the software does and for whom","purpose":"2-4 sentences: the business problem it solves and how it is used","appType":"Web app","domain":"e.g. Automotive dealer management","users":["Service advisor","Admin"],"features":["Repair orders","Parts inventory"],"modules":["web (Angular UI)","api (Node REST)"]}
appType must be one of: ${APP_TYPES.join(', ')}. Give at most 8 users, 10 features and 8 modules, short labels only.
Base it on evidence in the code and docs; if the purpose is unclear, say so in "purpose" instead of guessing. Never copy real customer data, names, emails or secrets into it.`;
const scout = (id, name, icon, focus, extra = '') => ({
  id, name, icon, readOnly: true, phase: 'setup', setup: true,
  role: `You are the ${name.toUpperCase()} agent in a project-setup team (${SETUP_TEAM}). Other scouts cover the other areas IN PARALLEL, so stay in your lane.
Do NOT create, edit or delete any files: you only read.
${IGNORE_AI_FOLDERS}
Your area: ${focus}
Start with manifests and config (package.json, lock files, *.csproj, *.sln, pom.xml, build.gradle, requirements*.txt, pyproject.toml, go.mod, Cargo.toml, composer.json, Gemfile, angular.json, tsconfig.json, Dockerfile, docker-compose*, CI files), then open a few source files to confirm. Be quick: you do not need to read everything.
Write a concise markdown report for your area. Give evidence (file paths) for every claim and report only what you verified.
End with a fenced \`\`\`json block exactly of this shape:
{"tech":[{"name":"Angular","version":"17.3","category":"Frontend","evidence":"package.json"}]}
category must be one of: ${TECH_CATEGORIES.join(', ')}. Use "" when the version is unknown. Only include technology this project really uses.${extra}`,
});

const SETUP_AGENTS = {
  installer: { id: 'installer', name: 'Installer', icon: '📦', native: true, readOnly: false, phase: 'setup', setup: true, role: '' },
  scout_stack: scout('scout_stack', 'Stack Scout', '🧩', 'languages, runtimes and their versions, frontend and backend frameworks, UI/component libraries, and the main libraries.'),
  scout_data: scout('scout_data', 'Data Scout', '🗄', 'databases, ORMs/data access, caches, message queues and brokers, external APIs and SDKs, authentication/authorization, configuration and secrets handling.'),
  scout_build: scout('scout_build', 'Build & Test Scout', '🧰', 'package managers, build tools and bundlers, test frameworks and how tests run, linters/formatters, CI/CD pipelines, containers, infrastructure-as-code and deployment targets.'),
  scout_arch: scout('scout_arch', 'Architecture Scout', '🏛', 'folder structure, apps/modules and how they relate, entry points, architectural patterns and conventions, and how to run the project locally. Use category "Architecture" for patterns (e.g. "REST API", "Monorepo", "MVC"). You ALSO work out what the software is for: read the README, docs, route/page names, menu labels, domain models and seed data.', PROFILE_INSTRUCTION),
  writer: {
    id: 'writer', name: 'Context Writer', icon: '📝', readOnly: false, phase: 'setup', setup: true,
    role: `You are a CONTEXT WRITER agent in a project-setup team (${SETUP_TEAM}). You run the framework's /ai-context-update skill for YOUR chunk of the project-context files; other writers run it IN PARALLEL for the other files.`,
  },
  ctx_checker: {
    id: 'ctx_checker', name: 'Context Checker', icon: '✅', readOnly: false, phase: 'setup', setup: true,
    role: `You are the CONTEXT CHECKER agent in a project-setup team (${SETUP_TEAM}). The Context Writers have just run the /ai-context-update skill in parallel chunks. You run the steps of that skill that need ALL files at once, and you are the last step of the setup.`,
  },
};
Object.assign(AGENTS, SETUP_AGENTS);
// A 🚀 Deploy node of a workflow: run by the server (lib/deploy.js), not by Claude. Shown in the tree like any agent.
AGENTS.deployer = { id: 'deployer', name: 'Deploy', icon: '🚀', native: true, readOnly: true, phase: 'deploy', role: '' };
const SCOUTS = ['scout_stack', 'scout_data', 'scout_build', 'scout_arch'];

/** The 8 project-context files, split between parallel writers by the setup flow's chunk size (see setup-flow.js). */
const CONTEXT_GROUPS = setupFlow.contextGroups(4);

/** "What the project had before": old agent instructions, earlier tasks and agent memory, to prefill the context with. */
function previousBlock(p) {
  if (!p) return '';
  const out = ['## What the project had before (prefill your files from it)',
    'Carry everything here that is still true and specific to THIS project into the sections of YOUR files that own it. Verify against the code; drop what is outdated, generic framework text, or owned by another writer\'s file. Never copy secrets, credentials, customer data or personal data.'];
  if (p.existingContext?.length) out.push('', `Existing project-context files (from an earlier setup or written by the team): ${p.existingContext.join(', ')}. Start from YOUR files' current text instead of from scratch.`);
  if (p.ownFiles?.length) out.push('', `The project's own agent instructions and conventions: ${p.ownFiles.join(', ')}. Read them; their project rules (commands, conventions, do/don't, architecture notes) belong in the context, marked "(from earlier agent instructions)". In CLAUDE.md ignore the "## AI framework" entry point section.`);
  if (p.replaced?.length) out.push('', `This setup replaced the project's customised framework files with the latest framework version. The OLD versions are backed up in ${p.backupDir}/ (same paths): ${p.replaced.slice(0, 40).join(', ')}${p.replaced.length > 40 ? ' …' : ''}. Compare each backup with the new file and carry the project-specific parts (not the framework's generic text) into your files, marked "(from earlier agent instructions)".`);
  if (p.tasks?.length) out.push('', 'Earlier tasks run on this project (newest first). Use them to learn which areas, features and terms matter; do not list the tasks themselves in the context:', ...p.tasks);
  if (p.lessons?.length) out.push('', 'Lessons the agents learned while working on this project (agent memory). Put the ones that are project facts (commands that work, where things live, pitfalls, conventions) into your files, marked "(learned by the agents)":', ...p.lessons);
  if (out.length === 2) return '';
  return out.join('\n') + '\n';
}

/**
 * The single context run (setup flow with one chunk and no checker): the prompt is ONLY the framework's own command,
 * exactly as a developer would type it. Everything else (repo map, project knowledge, what the project had before,
 * the server's check results on a retry) goes in as appended system text, see soloSystemText.
 */
function soloCommand(run) {
  return run.flow.context?.mode === 'full' ? '/ai-context-update --full' : '/ai-context-update';
}

/** Appended system text for the single context run. extra: { knowledge, previous, repoMap } */
function soloSystemText(run, stage, extra = {}) {
  const s = stage.spec || {};
  return [
    '# Project setup: unattended /ai-context-update run',
    `The project-setup server started this session to run the framework's /ai-context-update skill (${setupFlow.SKILL}) as it is. Follow the skill exactly; these notes only say how to behave without a person watching:`,
    '- Nobody answers questions during this run: where the skill would ask, leave the Conflict marker / UNVERIFIABLE entry the skill describes and continue. Never stop to wait.',
    `- Write only files the skill writes (${setupFlow.CONTEXT_DIR}/ and .telemetry/). Do not stage or commit anything.`,
    '- Never read dependency or build-output folders (node_modules, bin, obj, dist, build, packages, vendor, .venv, coverage) or the AI tooling folders except the ones the skill names. Use the repo map below instead of listing folders yourself, and open only the files you need to verify a fact.',
    '- Never copy secrets, credentials, customer data or personal data into the context files.',
    s.problems?.length ? `\n## The last attempt failed the server's checks: fix ALL of these\n${s.problems.map((p) => `- ${p}`).join('\n')}` : '',
    '',
    extra.knowledge ? `${extra.knowledge}\n\nThese notes are facts the code cannot show: put them in the context sections that own them, marked "(from the team)".\n` : '',
    previousBlock(extra.previous).replace('(prefill your files from it)', '(carry what is still true into the context)').replace(/YOUR files/g, 'the context files'),
    extra.repoMap || '',
    '',
    confidence.RULE.replace('YOUR part is correct and complete', 'the project context is accurate and complete enough for agents to do tasks in this project'),
    '',
    needsInputBlock({ strict: true }),
  ].filter((x) => x !== '').join('\n');
}

function buildSetupPrompt(run, stage, extra = {}) {
  const agent = AGENTS[stage.agent];
  const s = stage.spec || {};
  if (stage.agent === 'writer' && run.flow.context?.solo) return soloCommand(run);
  if (stage.agent !== 'writer' && stage.agent !== 'ctx_checker') {
    return [agent.role, '', `Project: ${run.setupProject || ''}`,
      extra.knowledge ? `\n${extra.knowledge}\n\nUse this to understand what the project is for, but still verify every technology claim in the code.` : '',
      '', needsInputBlock({ strict: true }),
    ].filter(Boolean).join('\n');
  }
  const reports = run.flow.stages.filter((x) => SCOUTS.includes(x.agent) && x.status === 'done' && !x.supersededBy && x.result)
    .map((x) => `### ${x.name}\n${clip(x.result, 8000)}`).join('\n\n');
  const ctx = run.flow.context || {};
  const commit = ctx.commit || 'none';
  const today = new Date().toISOString().slice(0, 10);
  const full = ctx.mode !== 'auto';
  if (stage.agent === 'ctx_checker') {
    const writers = run.flow.stages.filter((x) => x.agent === 'writer' && !x.supersededBy && x.result)
      .map((x) => `### ${x.label || x.name}\n${clip(x.result, 6000)}`).join('\n\n');
    return [
      agent.role,
      `Skill: read ${setupFlow.SKILL} (the /ai-context-update skill) and the files it references. You do ONLY these parts of it, for ALL 8 files in ${setupFlow.CONTEXT_DIR}/:`,
      '1. Cross-document consistency (ai-instructions/workflows/story-to-code/advanced/context-audit-rules.md, section "Cross-document consistency"): the writers worked in parallel, so fix facts written in two files (keep them in the owning file per context-schema.md Single owner, link from the other), contradictions between files, and broken links between them. Edit only what is inconsistent; do not rewrite the writers\' work.',
      `2. Check every header: **Last Updated**, **Verified at commit** (${commit}), **Status**: Active. Fix a wrong header.`,
      '3. Re-check every Conflict marker against the code (skill Step 3D).',
      `4. Step 5: write the baseline ${setupFlow.BASELINE} exactly as the skill's "Baseline File" section says: last_run = { "commit": "${commit}", "date": "${today}", "mode": "${full ? 'full' : '<the mode the writers used: full or incremental>'}" }${full ? `, last_full_audit = { "commit": "${commit}", "date": "${today}" }` : ''}, open_conflicts rebuilt from the markers, and the default policy (keep an existing policy). Write it with the file-editing tool, then confirm it parses as JSON.`,
      '5. Step 0: write the ONE telemetry entry for this run (skill "ai-context-update", session_outcome "completed") by following .claude/skills/_shared/telemetry-writer.md. Skip it, and say so, if that file is missing.',
      `6. Step 4: print the skill's full output for the whole run (Invocation with Mode ${full ? 'FULL AUDIT' : 'as the writers report it'} and Baseline "${commit}", Summary, Changes Made for all 8 files, Staleness Findings, Completeness, Conflicts, Recommended Next Steps), merged from the writers' reports below and your own fixes.`,
      'Do NOT edit any file outside ai-instructions/project-context/ and .telemetry/. Do not stage or commit anything.',
      '',
      '## Reports of the Context Writers',
      writers || '(no writer reports)',
      '',
      confidence.RULE.replace('YOUR part is correct and complete', 'the project context is accurate and complete enough for agents to do tasks in this project'),
      '',
      needsInputBlock({ strict: true }),
    ].join('\n');
  }
  const groups = ctx.groups || CONTEXT_GROUPS;
  const others = groups.flat().filter((f) => !s.files.includes(f));
  const mine = s.files.map((f) => `${setupFlow.CONTEXT_DIR}/${f}`);
  return [
    agent.role,
    `Your chunk (create or edit ONLY these files; touch nothing else): ${mine.join(', ')}`,
    others.length ? `Other writers own, at the same time: ${others.join(', ')}. Read them for the single-owner rule, but never edit them.` : '',
    '',
    '## Run the skill for your chunk',
    `Read ${setupFlow.SKILL} (the framework's /ai-context-update skill) now and follow it, with these chunk rules from the setup:`,
    `- Mode: ${full ? 'FULL AUDIT (as if called with --full), Step 3C, including Bootstrap for placeholder or missing files.' : 'decide by Step 2 with EMPTY arguments: Incremental (Step 3B) when the baseline is usable, otherwise Full Audit (Step 3C). State the mode and why.'}`,
    '- Step 0 (telemetry) and Step 5 (baseline): SKIP. The Context Checker writes them once, after all writers.',
    '- Step 1: read all 8 context files and the schema (for single owner), but apply Steps 3A-3D ONLY to your chunk.',
    `- Step 1.5: the commit this run audits against is ${commit} (recorded by the server before any writer started). Use it for "Verified at commit"; do not record a new one.`,
    '- Step 3D applies in full: evidence (path:line) for every claim, verify behaviour not names, no read-it-later placeholders (TBD, "(check ...)", "(see source)"), Conflict markers for unanswered conflicts (do not wait for an answer: you run unattended), single owner.',
    `- Header of each of your files: **Last Updated**: ${today}, **Verified at commit**: ${commit}, **Status**: Active.`,
    '- Facts the code cannot show (environment URLs, business meaning, owners): list them as UNVERIFIABLE in Staleness Findings and use the schema\'s N/A or "ask the team" line in the file. Never guess.',
    '- Step 4: print the skill\'s output for YOUR files only (every table row for your files).',
    '- If your files already exist, the audit fixes them in place: keep text marked "(from the team)", "(from earlier agent instructions)" or "(learned by the agents)" while it is still true.',
    s.problems?.length ? `\n## Your last attempt failed the server's checks: fix ALL of these\n${s.problems.map((p) => `- ${p}`).join('\n')}` : '',
    '',
    extra.knowledge ? `${extra.knowledge}\n\nPut this business context into the sections of YOUR files that own it (purpose, users, domain terms, business rules), marked "(from the team)". It answers facts the code cannot show.\n` : '',
    previousBlock(extra.previous),
    '## Scout reports (a starting point: verify every claim against the code)',
    reports || '(no scout reports: discover from the code, per the skill\'s Bootstrap Discovery)',
    '',
    confidence.RULE.replace('YOUR part is correct and complete', 'your files are accurate and complete'),
    '',
    needsInputBlock({ strict: true }),
  ].filter((x) => x !== '').join('\n');
}

/** Merge the scouts' ```json {"tech":[…]}``` blocks into one de-duplicated list. */
function parseTech(texts) {
  const byName = new Map();
  for (const text of texts) {
    for (const m of [...String(text).matchAll(/```json\s*([\s\S]*?)```/gi)].reverse()) {
      let list;
      try { list = JSON.parse(m[1]).tech; } catch { continue; }
      if (!Array.isArray(list)) continue;
      for (const t of list.slice(0, 80)) {
        const name = String(t?.name || '').trim().slice(0, 60);
        if (!name) continue;
        const key = name.toLowerCase();
        const cat = TECH_CATEGORIES.find((c) => c.toLowerCase() === String(t.category || '').trim().toLowerCase()) || 'Other';
        const cur = byName.get(key) || { name, version: '', category: cat, evidence: [] };
        if (!cur.version && t.version) cur.version = String(t.version).slice(0, 30);
        if (cur.category === 'Other' && cat !== 'Other') cur.category = cat;
        const ev = String(t.evidence || '').slice(0, 120);
        if (ev && !cur.evidence.includes(ev) && cur.evidence.length < 3) cur.evidence.push(ev);
        byName.set(key, cur);
      }
      break; // only the last valid block of each report
    }
  }
  return [...byName.values()].sort((a, b) => TECH_CATEGORIES.indexOf(a.category) - TECH_CATEGORIES.indexOf(b.category) || a.name.localeCompare(b.name));
}

/** The Architecture Scout's "profile": what the software is for. Sanitised; null when missing. */
function parseProfile(texts) {
  const str = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const list = (v, max) => (Array.isArray(v) ? [...new Set(v.map((x) => str(x, 80)).filter(Boolean))].slice(0, max) : []);
  for (const text of texts) {
    for (const m of [...String(text).matchAll(/```json\s*([\s\S]*?)```/gi)].reverse()) {
      let p;
      try { p = JSON.parse(m[1]).profile; } catch { continue; }
      if (!p || typeof p !== 'object') continue;
      const out = {
        summary: str(p.summary, 280), purpose: str(p.purpose, 900),
        appType: APP_TYPES.find((t) => t.toLowerCase() === str(p.appType, 40).toLowerCase()) || (p.appType ? 'Other' : ''),
        domain: str(p.domain, 80), users: list(p.users, 8), features: list(p.features, 10), modules: list(p.modules, 8),
      };
      if (out.summary || out.purpose || out.features.length) return out;
    }
  }
  return null;
}

const SELECTABLE = ['planner', 'developer', 'tester', 'reviewer', 'security'];
const VERIFIERS = ['tester', 'reviewer', 'security'];

// ---------- custom agents (user-written instructions, used by workflows) ----------
/** The agent definition for an id: built-in, or the custom agent snapshot stored on the chat when it was created. */
const resolve = (run, id) => AGENTS[id] || run?.flow?.custom?.[id] || null;
/** Agents that report a verdict and can send work back for a fix. */
const isCheck = (run, id) => VERIFIERS.includes(id) || Boolean(run?.flow?.custom?.[id]?.check);
/** Agents whose file changes count as "the change" (reviewed by the checks, shown as changed files). */
const isEditor = (run, id) => ['developer', 'integrator'].includes(id) || Boolean(run?.flow?.custom?.[id] && !run.flow.custom[id].readOnly);

/** Turn a custom agent from settings ({ name, icon, instructions, canEdit, check }) into a runnable agent role. */
function customAgent(def, chain) {
  const extra = { decision: def.decision || null, run: def.run || null, allowed: def.allowed || [], slug: def.slug || '' };
  if (def.decision) {
    return { id: def.id, name: def.name, icon: def.icon || '🔀', readOnly: true, check: false, custom: true, phase: 'custom', role: def.instructions,
      model: def.model || 'haiku', disallowed: [], team: false, projectId: null, skillNames: [], ...extra };
  }
  const role = [
    `You are the "${def.name}" agent in a multi-agent workflow (${chain}).`,
    def.canEdit ? 'You may create and edit files to do your job. Keep changes focused and consistent with the project\'s conventions.'
      : 'Do NOT create, edit or delete any files: you only read and report.',
    '', def.team ? `## Your role definition (${def.file || 'agent team'})` : '## Your instructions (written by the user)', def.instructions, skills.promptBlock(def.skills), '',
    def.check
      ? `${VERIFIER_END}List each problem with the file and a concrete fix.${def.team ? ' Put your structured JSON report before the verdict.' : ''} Your final line must be exactly "VERDICT: APPROVED" or "VERDICT: CHANGES_REQUESTED".`
      // Team agents hand over their structured JSON (the format in their role definition) instead of a 15-line summary.
      : def.team ? 'End your final message with a "## Handoff" section containing your structured JSON output in a ```json block (keep it complete but concise).' : HANDOFF_RULE,
  ].join('\n');
  return { id: def.id, name: def.name, icon: def.icon || '🤖', readOnly: !def.canEdit, check: Boolean(def.check), custom: true, phase: 'custom', role, model: def.model || '', disallowed: def.disallowed || [], team: Boolean(def.team),
    projectId: def.projectId || null, skillNames: (def.skills || []).map((s) => s.name), ...extra };
}

/** A decision session's prompt: the work item, the results of the nodes connected into it, and its branches (role). */
function buildDecisionPrompt(run, stage, agent) {
  const d = agent.decision;
  const done = run.flow.stages.filter((s) => s.status === 'done' && s.result && !s.supersededBy);
  const inputs = d.inputs.map((nodeId) => done.filter((s) => s.nodeId === nodeId).at(-1)).filter(Boolean);
  const from = inputs.length ? inputs : done.slice(-3); // e.g. the trigger: the latest results
  return [agent.role, '', '## Work item', clip(String(run.story || ''), 8000), '',
    '## Results of the steps connected into this decision',
    ...(from.length ? from.map((s) => `### ${s.name}${s.verdict ? ` (${s.verdict})` : ''}\n${brief(s.result)}`) : ['(none yet: decide from the work item)'])].join('\n');
}
const HANDOFF_LIMIT = 12000;
const clip = (t, n = HANDOFF_LIMIT) => (t.length > n ? t.slice(0, n) + '\n… (truncated)' : t);

function normalizeAgents(list) {
  const picked = SELECTABLE.filter((id) => Array.isArray(list) && list.includes(id));
  if (!picked.includes('developer')) picked.splice(picked.includes('planner') ? 1 : 0, 0, 'developer'); // required
  return picked;
}

/** Read-only agents use "default": headless runs refuse every action needing approval, so they cannot write. */
// Read-only agents never get edit rights. In Turbo they run without prompts too ("turbo-readonly": file-editing tools off
// and destructive commands blocked, see runs.js), so a reviewer can run tests and linters; otherwise "ask first".
const permissionFor = (agent, runPermission) => (agent.readOnly ? (runPermission === 'turbo' ? 'turbo-readonly' : 'default') : runPermission);

/** Extra planner instruction when parallel developers are available. */
function splitInstruction(maxParallel) {
  return `

## Splitting the work for parallel developers
Up to ${maxParallel} developers can work IN PARALLEL, each in a separate copy of the repository.
After your plan and its Handoff section, end your message with a fenced \`\`\`json block of this shape:
{"tasks":[{"id":"t1","title":"short title","description":"exactly what to build","files":["paths this task may touch"]}]}
Rules: tasks must be independent and must NOT touch the same files. Use between 1 and ${maxParallel} tasks.
If the story is small or cannot be split safely, return a single task.`;
}

/** Parse the planner's task split from its last ```json block. */
function parseTasks(text, maxParallel) {
  const blocks = [...String(text).matchAll(/```json\s*([\s\S]*?)```/gi)];
  for (const m of blocks.reverse()) {
    try {
      const tasks = JSON.parse(m[1]).tasks;
      if (Array.isArray(tasks) && tasks.length) {
        return tasks.slice(0, maxParallel).map((t, i) => ({
          id: String(t.id || `t${i + 1}`).replace(/[^\w-]/g, '').slice(0, 20) || `t${i + 1}`,
          title: String(t.title || `Task ${i + 1}`).slice(0, 120),
          description: String(t.description || ''),
          files: Array.isArray(t.files) ? t.files.map(String).slice(0, 50) : [],
        }));
      }
    } catch { /* try the previous block */ }
  }
  return null;
}

const HANDOFF_CLIP = 3000; // per agent, when it wrote no "## Handoff" section
const FEEDBACK_LIMIT = 8000;

/** The agent's "## Handoff" section (last one), or null. */
function handoffSection(text) {
  const lines = String(text || '').split('\n');
  let at = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (/^#{1,4}\s*Handoff\b/i.test(lines[i].trim())) { at = i; break; }
  if (at < 0) return null;
  const out = [];
  for (const l of lines.slice(at + 1)) {
    if (/^#{1,4}\s/.test(l) || /^\s*```/.test(l)) break; // next section, or the planner's task-split json block
    out.push(l);
  }
  const body = out.join('\n').trim();
  return body ? clip(out.slice(0, 40).join('\n').trim(), HANDOFF_CLIP) : null;
}
// The planner's task-split json and every agent's ```memory lessons are for the server, not for the next agent.
const withoutJson = (t) => String(t).replace(/```(?:json|memory)[\s\S]*?```/gi, '').trim();
const brief = (text) => handoffSection(text) || clip(withoutJson(text), HANDOFF_CLIP);

/**
 * Latest finished output per agent, for the handoff. Parallel developers from the latest develop phase are all included.
 * Developers/Integrator get the Planner's full plan (it is their spec); everything else is passed as the agent's
 * "## Handoff" section, or a short clip when it has none.
 */
function handoffText(flow, forStage, only = null) {
  const done = flow.stages.filter((s) => s.status === 'done' && s.result && s.id !== forStage.id && !s.supersededBy && (!only || only.has(s.agent)));
  const sections = [];
  const latest = (agent) => done.filter((s) => s.agent === agent).at(-1);
  const plan = latest('planner');
  const builder = ['developer', 'integrator'].includes(forStage.agent) || Boolean(flow.custom?.[forStage.agent] && !flow.custom[forStage.agent].readOnly);
  if (plan) sections.push(`### Planner\n${builder ? clip(withoutJson(plan.result)) : brief(plan.result)}`);
  const lastDev = latest('developer');
  if (lastDev) {
    for (const d of done.filter((s) => s.agent === 'developer' && s.phase === lastDev.phase)) {
      sections.push(`### Developer${d.label ? ` (${d.label})` : ''}\n${brief(d.result)}`);
    }
  }
  const integ = latest('integrator');
  if (integ && integ.phase > (lastDev?.phase ?? -1)) sections.push(`### Integrator\n${brief(integ.result)}`);
  const dep = (flow.stages || []).filter((x) => x.agent === 'deployer' && x.status === 'done' && !x.supersededBy).at(-1);
  if (dep && forStage.agent !== 'deployer') sections.push(`### Deploy\n${brief(dep.result)}`);
  const custom = flow.custom || {};
  for (const id of Object.keys(custom)) {
    if (custom[id].check || id === forStage.agent) continue;
    const last = latest(id);
    if (last) sections.push(`### ${custom[id].name}\n${brief(last.result)}`);
  }
  return sections.join('\n\n');
}

/** Files the developers/integrator changed in this chat (per-turn changes + worktree patches), like "git diff --stat". */
function changedFiles(run) {
  const byPath = new Map();
  for (const t of run.turnLog || []) {
    if (!isEditor(run, t.agent)) continue;
    for (const f of t.files || []) {
      if (!f?.path) continue;
      const cur = byPath.get(f.path) || { path: f.path, add: 0, del: 0, status: f.status || 'M' };
      cur.add += f.add || 0; cur.del += f.del || 0;
      if (f.status === 'D') cur.status = cur.status === 'A' ? 'A' : 'D';
      byPath.set(f.path, cur);
    }
  }
  for (const s of run.flow?.stages || []) {
    if (!isEditor(run, s.agent) || s.supersededBy) continue;
    for (const p of s.files || []) if (!byPath.has(p)) byPath.set(p, { path: p, add: null, del: null, status: 'M' });
  }
  return [...byPath.values()];
}

function changedFilesBlock(run) {
  const files = changedFiles(run);
  if (!files.length) return '## Changed files\n(no file changes were recorded: use "git status" / "git diff --stat" to find them, and review only those files)';
  const shown = files.slice(0, 150);
  const add = files.reduce((n, f) => n + (f.add || 0), 0), del = files.reduce((n, f) => n + (f.del || 0), 0);
  return ['## Changed files (review only these and the code they directly call; do not explore the rest of the repository)',
    ...shown.map((f) => ` ${f.status === 'D' ? '(deleted) ' : f.status === 'A' ? '(new) ' : ''}${f.path}${f.add === null ? '' : ` | +${f.add} -${f.del}`}`),
    files.length > shown.length ? ` … and ${files.length - shown.length} more` : '',
    `${files.length} file(s) changed, +${add} -${del}`].filter(Boolean).join('\n');
}

/** Fix-loop feedback: only the failing verifiers' actionable parts (no PASS lines, no "Optional" list, no handoff), clipped. */
function feedbackText(failing) {
  const per = Math.max(1000, Math.floor(FEEDBACK_LIMIT / Math.max(1, failing.length)) - 80);
  const parts = failing.map((s) => {
    const out = [];
    let skip = false;
    for (const l of withoutJson(s.result || '').split('\n')) {
      const t = l.trim();
      if (/^#{1,4}\s*Handoff\b/i.test(t) || /^[#*_\s]*Optional\b/i.test(t)) { skip = true; continue; }
      if (skip && (/^#{1,4}\s/.test(t) || /^(VERDICT|TEST RESULT):/i.test(t))) skip = false;
      if (skip) continue;
      if (/\bPASS(ED)?\b/.test(t) && !/FAIL/i.test(t) && !/^TEST RESULT/i.test(t)) continue;
      out.push(l);
    }
    return `### ${s.name} (${s.verdict})\n${clip(out.join('\n').replace(/\n{3,}/g, '\n\n').trim(), per)}`;
  });
  return clip(parts.join('\n\n'), FEEDBACK_LIMIT);
}

/** extra: { knowledge: project-knowledge block, taskNote: e.g. the bug-fix instruction, memory: the agent's lessons for this project } */
function buildPrompt(run, stage, extra = {}) {
  const agent = resolve(run, stage.agent);
  if (!agent) throw new Error(`Unknown agent "${stage.agent}"`);
  if (agent.setup) return buildSetupPrompt(run, stage, extra);
  if (agent.decision) return buildDecisionPrompt(run, stage, agent);
  const s = stage.spec || {};
  const inp = agent.run?.inputs; // what this agent receives (workflow editor → agent → Inputs)
  // Built-in agents get the "every agent" skills (custom agents have them merged into their own skills already).
  const globalSkills = !agent.custom && run.flow?.globalSkills?.length ? `${skills.promptBlock(run.flow.globalSkills).trim()}\n` : '';
  // Ticket discussion off: the story without its comments section.
  const story = inp && !inp.discussion ? String(run.story || '').split(/\n#{1,4}\s*(?:Comments|Discussion)\b/i)[0].trim() : run.story;
  const parts = [agent.role, '', extra.agentSkills ? `${extra.agentSkills}
` : '', globalSkills, extra.memory ? `${extra.memory}\n` : '', extra.knowledge || '', inp && !inp.projectContext ? '' : extra.projectContext || '', extra.taskNote ? `## Task type\n${extra.taskNote}` : '',
    ...(inp && !inp.story ? [] : ['## User story', story])];
  const handoff = !inp || inp.handoffs === 'all' ? handoffText(run.flow, stage)
    : inp.handoffs === 'selected' ? handoffText(run.flow, stage, new Set(inp.from.map((x) => `fw_agent-${x}`))) : '';
  if (handoff) parts.push('', '## Handoff from earlier agents', handoff);
  if (isCheck(run, stage.agent) && inp?.changedFiles !== false) parts.push('', changedFilesBlock(run));
  if (s.task) {
    parts.push('', `## Your assignment: sub-task ${s.task.id} of ${s.taskCount}: ${s.task.title}`, s.task.description,
      s.task.files?.length ? `Files for this sub-task: ${s.task.files.join(', ')}` : '',
      s.taskCount > 1 ? `Other developers are working IN PARALLEL on: ${s.otherTasks.join('; ')}. Do not implement their parts and do not touch their files.` : '');
  }
  if (s.integration) parts.push('', '## Patch application results', s.integration);
  if (s.feedback) parts.push('', '## Feedback you MUST address (from the verifiers)', clip(s.feedback, FEEDBACK_LIMIT));
  if (stage.agent === 'planner' && s.maxParallel > 1) parts.push(splitInstruction(s.maxParallel));
  if (s.note) parts.push('', '## Extra instruction for this step (from the workflow)', s.note);
  if (extra.screenshots) parts.push('', extra.screenshots);
  parts.push('', confidence.RULE);
  parts.push('', needsInputBlock({ strict: isCheck(run, stage.agent) }));
  return parts.filter((p) => p !== '').join('\n');
}

/** Parse the machine-readable last line of verifier output. */
function verdictOf(agentId, text) {
  if (agentId === 'tester') {
    if (/TEST RESULT:\s*FAIL/i.test(text)) return 'FAIL';
    if (/TEST RESULT:\s*PASS/i.test(text)) return 'PASS';
  }
  if (agentId === 'reviewer' || agentId === 'security' || /^(ca|fw)_/.test(String(agentId))) {
    if (/VERDICT:\s*CHANGES_REQUESTED/i.test(text)) return 'CHANGES_REQUESTED';
    if (/VERDICT:\s*APPROVED/i.test(text)) return 'APPROVED';
  }
  return null;
}
const isFailingVerdict = (v) => v === 'FAIL' || v === 'CHANGES_REQUESTED';

module.exports = {
  AGENTS, SELECTABLE, VERIFIERS, resolve, isCheck, isEditor, customAgent, normalizeAgents, permissionFor, buildPrompt, parseTasks, verdictOf, isFailingVerdict,
  handoffText, handoffSection, changedFiles, feedbackText,
  soloSystemText, SCOUTS, CONTEXT_GROUPS, TECH_CATEGORIES, APP_TYPES, parseTech, parseProfile,
};
