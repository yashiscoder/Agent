// What a chat asks the agent to do (independent of the mode: direct / workflow / multi-agent flow).
//   develop      implement the story
//   fix          bug fix: root cause first, minimal fix, regression test
//   plan         read-only: an implementation plan, no code changes
//   investigate  read-only: find out what is happening and why, no code changes
// Read-only actions always run as a single session in Claude's "plan" permission mode, whatever the project defaults say.
//
// Project knowledge (notes the team writes about the application: purpose, users, business rules, things to avoid)
// is put in front of every prompt, so Claude understands the real use case and not only the code.

const ACTIONS = {
  develop: {
    label: 'Development', badge: 'Develop', readOnly: false,
    description: 'Implement the story: change the code, run the build and tests, summarise.',
    instructions: [
      'Implement the following in this repository.',
      "Explore the relevant code first, then make the changes, then run the project's build/tests if available.",
      'Finish with a short summary of what changed and anything left to do.',
    ],
    heading: 'User story',
  },
  fix: {
    label: 'Bug fix', badge: 'Fix', readOnly: false,
    description: 'Find the root cause, make the smallest safe fix, add a regression test, run the tests.',
    instructions: [
      'Fix the following bug in this repository. Work in this order:',
      '1. Understand the expected vs. actual behaviour. Reproduce it, ideally with a failing automated test.',
      '2. Find the root cause and explain it with file and line references. Do not patch symptoms.',
      '3. Make the smallest safe change that fixes the root cause. Keep unrelated code untouched.',
      "4. Add or update a regression test, then run the project's tests.",
      '5. Finish with: root cause, the fix, files changed, tests added/run, and any risk or follow-up.',
    ],
    heading: 'Bug report',
    flowNote: 'This is a BUG FIX: find and explain the root cause first, keep the change minimal, and add a regression test.',
  },
  plan: {
    label: 'Planning', badge: 'Plan', readOnly: true,
    description: 'Read-only. Produce an implementation plan with tasks, estimates, test plan and risks.',
    instructions: [
      'Do NOT create, edit or delete any files. Only read the code and plan.',
      'Write an implementation plan for the following, with these sections:',
      '1. Understanding: the goal in your own words, and assumptions you made',
      '2. Acceptance criteria (testable)',
      '3. Affected areas: files, modules, APIs and data, with what changes in each',
      '4. Step-by-step tasks, each with a size (S/M/L)',
      '5. Test plan',
      '6. Risks, open questions and anything the team must decide',
    ],
    heading: 'Request',
  },
  investigate: {
    label: 'Investigation', badge: 'Investigate', readOnly: true,
    description: 'Read-only. Find out what is happening and why, with evidence and next steps.',
    instructions: [
      'Do NOT create, edit or delete any files. Only read the code, configuration and logs you can find.',
      'Investigate the following and report:',
      '1. What is asked or reported, restated precisely',
      '2. The relevant code paths, with file:line references',
      '3. Findings, each with its evidence',
      '4. Root cause, or ranked hypotheses with how to confirm each one',
      '5. Classification: bug, configuration/data problem, missing feature, or expected behaviour',
      '6. Impact, and the recommended next step (and its rough size)',
    ],
    heading: 'Question / issue',
  },
};

const IDS = Object.keys(ACTIONS);
const pick = (v, fallback = 'develop') => (IDS.includes(v) ? v : IDS.includes(fallback) ? fallback : 'develop');
const MAX_NOTES = 12000;

/** The project-knowledge block put in front of prompts ('' when the project has none). */
function knowledgeBlock(notes) {
  const n = String(notes || '').trim();
  if (!n) return '';
  return [
    '## Project knowledge (written by the team)',
    'Authoritative context on purpose, users and business rules: prefer it over guesses from the code; if the code contradicts it, say so.',
    '',
    n,
  ].join('\n');
}

/**
 * How Claude asks the user for a decision (parsed by lib/runs.js into a "needs input" question card).
 * strict: agents that are expected to finish on their own (verifiers, scouts, writers).
 */
function needsInputBlock({ strict = false } = {}) {
  return [
    '## If you need a decision from the user',
    strict
      ? 'Finish on your own: make reasonable assumptions and report them. Ask only if truly blocked.'
      : 'Prefer stated assumptions. Ask only when you cannot continue without the user.',
    'To ask, stop and end your final message with one block (1-4 questions, 2-4 options each):',
    '```needs-input',
    '{"questions":[{"id":"q1","header":"Short label","question":"The full question?","options":[{"label":"Option A","description":"what it means"},{"label":"Option B","description":"…"}],"multiSelect":false}]}',
    '```',
    'The answers come back in the next message.',
  ].join('\n');
}

/** Prompt for a single-session chat (direct or workflow mode). */
// Every chat ends with a confidence line (parsed by lib/confidence.js). Required lazily: confidence.js needs nothing from here.
const confidenceRule = () => require('./confidence').RULE;

function chatPrompt({ action, mode, story, notes }) {
  const a = ACTIONS[pick(action)];
  const knowledge = knowledgeBlock(notes);
  if (mode === 'workflow' && !a.readOnly) {
    // The Story-to-Code skill takes the story as its argument: add the bug-fix note and the knowledge to that text.
    return `/ai-story-to-code-generate ${[a.flowNote, story, knowledge, confidenceRule(), needsInputBlock()].filter(Boolean).join('\n\n')}`;
  }
  return [knowledge, a.instructions.join('\n'), `## ${a.heading}`, story, confidenceRule(), needsInputBlock()].filter(Boolean).join('\n\n');
}

const describe = () => Object.fromEntries(Object.entries(ACTIONS).map(([id, a]) => [id, { label: a.label, badge: a.badge, readOnly: a.readOnly, description: a.description }]));

module.exports = { ACTIONS, IDS, pick, knowledgeBlock, needsInputBlock, chatPrompt, describe, MAX_NOTES };
