// Confidence: every agent (and every single-session chat) ends with how sure it is that its part is correct.
// The run's confidence combines them, capped by what the server knows went wrong (failed checks, open problems).
//
// The agent writes:   CONFIDENCE: 85% — <one-line reason>
//                     Not verified: <what it could not check, or "nothing">

const RULE = [
  '## Confidence (required, at the very end)',
  'Finish with exactly these two lines:',
  'CONFIDENCE: <0-100>% — <one-line reason>',
  'Not verified: <what you could not check (not run, not tested, guessed), or "nothing">',
  'Score how sure you are that YOUR part is correct and complete. Be strict and honest: 90+ only when you verified it (ran the build/tests, or read the code that proves it); 70-89 when verified by reading but not run; 50-69 when parts are untested or assumed; below 50 when you are guessing or something is known to be wrong.',
].join('\n');

const LINE_RE = /CONFIDENCE:\s*\**\s*(\d{1,3})\s*%\s*\**\s*(?:[—–:-]+\s*)?([^\n]*)/gi;

/** { score, reason, unverified } from the LAST confidence line of a text, or null. */
function parse(text) {
  const t = String(text || '');
  let m, last = null;
  LINE_RE.lastIndex = 0;
  while ((m = LINE_RE.exec(t))) last = m;
  if (!last) return null;
  const score = Math.max(0, Math.min(100, Number(last[1])));
  const after = t.slice(last.index);
  const nv = /Not verified:\s*([^\n]*)/i.exec(after);
  const unverified = nv ? nv[1].trim().slice(0, 300) : '';
  return { score, reason: last[2].trim().slice(0, 300), unverified: /^(nothing|none|n\/a|-)\.?$/i.test(unverified) ? '' : unverified };
}

const level = (s) => (s >= 85 ? 'high' : s >= 65 ? 'medium' : 'low');

/**
 * Combine stage confidences into the run's: the weakest finished agent decides (a chain is only as sure as its weakest
 * link), then capped by the server's facts. stages = [{ name, confidence, verdict, status }], facts = { openProblems, failed }.
 */
function combine(stages, facts = {}) {
  const rated = stages.filter((s) => s.confidence);
  const caps = [];
  let score = rated.length ? Math.min(...rated.map((s) => s.confidence.score)) : null;
  const reasons = [];
  if (!rated.length) reasons.push('No agent reported a confidence.');
  const missing = stages.filter((s) => !s.confidence && s.status === 'done').map((s) => s.name);
  if (missing.length && rated.length) { caps.push(80); reasons.push(`No confidence from: ${missing.join(', ')}.`); }
  const failing = stages.filter((s) => s.verdict === 'FAIL' || s.verdict === 'CHANGES_REQUESTED').map((s) => s.name);
  if (failing.length) { caps.push(40); reasons.push(`Still failing: ${failing.join(', ')}.`); }
  if (facts.openProblems) { caps.push(50); reasons.push(`Open problems: ${facts.openProblems}.`); }
  if (facts.failed) { caps.push(30); reasons.push(`${facts.failed} agent(s) failed or were stopped.`); }
  for (const c of facts.caps || []) { caps.push(c.cap); reasons.push(c.reason); }
  if (score === null) score = caps.length ? Math.min(...caps) : null;
  else if (caps.length) score = Math.min(score, ...caps);
  if (score === null) return null;
  const weakest = rated.length ? rated.reduce((a, b) => (b.confidence.score < a.confidence.score ? b : a)) : null;
  if (weakest) reasons.unshift(`Weakest: ${weakest.name} ${weakest.confidence.score}% — ${weakest.confidence.reason || 'no reason given'}`);
  return {
    score, level: level(score), reasons,
    unverified: rated.filter((s) => s.confidence.unverified).map((s) => `${s.name}: ${s.confidence.unverified}`).slice(0, 12),
    byAgent: rated.map((s) => ({ name: s.name, score: s.confidence.score })),
  };
}

/** A single-session chat: its own line, or null. */
function ofChat(text) {
  const c = parse(text);
  return c ? { score: c.score, level: level(c.score), reasons: [c.reason].filter(Boolean), unverified: c.unverified ? [c.unverified] : [], byAgent: [] } : null;
}

module.exports = { RULE, parse, combine, ofChat, level };
