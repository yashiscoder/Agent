// Ready-made workflows of the project: the claude-agents-kit's KD (.NET) flows. Each template is a normal workflow graph using the PROJECT'S
// agents (<repo>/.claude/agents); "Create" saves it into <repo>/.claude/workflows like any workflow, to edit freely.
const fs = require('node:fs');
const path = require('node:path');

/** Always 'dotnet': the one project is the KD (.NET) workspace. */
function kindOf() {
  return 'dotnet';
}

/**
 * AGENTOVIX .NET: the ready-made workflows are the KD flows of the claude-agents-kit (<kit>/.claude/workflows/*.json):
 * KD-TicketToPR, KD-TriageAndInvestigate, KD-BuildProjectContext. Project setup installs them into the project already;
 * here they can be created again (e.g. after one was deleted or edited) as a new workflow of the project.
 * agents: the agents the project's workflows may use (to mark a flow that needs a missing agent).
 */
function list(p, agents) {
  const { FRAMEWORK_DIR } = require('./framework');
  const dir = path.join(FRAMEWORK_DIR, '.claude', 'workflows');
  const have = new Set(agents.map((a) => a.id));
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /^[a-z0-9][a-z0-9-]*\.json$/.test(f)).sort(); } catch { return []; }
  const out = [];
  for (const f of files) {
    let w;
    try { w = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    if (!w || !Array.isArray(w.nodes) || !Array.isArray(w.edges)) continue;
    const need = w.nodes.filter((n) => n.type === 'agent').map((n) => n.agent);
    const missing = [...new Set(need.filter((id) => !have.has(id)))];
    out.push({
      id: f.replace(/\.json$/, ''), for: ['dotnet'], kind: 'dotnet', recommended: w.id === 'wf_kd_ticket_to_pr',
      title: w.name, summary: w.description || '',
      workflow: { name: w.name, description: w.description || '', maxLoops: w.maxLoops ?? 2, parallel: w.parallel ?? 1, nodes: w.nodes, edges: w.edges },
      available: !missing.length,
      missing: missing.length ? `This project has no ${missing.map((m) => m.replace('fw_agent-', '')).join(', ')} agent (run project setup to install the claude-agents-kit)` : '',
    });
  }
  return out.sort((x, y) => Number(y.recommended) - Number(x.recommended));
}

module.exports = { kindOf, list };
