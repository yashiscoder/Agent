// Try an agent on your own input (Agents page → Test): one run of the agent with its full instructions, the server's
// rules, its skills and sub-agent plan, on the text you give (e.g. a ticket). It never changes files: no tools, or
// read-only (Read, Grep, Glob) in the project folder when "may read the project" is on. Returns its answer plus the
// checks the workflow would make: handoff fields present, skill report with confidence per skill, CONFIDENCE line.
const once = require('./claude-once');
const telemetry = require('./telemetry');
const fwAgents = require('./framework-agents');
const agentSkills = require('./agent-skills');
const agentConfig = require('./agent-config');
const confidence = require('./confidence');
const { handoffJson } = require('./pullrequests');

const MODEL_RE = /^[A-Za-z0-9._:\[\]-]{1,64}$/;
const busy = new Set();
const fs = require('node:fs');
const path = require('node:path');
const SCORES = path.join(__dirname, '..', 'data', 'agent-tests.json');
/** Last test score per project + agent (Agents page confidence badge). */
function scores() { try { return JSON.parse(fs.readFileSync(SCORES, 'utf8')) || {}; } catch { return {}; } }
function saveScore(key, score) {
  const all = scores();
  all[key] = { score, at: Date.now() };
  try { fs.mkdirSync(path.dirname(SCORES), { recursive: true }); fs.writeFileSync(SCORES, JSON.stringify(all, null, 2)); } catch { /* optional */ }
}

async function run(settings, projectId, slug, body) {
  const p = settings.getProject(String(projectId || ''));
  if (!p) throw Object.assign(new Error('Pick a project'), { status: 400 });
  const a = fwAgents.list(p.repoPath).find((x) => x.team && x.slug === slug);
  if (!a) throw Object.assign(new Error('Unknown agent'), { status: 404 });
  const input = String(body?.input || '').trim().slice(0, 20000);
  if (input.length < 5) throw Object.assign(new Error('Write the input to test with (for example a ticket text)'), { status: 400 });
  const model = MODEL_RE.test(String(body?.model || '')) ? body.model : (a.model || 'sonnet');
  const key = `${p.id}:${slug}`;
  if (busy.has(key)) throw Object.assign(new Error('A test of this agent is already running'), { status: 409 });
  busy.add(key);
  try {
    const cat = agentSkills.catalog(settings, p);
    const system = [
      `You are the "${a.name}" agent of a software team's workflow. THIS IS A TEST RUN started by the user to see how you work: there are no other agents, no ticket system and you cannot change files. Do your job on the input as far as possible without changing anything, and say what you would do where you would need to change files or run tools.`,
      '', a.instructions, '', agentSkills.promptBlock(a.run, cat, { files: Boolean(body?.readRepo) }), // without repo access the skill files can't be read: paste them
      '', 'End with your "## Handoff" section (```json block) and a last line "CONFIDENCE: <0-100>% — <one reason>".',
    ].join('\n');
    const r = await once.ask({ system, input: `## Test input (from the user)\n${input}`, model, effort: 'medium', name: `test-${slug}`, timeoutMs: 5 * 60e3, readOnlyIn: body?.readRepo ? p.repoPath : null });
    telemetry.record({ kind: 'test', projectId: p.id, project: p.name, agent: a.id, agentName: `${a.name} (test)`, model, usage: r.usage, costUsd: r.costUsd || 0, ms: r.ms || 0, ok: r.ok });
    if (!r.ok) return { ok: false, note: r.note, model, ms: r.ms || 0, command: r.command, system };
    const json = handoffJson(r.text);
    const fields = a.run?.handoff?.fields || [];
    const skills = agentSkills.validate(a.run, cat, r.text);
    const conf = confidence.parse(r.text);
    const overall = skills ? (conf ? Math.min(conf.score, skills.score) : skills.score) : conf?.score ?? null;
    if (overall !== null) saveScore(key, overall);
    return {
      command: r.command, system, overall,
      ok: true, model, ms: r.ms || 0, text: r.text,
      handoff: { found: Boolean(json), fields: fields.map((f) => ({ name: f.name, required: f.required, present: Boolean(json && json[f.name] !== undefined && json[f.name] !== null && json[f.name] !== '') })),
        missingRequired: agentConfig.missingFields(a.run, json) },
      skills, confidence: conf,
      verdict: /VERDICT:\s*CHANGES_REQUESTED/i.test(r.text) ? 'CHANGES_REQUESTED' : /VERDICT:\s*APPROVED/i.test(r.text) ? 'APPROVED' : null,
    };
  } finally { busy.delete(key); }
}

module.exports = { run, scores };
