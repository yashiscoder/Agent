// Run options of a workflow agent, edited in the agent dialog as form fields (no JSON to write by hand).
// Stored in the agent's file (<repo>/.claude/agents/<slug>.md) as one header line "run: {…}" (one-line JSON is valid
// YAML, so Claude Code still reads the file as a normal subagent). The engine (runs.js / agents.js) applies them:
// what the agent receives, the handoff it must produce, ticket comments / status, fix routing, tools and limits.

const FIELD_TYPES = ['text', 'list', 'number', 'boolean', 'object'];
const EFFORTS = ['', 'low', 'medium', 'high', 'xhigh', 'max'];
const RULE_RE = /^[A-Za-z]+(\([^"\\\r\n]{1,80}\))?$/; // e.g. Bash(git push:*), Edit, WebFetch
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;
const FIELD_RE = /^[a-z_][a-z0-9_]{0,40}$/;

const DEFAULTS = () => ({
  inputs: { story: true, discussion: true, handoffs: 'all', from: [], projectContext: true, changedFiles: true },
  handoff: { fields: [], ticketSummary: true },
  ticket: { comment: true, clarify: false, statusOnStart: '', statusOnDone: '' },
  check: { fixAgent: '' },
  tools: { allow: [], deny: [] },
  limits: { effort: '', maxTurns: 0 },
  screenshots: 'auto',
  memory: true,
});

const bool = (v, d) => (typeof v === 'boolean' ? v : d);
const s = (v, n) => (typeof v === 'string' ? v.replace(/[\r\n]+/g, ' ').trim().slice(0, n) : '');
const slugs = (list) => [...new Set((Array.isArray(list) ? list : []).map((x) => String(x).toLowerCase().replace(/^fw_agent-/, '')).filter((x) => SLUG_RE.test(x)))].slice(0, 30);
const rules = (list) => [...new Set((Array.isArray(list) ? list : String(list || '').split(/[,\n]/)).map((r) => String(r).trim()).filter((r) => RULE_RE.test(r)))].slice(0, 40);

/** Clean run options from the browser or a file header (unknown keys dropped, limits applied). */
function normalize(input, { halter = false } = {}) {
  const b = input && typeof input === 'object' ? input : {};
  const d = DEFAULTS();
  const i = b.inputs || {}, h = b.handoff || {}, t = b.ticket || {}, c = b.check || {}, tl = b.tools || {}, l = b.limits || {};
  const fields = (Array.isArray(h.fields) ? h.fields : []).slice(0, 30).map((f) => ({
    name: String(f?.name || '').trim().toLowerCase().replace(/[\s-]+/g, '_'),
    type: FIELD_TYPES.includes(f?.type) ? f.type : 'text',
    required: f?.required !== false,
    description: s(f?.description, 200),
  })).filter((f) => FIELD_RE.test(f.name));
  const seen = new Set();
  return {
    inputs: {
      story: bool(i.story, d.inputs.story), discussion: bool(i.discussion, d.inputs.discussion),
      handoffs: ['all', 'selected', 'none'].includes(i.handoffs) ? i.handoffs : 'all', from: slugs(i.from),
      projectContext: bool(i.projectContext, true), changedFiles: bool(i.changedFiles, true),
    },
    handoff: { fields: fields.filter((f) => !seen.has(f.name) && seen.add(f.name)), ticketSummary: bool(h.ticketSummary, true) },
    ticket: { comment: bool(t.comment, true), clarify: bool(t.clarify, halter), statusOnStart: s(t.statusOnStart, 60), statusOnDone: s(t.statusOnDone, 60) },
    check: { fixAgent: SLUG_RE.test(String(c.fixAgent || '').replace(/^fw_agent-/, '')) ? String(c.fixAgent).replace(/^fw_agent-/, '') : '' },
    tools: { allow: rules(tl.allow), deny: rules(tl.deny) },
    limits: { effort: EFFORTS.includes(l.effort) ? l.effort : '', maxTurns: Math.max(0, Math.min(500, Math.round(Number(l.maxTurns) || 0))) },
    screenshots: ['auto', 'on', 'off'].includes(b.screenshots) ? b.screenshots : 'auto',
    memory: bool(b.memory, true),
    // Skills the agent applies itself, and sub-agents with the skills each one applies (lib/agent-skills.js).
    skills: skillRefs(b.skills, 20),
    subagents: (Array.isArray(b.subagents) ? b.subagents : []).slice(0, 8).map((x) => ({
      name: s(x?.name, 40), description: s(x?.description, 300), skills: skillRefs(x?.skills, 10),
      model: /^[A-Za-z0-9._:\[\]-]{1,64}$/.test(String(x?.model || '')) ? String(x.model) : '',
      step: Math.max(1, Math.min(8, Math.round(Number(x?.step) || 1))), // same step = run in parallel; steps run in order
    })).filter((x) => x.name),
    skillCheck: { minConfidence: Math.max(0, Math.min(100, Math.round(Number(b.skillCheck?.minConfidence ?? 70)))) },
  };
}
const SKILL_REF = /^(sk_[a-f0-9]{6,16}|repo:[\w][\w.-]{0,79})$/;
const skillRefs = (list, max) => [...new Set((Array.isArray(list) ? list : []).map(String).filter((r) => SKILL_REF.test(r)))].slice(0, max);

/** The handoff contract the agent is told to produce, from the fields the user listed. '' when none. */
function handoffContract(cfg) {
  const f = cfg?.handoff?.fields || [];
  if (!f.length) return '';
  const example = {};
  for (const x of f) example[x.name] = x.type === 'list' ? [] : x.type === 'number' ? 0 : x.type === 'boolean' ? false : x.type === 'object' ? {} : '';
  return ['## Handoff contract (set in the workflow editor)',
    'Your ```json block in "## Handoff" MUST contain these fields (other fields from your instructions may be added):',
    ...f.map((x) => `- "${x.name}" (${x.type}${x.required ? ', required' : ', optional'})${x.description ? `: ${x.description}` : ''}`),
    `Shape: ${JSON.stringify(example)}`].join('\n');
}

/** Required handoff fields the agent's result is missing (checked by the server after the turn). */
function missingFields(cfg, json) {
  const req = (cfg?.handoff?.fields || []).filter((x) => x.required).map((x) => x.name);
  if (!req.length) return [];
  if (!json || typeof json !== 'object') return req;
  return req.filter((k) => json[k] === undefined || json[k] === null || json[k] === '');
}

/**
 * Sensible run options for an agent that has none saved yet, read from its own instructions, so the dialog is always
 * prefilled: the handoff fields come from the JSON example in its file (optional, so nothing new is enforced), checks
 * send fixes to the developer agent, ticket readers do not need earlier handoffs.
 */
function suggest({ slug = '', body = '', check = false, halter = false, team = [] } = {}) {
  const fields = [];
  for (const m of String(body).matchAll(/```json\s*([\s\S]*?)```/gi)) {
    let j = null;
    try { j = JSON.parse(m[1]); } catch { try { j = JSON.parse(m[1].replace(/,\s*([}\]])/g, '$1')); } catch { /* not JSON */ } }
    if (!j || typeof j !== 'object' || Array.isArray(j)) continue;
    for (const [k, v] of Object.entries(j)) {
      const name = String(k).toLowerCase().replace(/[\s-]+/g, '_');
      if (!FIELD_RE.test(name) || fields.some((f) => f.name === name) || name === 'ticket_summary') continue;
      fields.push({ name, type: Array.isArray(v) ? 'list' : typeof v === 'number' ? 'number' : typeof v === 'boolean' ? 'boolean' : v && typeof v === 'object' ? 'object' : 'text', required: false, description: '' });
    }
    if (fields.length) break; // the first example is the agent's handoff
  }
  const developer = team.includes('dev-orchestrator') ? 'dev-orchestrator' : team.includes('code-developer') ? 'code-developer' : '';
  return normalize({
    inputs: { handoffs: ['task-pilot', 'ticket-triage', 'project-context', 'db-mapper'].includes(slug) ? 'none' : 'all' },
    handoff: { fields: fields.slice(0, 15), ticketSummary: true },
    ticket: { clarify: halter },
    check: { fixAgent: check ? developer : '' },
  }, { halter });
}

module.exports = { DEFAULTS, normalize, suggest, handoffContract, missingFields, FIELD_TYPES, EFFORTS, RULE_RE };
