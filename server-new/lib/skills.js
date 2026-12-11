// Skills: reusable know-how written by the user (like Claude Code's SKILL.md files), kept in settings.
// A custom agent lists the skills it has; when a workflow chat is created, the agent's skills are copied into the
// chat's snapshot (so editing a skill later does not change a running chat) and added to the agent's prompt.

const crypto = require('node:crypto');

const LIMITS = { name: 60, description: 300, instructions: 8000, icon: 8, perAgent: 12, total: 200 };
const ID_RE = /^sk_[a-f0-9]{6,16}$/;
const httpError = (status, message) => Object.assign(new Error(message), { status });
const str = (v, max) => (typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim().slice(0, max) : '');

/**
 * Validate a skill from the browser. `others` = the existing list (for the unique-name check), `projects` = for projectId.
 * A skill is for all projects (projectId null) or for one project. everyAgent: every agent of a workflow chat
 * (built-in ones too) gets it, without picking it per agent.
 */
function normalizeSkill(body, others = [], id = null, projects = []) {
  const b = body && typeof body === 'object' ? body : {};
  const name = str(b.name, LIMITS.name);
  if (!name) throw httpError(400, 'The skill needs a name');
  const projectId = b.projectId ? String(b.projectId) : null;
  if (projectId && !projects.some((p) => p.id === projectId)) throw httpError(400, 'That project does not exist');
  const clash = others.find((s) => s.id !== id && s.name.toLowerCase() === name.toLowerCase() && (!s.projectId || !projectId || s.projectId === projectId));
  if (clash) throw httpError(400, `A skill named "${name}" already exists${clash.projectId ? ' in that project' : ''}`);
  if (!id && others.length >= LIMITS.total) throw httpError(400, `You can keep up to ${LIMITS.total} skills`);
  const instructions = str(b.instructions, LIMITS.instructions + 1);
  if (!instructions) throw httpError(400, 'Write the skill\'s instructions');
  if (instructions.length > LIMITS.instructions) throw httpError(400, `The instructions are too long (max ${LIMITS.instructions} characters)`);
  const description = str(b.description, LIMITS.description).replace(/\n+/g, ' ');
  const icon = str(b.icon, LIMITS.icon).replace(/[<>&"'`]/g, '') || '🧠';
  const before = others.find((s) => s.id === id);
  return { id: id || `sk_${crypto.randomBytes(4).toString('hex')}`, name, icon, description, instructions, projectId, everyAgent: b.everyAgent === true,
    ...(before?.builtin ? { builtin: before.builtin } : {}), updatedAt: Date.now() };
}

/** Whether an agent (for all projects: agentProject null, or for one project) may have this skill. */
const fits = (skill, agentProject) => !skill.projectId || skill.projectId === agentProject;

/** The skill ids an agent may have: known ids only, no duplicates, at most LIMITS.perAgent. Throws on unknown ids. */
function pickSkills(list, skills, agentProject = null) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw httpError(400, 'skills must be a list');
  const out = [];
  for (const raw of list) {
    const id = String(raw);
    const s = skills.find((x) => x.id === id);
    if (!s) throw httpError(400, 'One of the chosen skills does not exist (any more)');
    if (!fits(s, agentProject)) throw httpError(400, `The skill "${s.name}" belongs to ${agentProject ? 'another' : 'one'} project: ${agentProject ? 'this agent cannot use it' : 'only agents of that project can have it'}`);
    if (!out.includes(id)) out.push(id);
  }
  if (out.length > LIMITS.perAgent) throw httpError(400, `An agent can have up to ${LIMITS.perAgent} skills`);
  return out;
}

/** Snapshot of the skills an agent uses, for a chat (name, description and instructions only). */
const snapshot = (ids, skills) => (ids || []).map((id) => skills.find((s) => s.id === id)).filter(Boolean)
  .map((s) => ({ id: s.id, name: s.name, icon: s.icon, description: s.description, instructions: s.instructions }));

/** The "## Your skills" block of an agent's prompt. */
function promptBlock(list) {
  if (!list?.length) return '';
  return ['', '## Your skills',
    'These skills are part of your job. Before you start, read each one and decide whether its "When to use" applies to this task.',
    'For every skill that applies, follow ALL of its instructions, step by step; do not skip or shorten steps. A skill\'s rules win over your general habits, but never over the user story, the verifiers\' feedback or safety rules. If two skills conflict, follow the more specific one and say so.',
    'Before you finish, check your work against each applied skill once more and fix what is missing.',
    `In your final message (in the Handoff section when you write one) add one line: "Skills applied: <skill> (what you did); <skill> (not relevant: why)", covering all ${list.length} skill${list.length > 1 ? 's' : ''}.`,
    ...list.map((s) => `\n### Skill: ${s.name}${s.description ? `\nWhen to use: ${s.description}` : ''}\n${s.instructions}`)].join('\n');
}

/** The agent's "Skills applied: …" line (last one), or ''. */
function appliedLine(text) {
  const all = [...String(text || '').matchAll(/^[\s>*_-]*Skills applied:?[*_]*\s*(.+)$/gim)];
  return all.length ? all.at(-1)[1].trim().slice(0, 400) : '';
}

/** Skills every agent gets in a chat of this project ("Every agent uses it"). */
const everyAgentIds = (skills, projectId) => skills.filter((s) => s.everyAgent && fits(s, projectId || null)).map((s) => s.id);
/** An agent's own skills plus the every-agent skills, without duplicates. */
const merge = (own, extra) => [...(own || []), ...(extra || []).filter((x) => !(own || []).some((o) => o.id === x.id))];

// The built-in token-optimizer skill (builtin-skills/token-optimizer/SKILL.md) is added to the library once, for
// every agent. The user can edit it, switch "every agent" off, or delete it: it is not added back.
const TOKEN_OPTIMIZER_ID = 'sk_70ce0071';
function tokenOptimizerSkill(markdown) {
  const text = String(markdown || '').replace(/\r\n/g, '\n');
  const fm = text.match(/^---\n([\s\S]*?)\n---\n?/);
  const description = (fm?.[1].match(/^description:\s*(.+)$/m)?.[1] || 'Keeps every task cheap in tokens.').trim().slice(0, LIMITS.description);
  const instructions = (fm ? text.slice(fm[0].length) : text).trim().replace(/^#\s+Token optimizer\s*\n+/i, '').trim().slice(0, LIMITS.instructions);
  if (!instructions) return null;
  return { id: TOKEN_OPTIMIZER_ID, name: 'Token optimizer', icon: '🪙', description, instructions, projectId: null, everyAgent: true, builtin: 'token-optimizer', updatedAt: Date.now() };
}

/** The built-in "Ticket scope" skill (builtin-skills/ticket-scope/SKILL.md): bugs, data fixes and investigation only;
 *  features/enhancements only when the ticket explicitly asks. Global (every project) and used by every agent. */
const TICKET_SCOPE_ID = 'sk_7c5c0e01';
function ticketScopeSkill(markdown) {
  const text = String(markdown || '').replace(/\r\n/g, '\n');
  const fm = text.match(/^---\n([\s\S]*?)\n---\n?/);
  const description = (fm?.[1].match(/^description:\s*(.+)$/m)?.[1] || 'Bugs, data fixes and investigation only; no unrequested features.').trim().slice(0, LIMITS.description);
  const instructions = (fm ? text.slice(fm[0].length) : text).trim().replace(/^#\s+[^\n]*\n+/, '').trim().slice(0, LIMITS.instructions);
  if (!instructions) return null;
  return { id: TICKET_SCOPE_ID, name: 'Ticket scope', icon: '🎯', description, instructions, projectId: null, everyAgent: true, builtin: 'ticket-scope', updatedAt: Date.now() };
}

module.exports = { LIMITS, ID_RE, normalizeSkill, pickSkills, fits, snapshot, promptBlock, appliedLine, everyAgentIds, merge, tokenOptimizerSkill, TOKEN_OPTIMIZER_ID, ticketScopeSkill, TICKET_SCOPE_ID };
