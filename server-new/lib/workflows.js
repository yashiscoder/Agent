// Custom agents (written by the user as plain instructions) and n8n-style workflows (nodes + connectors).
//
// A workflow is a graph: one Trigger node, Agent nodes, Approval nodes and Deploy nodes (a deployment target from
// the Deployments page, run by the server, not by Claude), joined by edges. It runs in "levels":
// a node's level is the longest path from the trigger, every node waits for the level before it, and nodes on the
// same level run at the same time. compile() turns the graph into an ordered list of steps that the flow engine in
// runs.js executes as phases ({ gate } = pause for the user's OK).

const crypto = require('node:crypto');
const skillsLib = require('./skills');

const BUILTIN = ['planner', 'developer', 'tester', 'reviewer', 'security'];
const LIMITS = { nodes: 40, edges: 100, name: 60, description: 300, instructions: 20000, note: 1000, icon: 8, condition: 500, prompt: 2000 };
const MODEL_ID = /^[A-Za-z0-9._:\[\]-]{1,64}$/;
// A Decision node starts a fresh Claude session (by default the smallest model, Haiku) that reads the results of the
// nodes connected INTO it and checks the condition (a prompt) on each of its OUTGOING connectors; only the branches
// whose condition holds run (a connector with no condition = "otherwise"). Nodes reachable only through branches that
// were not taken are skipped.
const NODE_ID = /^[\w-]{1,24}$/;
const CUSTOM_ID = /^ca_[a-f0-9]{6,16}$/;
const httpError = (status, message) => Object.assign(new Error(message), { status });
const newId = (prefix) => `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
const str = (v, max) => (typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim().slice(0, max) : '');

// ---------- custom agents ----------
/** Validate a custom agent from the browser. `others` = the existing list (for the unique-name check). */
function normalizeAgent(body, others = [], id = null, skillList = [], projects = []) {
  const b = body && typeof body === 'object' ? body : {};
  const name = str(b.name, LIMITS.name);
  if (!name) throw httpError(400, 'The agent needs a name');
  if (/^(planner|developer|tester|reviewer|security|integrator|claude)$/i.test(name)) throw httpError(400, `"${name}" is a built-in agent: pick another name`);
  // An agent belongs to one project (only that project's chats can use it) or to all projects (projectId null).
  const projectId = b.projectId ? String(b.projectId) : null;
  if (projectId && !projects.some((p) => p.id === projectId)) throw httpError(400, 'That project does not exist');
  // Names are unique where two agents could meet: the same project, or when either one is for all projects.
  const clash = others.find((a) => a.id !== id && a.name.toLowerCase() === name.toLowerCase() && (!a.projectId || !projectId || a.projectId === projectId));
  if (clash) throw httpError(400, `An agent named "${name}" already exists${clash.projectId ? ' in that project' : ''}`);
  const instructions = str(b.instructions, LIMITS.instructions + 1);
  if (!instructions) throw httpError(400, 'Write what the agent should do');
  if (instructions.length > LIMITS.instructions) throw httpError(400, `The instructions are too long (max ${LIMITS.instructions} characters)`);
  const icon = str(b.icon, LIMITS.icon).replace(/[<>&"'`]/g, '') || '🤖';
  // The model this agent runs on ('' = the chat's / project's model). Passed on a command line, so strictly validated.
  const model = str(b.model, 64);
  if (model && !/^[A-Za-z0-9._:\[\]-]{1,64}$/.test(model)) throw httpError(400, 'Model: letters, digits and . _ : [ ] - only');
  return { id: id || newId('ca'), name, icon, instructions, canEdit: b.canEdit === true, check: b.check === true, model, skills: skillsLib.pickSkills(b.skills, skillList, projectId), projectId };
}

// ---------- workflows ----------
const agentExists = (id, customAgents) => BUILTIN.includes(id) || customAgents.some((a) => a.id === id);

/** Longest-path level of every node from the trigger. Throws on a cycle or an unreachable node. */
function levelsOf(nodes, edges) {
  const out = new Map(nodes.map((n) => [n.id, []]));
  const indeg = new Map(nodes.map((n) => [n.id, 0]));
  for (const e of edges) { out.get(e.from).push(e.to); indeg.set(e.to, indeg.get(e.to) + 1); }
  const level = new Map();
  const queue = nodes.filter((n) => indeg.get(n.id) === 0).map((n) => n.id);
  for (const id of queue) level.set(id, 0);
  let seen = 0;
  while (queue.length) {
    const id = queue.shift();
    seen++;
    for (const to of out.get(id)) {
      level.set(to, Math.max(level.get(to) ?? 0, level.get(id) + 1));
      indeg.set(to, indeg.get(to) - 1);
      if (indeg.get(to) === 0) queue.push(to);
    }
  }
  if (seen !== nodes.length) throw httpError(400, 'The connectors form a loop: a workflow must flow one way (use "Max fix loops" for repeats)');
  return level;
}

/** Validate a workflow from the browser; returns the clean object (positions rounded, unknown fields dropped). */
function normalizeWorkflow(body, customAgents = [], others = [], id = null, targets = []) {
  const b = body && typeof body === 'object' ? body : {};
  const name = str(b.name, LIMITS.name);
  if (!name) throw httpError(400, 'The workflow needs a name');
  if (others.some((w) => w.id !== id && w.name.toLowerCase() === name.toLowerCase())) throw httpError(400, `A workflow named "${name}" already exists`);
  if (!Array.isArray(b.nodes) || !Array.isArray(b.edges)) throw httpError(400, 'nodes and edges must be lists');
  if (b.nodes.length > LIMITS.nodes) throw httpError(400, `Too many nodes (max ${LIMITS.nodes})`);
  if (b.edges.length > LIMITS.edges) throw httpError(400, `Too many connectors (max ${LIMITS.edges})`);
  const ids = new Set();
  const nodes = b.nodes.map((n) => {
    if (!n || typeof n !== 'object' || !NODE_ID.test(String(n.id || ''))) throw httpError(400, 'Every node needs a short id (letters, digits, - or _)');
    if (ids.has(n.id)) throw httpError(400, `Two nodes have the id "${n.id}"`);
    ids.add(n.id);
    const type = ['trigger', 'agent', 'approval', 'deploy', 'decision'].includes(n.type) ? n.type : null;
    if (!type) throw httpError(400, `Node "${n.id}" has an unknown type`);
    const node = { id: n.id, type, x: Math.round(Number(n.x) || 0), y: Math.round(Number(n.y) || 0) };
    if (!Number.isFinite(node.x) || !Number.isFinite(node.y) || Math.abs(node.x) > 1e5 || Math.abs(node.y) > 1e5) throw httpError(400, `Node "${n.id}" has a bad position`);
    if (type === 'agent') {
      if (!agentExists(n.agent, customAgents)) throw httpError(400, `Node "${n.id}" uses an agent that does not exist (any more)`);
      node.agent = n.agent;
    }
    if (type === 'deploy') {
      if (!targets.some((t) => t.id === n.target)) throw httpError(400, `Deploy step "${n.id}" needs a deployment: pick one (or create it on the Deployments page)`);
      node.target = n.target;
    }
    const note = str(n.note, LIMITS.note);
    if (note && type === 'agent') node.note = note;
    if (type === 'decision') {
      node.label = str(n.label, LIMITS.name) || 'Decision';
      node.prompt = str(n.prompt, LIMITS.prompt); // what to decide: extra guidance for the decision session
      node.model = MODEL_ID.test(String(n.model || '')) ? String(n.model) : 'haiku'; // the lowest model by default
      node.mode = n.mode === 'first' ? 'first' : 'all'; // all = every branch whose condition holds; first = only the first one
    }
    return node;
  });
  const owners = new Set(nodes.filter((n) => n.type === 'agent').map((n) => customAgents.find((a) => a.id === n.agent)?.projectId).filter(Boolean));
  if (owners.size > 1) throw httpError(400, 'This workflow uses agents of two different projects: a workflow can use the agents of one project (plus agents for all projects)');
  const triggers = nodes.filter((n) => n.type === 'trigger');
  if (triggers.length !== 1) throw httpError(400, 'A workflow needs exactly one trigger');
  if (!nodes.some((n) => n.type === 'agent' || n.type === 'deploy')) throw httpError(400, 'Add at least one agent');
  const pairs = new Set();
  const edges = b.edges.map((e) => {
    const from = String(e?.from || ''), to = String(e?.to || '');
    if (!ids.has(from) || !ids.has(to)) throw httpError(400, 'A connector points to a node that does not exist');
    if (from === to) throw httpError(400, 'A node cannot connect to itself');
    if (to === triggers[0].id) throw httpError(400, 'Nothing can connect into the trigger');
    if (pairs.has(`${from}>${to}`)) throw httpError(400, 'Two connectors join the same nodes');
    pairs.add(`${from}>${to}`);
    const edge = { from, to };
    if (nodes.find((n) => n.id === from)?.type === 'decision') edge.condition = str(e.condition, LIMITS.condition);
    return edge;
  });
  for (const d of nodes.filter((n) => n.type === 'decision')) {
    const outs = edges.filter((e) => e.from === d.id);
    if (!edges.some((e) => e.to === d.id)) throw httpError(400, `The decision "${d.label}" needs at least one input`);
    if (!outs.length) throw httpError(400, `The decision "${d.label}" needs at least one output`);
    if (outs.filter((e) => !e.condition).length > 1) throw httpError(400, `The decision "${d.label}": write a condition on each output (at most one may stay empty: "otherwise")`);
  }
  const level = levelsOf(nodes, edges);
  const orphan = nodes.find((n) => n.type !== 'trigger' && level.get(n.id) === 0);
  if (orphan) throw httpError(400, `"${orphan.type === 'agent' ? agentLabel(orphan.agent, customAgents) : orphan.type === 'deploy' ? 'Deploy' : orphan.type === 'decision' ? orphan.label : 'Approval'}" is not connected: every step must be reachable from the trigger`);
  return {
    id: id || newId('wf'), name, description: str(b.description, LIMITS.description), nodes, edges,
    maxLoops: Math.max(0, Math.min(5, Number.isInteger(Number(b.maxLoops)) ? Number(b.maxLoops) : 2)),
    parallel: Math.max(1, Math.min(4, Number.isInteger(Number(b.parallel)) ? Number(b.parallel) : 1)),
    // Turbo: every run of this workflow runs unattended (no permission prompts, plain Approval steps skipped, agent
    // questions answered automatically), whoever or whatever starts it. Deployments marked "ask first" still ask.
    turbo: b.turbo === true,
    updatedAt: Date.now(),
  };
}

const BUILTIN_NAMES = { planner: 'Planner', developer: 'Developer', tester: 'Tester', reviewer: 'Reviewer', security: 'Security' };
const agentLabel = (id, customAgents) => BUILTIN_NAMES[id] || customAgents.find((a) => a.id === id)?.name || id;

/**
 * Steps to execute, in order: { label, items:[{ agent, nodeId, note, target? }] } or { gate: true, nodeIds }.
 * Deploy nodes become a step of their own after the agents of their level (agent 'deployer', run by the server).
 * Also returns a snapshot of the custom agents it uses, so later edits of the agent library do not change a running chat.
 */
function compile(wf, customAgents, targets = [], skillList = [], projectId = undefined, projectName = (id) => id) {
  const level = levelsOf(wf.nodes, wf.edges);
  const max = Math.max(0, ...level.values());
  const steps = [];
  const used = new Set();
  const deploys = {};
  for (let l = 1; l <= max; l++) {
    const at = wf.nodes.filter((n) => level.get(n.id) === l).sort((a, b) => a.y - b.y);
    const ag = at.filter((n) => n.type === 'agent');
    if (ag.length) {
      for (const n of ag) used.add(n.agent);
      steps.push({ label: ag.map((n) => agentLabel(n.agent, customAgents)).join(' + '), items: ag.map((n) => ({ agent: n.agent, nodeId: n.id, note: n.note || '' })) });
    }
    const dep = at.filter((n) => n.type === 'deploy');
    if (dep.length) {
      for (const n of dep) {
        const t = targets.find((x) => x.id === n.target);
        if (!t) throw httpError(400, `The workflow "${wf.name}" deploys to a deployment that was deleted`);
        deploys[t.id] = { name: t.name, type: t.type, approval: t.config?.approval !== false };
      }
      steps.push({ label: dep.map((n) => `Deploy: ${deploys[n.target].name}`).join(' + '), items: dep.map((n) => ({ agent: 'deployer', nodeId: n.id, note: '', target: n.target })) });
    }
    const dec = at.filter((n) => n.type === 'decision');
    if (dec.length) steps.push({ label: dec.map((n) => n.label).join(' + '), items: dec.map((n) => ({ agent: `dec_${n.id}`, nodeId: n.id, note: '' })) });
    const ap = at.filter((n) => n.type === 'approval');
    if (ap.length) steps.push({ gate: true, label: 'Your approval', nodeIds: ap.map((n) => n.id) });
  }
  while (steps.length && steps.at(-1).gate) steps.pop(); // a pause at the very end has nothing to wait for
  const custom = {};
  for (const id of used) {
    const def = customAgents.find((a) => a.id === id);
    if (def?.projectId && projectId !== undefined && def.projectId !== projectId) {
      throw httpError(400, `"${def.name}" is an agent of the project "${projectName(def.projectId)}", so the workflow "${wf.name}" can only run there`);
    }
    if (def) custom[id] = { ...def, skills: skillsLib.snapshot(def.skills, skillList) };
    else if (!BUILTIN.includes(id)) throw httpError(400, `The workflow "${wf.name}" uses an agent that was deleted`);
  }
  // Decision sessions: one read-only pseudo-agent per Decision node, with its own model and a fresh session.
  for (const d of wf.nodes.filter((n) => n.type === 'decision')) {
    const outputs = wf.edges.filter((e) => e.from === d.id).map((e) => ({ to: e.to, condition: e.condition || '', label: nodeLabel(wf.nodes.find((n) => n.id === e.to), customAgents) }));
    const inputs = wf.edges.filter((e) => e.to === d.id).map((e) => e.from);
    custom[`dec_${d.id}`] = { id: `dec_${d.id}`, name: d.label, icon: '🔀', decision: { nodeId: d.id, prompt: d.prompt || '', mode: d.mode, inputs, outputs },
      model: d.model || 'haiku', canEdit: false, check: false, skills: [], instructions: decisionInstructions(d, outputs) };
  }
  const incoming = {};
  for (const n of wf.nodes) incoming[n.id] = wf.edges.filter((e) => e.to === n.id).map((e) => e.from);
  return { id: wf.id, name: wf.name, steps, custom, agents: [...used], deploys, graph: { incoming, types: Object.fromEntries(wf.nodes.map((n) => [n.id, n.type])) } };
}

const nodeLabel = (n, customAgents) => (!n ? '?' : n.type === 'agent' ? agentLabel(n.agent, customAgents) : n.type === 'decision' ? n.label : n.type === 'deploy' ? 'Deploy' : n.type === 'approval' ? 'Approval' : n.type);

/** What a Decision session is told: decide which outputs to take, from the results of its inputs. */
function decisionInstructions(d, outputs) {
  return [
    `You are a decision step ("${d.label}") of an automated workflow. You do not write code or change files: you read the work item and the results handed to you, then decide which branch(es) of the workflow run next.`,
    d.prompt ? `## What to decide\n${d.prompt}` : '',
    '## Branches (each has a condition)',
    ...outputs.map((o, i) => `${i + 1}. → ${o.label}: ${o.condition || '(otherwise: take this branch only when no other condition holds)'}`),
    d.mode === 'first' ? 'Pick exactly ONE branch: the first whose condition holds (in the order above).' : 'Pick EVERY branch whose condition holds (the "otherwise" branch only when none holds).',
    'Judge only from the evidence in the work item and the results below; you may read files to check a fact. Keep your answer short.',
    'End with a ```json block {"branches":[{"n":1,"take":true,"reason":"one sentence"}]} covering every branch, then a final line "DECISION: <numbers of the branches to take, comma-separated, or NONE>".',
  ].filter(Boolean).join('\n');
}

/** Branch numbers (1-based) a decision session chose, from its "DECISION:" line or its JSON. null = could not tell. */
function parseDecision(text, count) {
  const t = String(text || '');
  const m = /^\s*\**DECISION:?\**\s*([0-9 ,]+|NONE)\s*$/im.exec(t);
  if (m) return m[1].toUpperCase() === 'NONE' ? [] : [...new Set(m[1].split(/[ ,]+/).map(Number).filter((n) => n >= 1 && n <= count))];
  const j = /```json\s*([\s\S]*?)```/i.exec(t);
  try { const b = JSON.parse(j[1]).branches; if (Array.isArray(b)) return b.filter((x) => x && x.take).map((x) => Number(x.n)).filter((n) => n >= 1 && n <= count); } catch { /* no JSON */ }
  return null;
}

module.exports = { BUILTIN, LIMITS, CUSTOM_ID, normalizeAgent, normalizeWorkflow, compile, levelsOf, parseDecision };
