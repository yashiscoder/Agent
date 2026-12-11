// Refuse to write secrets into files that live in a project repository (agents, workflows): those files are
// meant to be committed and shared. Credentials belong in the server's encrypted settings (Settings → connections).
const PATTERNS = [
  [/\bghp_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b|\bgh[osu]_[A-Za-z0-9]{30,}\b/, 'a GitHub token'],
  [/\bglpat-[A-Za-z0-9_-]{20,}\b/, 'a GitLab token'],
  [/\bATATT[A-Za-z0-9_=-]{40,}\b/, 'an Atlassian API token'],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}\b/, 'an Anthropic API key'],
  [/\bsk-[A-Za-z0-9]{32,}\b/, 'an API key'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/, 'a Slack token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS access key'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [/\b(password|passwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*["']?[^\s"'<>{}]{8,}/i, 'a password or key assignment'],
];

/** Throws a 400 error naming what looks like a secret. `what` = where it was found (for the message). */
function assertNoSecrets(text, what = 'This file') {
  const t = String(text || '');
  for (const [re, label] of PATTERNS) {
    if (re.test(t)) throw Object.assign(new Error(`${what} looks like it contains ${label}. Files under .claude/ are saved in the project repository and may be committed: keep credentials in Settings → connections (encrypted) instead.`), { status: 400 });
  }
}

module.exports = { assertNoSecrets };
