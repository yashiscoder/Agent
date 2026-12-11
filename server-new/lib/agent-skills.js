// Skills of a project agent and of its sub-agents, plus the check of how well they were applied.
//
// Where skills come from (one catalog per project): the app's skill library (Skills page, ids "sk_…", for all projects
// or this one) and the skills in the project repository (<repo>/.claude/skills/<name>/SKILL.md, refs "repo:<name>":
// framework skills installed by setup, the project's own, token-optimizer).
//
// In the agent dialog the user picks the agent's own skills and defines sub-agents ("API developer", "Angular developer")
// with the skills each one must apply. At run time the agent gets the skills' instructions, is told to hand each
// sub-agent its work through the Task tool together with that sub-agent's skills, and must end with a skill report:
// for every skill who applied it, whether it was applied, the evidence, and a confidence score 0-100. The server reads
// that report, shows the scores, warns about missing or low ones and lowers the chat's confidence accordingly.
//
// How a skill reaches the agent:
// - Repo skills (a SKILL.md file in the repository) are NOT pasted: the prompt names the file and the agent reads the
//   whole file itself (Read tool). It gets the full, current skill instead of a shortened copy, and the prompt stays
//   small. The server notes which SKILL.md files the agent opened (runs.js) and warns when one was not.
// - Library skills (Skills page) live in the app's settings, not in the repo: their text is pasted (max 8,000 chars).
// - Without file access (an agent test that may not read the repo: files:false) repo skills are pasted too.
const path = require('node:path');
const repoSkills = require('./repo-skills');
const { lenientJson } = require('./pullrequests');

const CLIP = 8000; // per pasted skill (library skills are at most 8,000 characters anyway)

/** Every skill an agent of this project may use: [{ ref, name, description, source, instructions, path?, abs?, folder? }]. */
function catalog(settings, project) {
  const lib = settings.skills().filter((k) => !k.projectId || k.projectId === project?.id)
    .map((k) => ({ ref: k.id, name: k.name, description: k.description || '', source: 'library', instructions: k.instructions || '' }));
  const repo = project ? repoSkills.list(project.repoPath, project.setup?.install).map((s) => ({
    ref: `repo:${s.name}`, name: s.title || s.name, description: s.description || '', source: s.source, instructions: s.content || '',
    path: s.path, abs: path.join(project.repoPath, ...s.path.split('/')), folder: s.name,
  })) : [];
  return [...repo, ...lib];
}

const pick = (refs, cat) => (refs || []).map((r) => cat.find((s) => s.ref === r)).filter(Boolean);
const clip = (t) => (t.length > CLIP ? `${t.slice(0, CLIP)}\n… (shortened; the full skill is in its file)` : t);
const isFile = (s, files) => files && Boolean(s.path);

/** The skills of an agent and its sub-agents that are SKILL.md files: [{ name, folder, path, by }] (for the read check). */
function fileSkills(cfg, cat) {
  const own = pick(cfg?.skills, cat).filter((s) => s.path).map((s) => ({ name: s.name, folder: s.folder, path: s.path, by: 'you' }));
  const subs = (cfg?.subagents || []).flatMap((x) => pick(x.skills, cat).filter((s) => s.path).map((s) => ({ name: s.name, folder: s.folder, path: s.path, by: x.name })));
  return [...own, ...subs];
}

/** The prompt section for an agent with skills and/or sub-agents ('' when it has neither). opts.files: the agent can read the repo. */
function promptBlock(cfg, cat, { files = true } = {}) {
  const own = pick(cfg?.skills, cat);
  const subs = (cfg?.subagents || []).map((s) => ({ ...s, list: pick(s.skills, cat) }));
  if (!own.length && !subs.length) return '';
  const all = [...new Map([...own, ...subs.flatMap((s) => s.list)].map((s) => [s.ref, s])).values()];
  const lines = ['## Skills you are responsible for (set in the Agents page)'];
  if (own.length) lines.push(`Apply these yourself: ${own.map((s) => s.name).join(', ')}.`);
  if (subs.length) {
    const steps = [...new Set(subs.map((s) => s.step || 1))].sort((a, b) => a - b);
    lines.push('', '## Your sub-agents (run them as this flow)',
      'Start each sub-agent with the Task tool (subagent_type "general-purpose"). In its task prompt give: its role, the exact part of the work, what earlier steps produced, its skills, and ask it to end with how it applied each skill and a confidence 0-100.',
      'Skills of a sub-agent: for a skill FILE, put the exact path from its line below into the task prompt and tell the sub-agent: "Read <path> in full before you start and follow all of it" (the sub-agent reads it in its own context; you do not need to read it yourself). For a skill written out under "Skill instructions", copy its FULL instructions into the task prompt.',
      'Parallel: start ALL sub-agents of one step together (several Task/Agent calls in the same message), so they work at the same time. Sub-agents may run in the background: then WAIT for the completion notification of EVERY sub-agent of the step (do not guess their results), check what each returned, and only then start the next step. Finish your own work only after the last step has completed, and combine their results in your answer.');
    for (const st of steps) {
      const here = subs.filter((s) => (s.step || 1) === st);
      lines.push(`Step ${st}${here.length > 1 ? ' (in parallel)' : ''}:`);
      for (const s of here) {
        const sk = s.list.map((k) => (isFile(k, files) ? `${k.name} (skill file \`${k.path}\`, full path \`${k.abs}\`)` : `${k.name} (see Skill instructions)`));
        lines.push(`- **${s.name}**${s.model ? ` (model: ${s.model})` : ''}: ${s.description || 'its part of the work'}. Skills: ${sk.join('; ') || 'none'}.`);
      }
    }
    lines.push('If the work has no part for a sub-agent, do not start it and say why in the report.');
  }
  // Skill files the agent reads itself: only its OWN skills (sub-agents read theirs, see above).
  const ownFiles = own.filter((s) => isFile(s, files));
  const asText = all.filter((s) => !isFile(s, files));
  if (ownFiles.length) {
    lines.push('', '## Your skill files (read each one before you start)',
      'These skills are files in the repository. Before doing the work, open each file with the Read tool and read ALL of it (if it is long, read it in parts until the end), plus the files it tells you to read. Follow it as written; do not work from memory or from its name. If a file is missing at the path in your working folder, read the full path given after it.');
    for (const s of ownFiles) lines.push(`- **${s.name}**: \`${s.path}\` (full path: \`${s.abs}\`)${s.description ? `\n  When to use: ${s.description.slice(0, 300)}` : ''}`);
  }
  if (asText.length) {
    lines.push('', '## Skill instructions');
    for (const s of asText) lines.push(`### Skill: ${s.name}${s.description ? `\nWhen to use: ${s.description}` : ''}\n${clip(s.instructions)}`);
  }
  lines.push('', '## Skill report (required)',
    'Before you finish, check the work against every skill above. In your final ```json block add "skills_applied": one entry per skill:',
    `{"skill":"<name>","by":"you" or the sub-agent's name,"applied":"yes"|"partly"|"no"|"not relevant","evidence":"what in the work shows it (files, checks)","confidence":0-100}.`,
    'Be honest: confidence is how sure you are the skill was fully followed. "not relevant" needs the reason in evidence.');
  return lines.join('\n');
}

/** The agent's skill report: [{ skill, by, applied, evidence, confidence }] (from the last JSON block that has one). */
function parseReport(text) {
  for (const m of [...String(text || '').matchAll(/```json\s*([\s\S]*?)```/gi)].reverse()) {
    const j = lenientJson(m[1]);
    const list = j && (j.skills_applied || j.skillsApplied || j.skill_report);
    if (!Array.isArray(list)) continue;
    return list.slice(0, 40).map((x) => ({
      skill: String(x?.skill || x?.name || '').slice(0, 80), by: String(x?.by || 'you').slice(0, 40),
      applied: String(x?.applied || '').toLowerCase().slice(0, 20), evidence: String(x?.evidence || '').slice(0, 300),
      confidence: Math.max(0, Math.min(100, Math.round(Number(x?.confidence)))) || 0,
    })).filter((x) => x.skill);
  }
  return null;
}

/**
 * Compare the report with the skills the agent had to apply.
 * → { expected, report, missing:[names], low:[{skill, confidence}], score (0-100, lowest relevant), ok }
 */
function validate(cfg, cat, text) {
  const own = pick(cfg?.skills, cat).map((s) => ({ name: s.name, by: 'you' }));
  const subs = (cfg?.subagents || []).flatMap((s) => pick(s.skills, cat).map((k) => ({ name: k.name, by: s.name })));
  const expected = [...own, ...subs];
  if (!expected.length) return null;
  const report = parseReport(text) || [];
  const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '');
  const found = (e) => report.find((r) => norm(r.skill) === norm(e.name) || norm(r.skill).includes(norm(e.name)) || norm(e.name).includes(norm(r.skill)));
  const missing = expected.filter((e) => !found(e)).map((e) => e.name);
  const min = Number.isFinite(cfg?.skillCheck?.minConfidence) ? cfg.skillCheck.minConfidence : 70;
  const relevant = report.filter((r) => r.applied !== 'not relevant');
  const low = relevant.filter((r) => r.confidence < min || r.applied === 'no').map((r) => ({ skill: r.skill, by: r.by, confidence: r.confidence }));
  const score = missing.length ? 0 : relevant.length ? Math.min(...relevant.map((r) => r.confidence)) : 100;
  return { expected, report, missing, low, score, min, ok: !missing.length && !low.length };
}

/** "…/.claude/skills/<folder>/SKILL.md" → folder name (lower case), else null. */
function skillFolderOf(filePath) {
  const m = /[\\/]skills[\\/]([^\\/]+)[\\/]SKILL\.md$/i.exec(String(filePath || ''));
  return m ? m[1].toLowerCase() : null;
}

module.exports = { catalog, promptBlock, parseReport, validate, fileSkills, skillFolderOf };
