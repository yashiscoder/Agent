// The report of a chat: what was asked, what each agent did, what changed, how it was tested (and why tests failed),
// what the agents learned, screenshots and the cost. Built on request from the chat's state, so it is always current.
// Also the helpers that read why a check failed (used to teach the Developer, see runs.js learnFromFailure).

const agents = require('./agents');
const memory = require('./memory');

const clip = (t, n) => { const s = String(t || '').trim(); return s.length > n ? `${s.slice(0, n).trimEnd()}…` : s; };
const strip = (t) => String(t || '').replace(/```(?:json|memory)[\s\S]*?```/gi, '').trim();
const VERDICT_LINE = /^\s*[*_]*(VERDICT|TEST RESULT):/i;

/** Why a check failed: its FAIL lines and numbered required changes (no PASS lines, no "Optional" list). */
function failReasons(text, max = 8) {
  const out = [];
  let optional = false;
  for (const raw of strip(text).split('\n')) {
    const l = raw.trim();
    if (/^#{1,4}\s*(Handoff|Optional)\b/i.test(l) || /^[*_]*Optional\b/i.test(l)) { optional = true; continue; }
    if (/^#{1,4}\s/.test(l)) optional = false;
    if (optional || !l || VERDICT_LINE.test(l) || /^Developer lesson:/i.test(l.replace(/^[-*]\s*/, ''))) continue;
    if ((/\bFAIL(ED|S)?\b/.test(l) && !/\bPASS(ED)?\b/.test(l)) || /^\d+[.)]\s+\S/.test(l)) out.push(clip(l.replace(/^(?:[-*]|\d+[.)])\s*/, ''), 240));
    if (out.length >= max) break;
  }
  return out;
}

/** The checker's "Developer lesson: …" lines: general rules that would have prevented the failure. */
const developerLessons = (text) => [...strip(text).matchAll(/^\s*[-*]?\s*[*_]*Developer lesson:?[*_]*\s*(.+)$/gim)].map((m) => clip(m[1], 280)).slice(0, 3);

const outcomeOf = (run) => {
  const f = run.flow;
  if (run.status === 'running' || run.status === 'pending') return 'In progress';
  if (f) {
    if (f.stages.some((s) => s.status === 'input' && !s.supersededBy) || f.awaiting) return 'Waiting for you';
    if (f.done && !f.note) return 'Completed';
    if (f.done && f.note) return 'Completed with open problems';
  }
  if (run.status === 'stopped') return 'Stopped';
  if (run.status === 'failed' || run.status === 'interrupted') return 'Did not finish';
  return run.pendingInput ? 'Waiting for you' : 'Completed';
};

function build(run) {
  const f = run.flow;
  const stages = f ? f.stages : [];
  const live = stages.filter((s) => !s.supersededBy);
  const name = (s) => `${s.name}${s.label ? ` (${s.label})` : ''}`;
  // One entry per agent (and sub-task): its latest attempt; fix loops count as attempts.
  const latest = live.filter((s, i) => s.agent !== 'deployer' && !live.slice(i + 1).some((x) => x.agent === s.agent && (x.label || '') === (s.label || '')));
  const work = latest.map((s) => ({
    id: s.id, name: name(s), icon: s.icon || '🤖', agent: s.agent, status: s.status, verdict: s.verdict || null,
    attempts: stages.filter((x) => x.agent === s.agent && (x.label || '') === (s.label || '')).length,
    summary: clip(agents.handoffSection(s.result) || strip(s.result), 1500),
    skillsApplied: s.skillsApplied || '', learned: s.memoryLearned || 0, remembered: s.memoryUsed || 0,
    screenshots: s.screenshots || [], costUsd: s.costUsd || 0, startedAt: s.startedAt, endedAt: s.endedAt,
    human: s.humanEstimate || null, // { hours, basis, aiMs }: human effort estimate vs the agent's run time
  }));
  // Human vs AI for the whole chat: every finished step with an estimate (fix-loop attempts included).
  const est = live.filter((s) => s.humanEstimate);
  const effort = est.length ? { humanHours: Math.round(est.reduce((n, s) => n + s.humanEstimate.hours, 0) * 100) / 100, aiMs: est.reduce((n, s) => n + s.humanEstimate.aiMs, 0), steps: est.length } : null;
  const checks = stages.filter((s) => agents.isCheck(run, s.agent) && (s.status === 'done' || s.status === 'failed')).map((s) => ({
    id: s.id, name: name(s), icon: s.icon || '🔍', phase: s.phase, verdict: s.verdict || (s.status === 'failed' ? 'did not finish' : 'no verdict'),
    failed: agents.isFailingVerdict(s.verdict), reasons: agents.isFailingVerdict(s.verdict) ? failReasons(s.result) : [],
    lessons: agents.isFailingVerdict(s.verdict) ? developerLessons(s.result) : [], superseded: Boolean(s.supersededBy),
    // a failed check that the same checker passed later (after a fix loop)
    fixedLater: agents.isFailingVerdict(s.verdict) && stages.some((x) => x.agent === s.agent && x.phase > s.phase && x.status === 'done' && x.verdict && !agents.isFailingVerdict(x.verdict)),
  }));
  let lessons = [];
  try {
    if (run.projectId) {
      const v = memory.view(run.projectId);
      for (const [key, list] of Object.entries(v.agents)) for (const n of list) if (n.runId === run.id) lessons.push({ agent: key, text: n.text, from: n.from || '', seen: n.seen || 1 });
    }
  } catch { lessons = []; }
  const usage = run.usage || {};
  return {
    id: run.id, title: run.title, outcome: outcomeOf(run), status: run.status, mode: run.mode, action: run.action || 'develop',
    workflow: f?.workflow?.name || null, projectId: run.projectId || null, repoPath: run.repoPath,
    createdAt: run.createdAt, updatedAt: run.updatedAt, activeMs: run.activeMs || 0,
    costUsd: run.costUsd || 0, tokens: (usage.input || 0) + (usage.output || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0),
    story: clip(run.story, 1200), loops: f ? { used: f.loops || 0, max: f.maxLoops || 0 } : null, openProblems: f?.note || '',
    agents: work, checks, files: f ? agents.changedFiles(run) : (run.turnLog || []).flatMap((t) => t.files || []).filter((x, i, a) => x?.path && a.findIndex((y) => y.path === x.path) === i),
    lessons, screenshots: live.flatMap((s) => (s.screenshots || []).map((x) => ({ ...x, by: name(s) }))),
    deploys: (run.deploys || []).map((d) => ({ name: d.name || d.target || 'deployment', status: d.status, error: d.error || '' })),
    result: f ? '' : clip(strip(run.lastResult || ''), 4000),
    confidence: run.confidence || null, effort,
  };
}

const fmtMs = (ms) => { const s = Math.round((ms || 0) / 1000); return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`; };

/** The report as Markdown (download / copy / paste into a ticket). */
function markdown(d) {
  const L = [];
  L.push(`# Report: ${d.title}`, '');
  L.push(`**Outcome:** ${d.outcome}${d.workflow ? ` · workflow "${d.workflow}"` : ''} · ${new Date(d.createdAt).toLocaleString()}`);
  L.push(`**Effort:** ${fmtMs(d.activeMs)} of Claude time · ${d.tokens.toLocaleString()} tokens · $${d.costUsd.toFixed(4)}${d.loops ? ` · fix loops ${d.loops.used}/${d.loops.max}` : ''}`, '');
  if (d.confidence) {
    L.push(`**Confidence:** ${d.confidence.score}% (${d.confidence.level})`, '', ...d.confidence.reasons.map((r) => `- ${r}`), ...(d.confidence.unverified.length ? ['', '*Not verified:*', ...d.confidence.unverified.map((u) => `- ${u}`)] : []), '');
  }
  L.push('## Asked', '', d.story.split('\n').map((l) => `> ${l}`).join('\n'), '');
  if (d.result) L.push('## Result', '', d.result, '');
  if (d.agents.length) {
    L.push('## What each agent did', '');
    for (const a of d.agents) {
      L.push(`### ${a.icon} ${a.name}: ${a.status}${a.verdict ? ` · ${a.verdict}` : ''}${a.attempts > 1 ? ` · ${a.attempts} attempts` : ''}`);
      if (a.summary) L.push('', a.summary);
      if (a.skillsApplied) L.push('', `*Skills applied:* ${a.skillsApplied}`);
      if (a.screenshots.length) L.push('', `*Screenshots:* ${a.screenshots.map((s) => s.caption || s.file).join('; ')}`);
      L.push('');
    }
  }
  L.push('## Changed files', '');
  L.push(d.files.length ? d.files.map((x) => `- ${x.status === 'A' ? '(new) ' : x.status === 'D' ? '(deleted) ' : ''}\`${x.path}\`${x.add === null || x.add === undefined ? '' : ` +${x.add} -${x.del}`}`).join('\n') : 'No file changes were recorded.', '');
  if (d.checks.length) {
    L.push('## Testing and review', '');
    for (const c of d.checks) {
      L.push(`- ${c.icon} **${c.name}**: ${c.verdict}${c.fixedLater ? ' (fixed in a later loop)' : ''}`);
      for (const r of c.reasons) L.push(`  - ${r}`);
      for (const l of c.lessons) L.push(`  - *Lesson for the Developer:* ${l}`);
    }
    L.push('');
  }
  if (d.openProblems) L.push('## Open problems', '', d.openProblems, '');
  if (d.lessons.length) {
    L.push('## Learned in this chat (agent memory)', '');
    for (const l of d.lessons) L.push(`- **${l.agent}**: ${l.text}${l.from ? ` (from ${l.from})` : ''}`);
    L.push('');
  }
  if (d.deploys.length) L.push('## Deployments', '', ...d.deploys.map((x) => `- ${x.name}: ${x.status}${x.error ? ` (${x.error})` : ''}`), '');
  if (d.effort) {
    const ai = d.effort.aiMs / 3600000;
    L.push('## Human effort vs AI', '', '| Agent | Human estimate | AI time | Faster |', '|---|---|---|---|');
    for (const a of d.agents.filter((x) => x.human)) L.push(`| ${a.name} | ${a.human.hours} h | ${fmtMs(a.human.aiMs)} | ${a.human.aiMs ? `${Math.round((a.human.hours * 3600000) / a.human.aiMs)}x` : '–'} |`);
    L.push(`| **Total** | **${d.effort.humanHours} h** | **${fmtMs(d.effort.aiMs)}** | **${ai ? `${Math.round(d.effort.humanHours / ai)}x` : '–'}** |`, '');
  }
  return L.join('\n');
}

module.exports = { build, markdown, failReasons, developerLessons };
