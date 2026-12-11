// Pull requests opened by the server (after GitPilot pushed the feature branch), through the API of a connection the
// user set up in Settings → Ticket connections (GitHub or GitLab, with a token). No gh CLI needed.
// Rules: an open PR for the same branch is reused (never a duplicate); never merges, approves, closes or deletes.

const trackers = require('./trackers');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const SUPPORTED = ['github', 'gitlab'];
const BRANCH_RE = /^(?!-)[A-Za-z0-9._/-]{1,200}$/;

/** owner/repo (GitHub) or group/sub/project (GitLab) from a remote URL: https://host/a/b(.git) or git@host:a/b(.git). */
function repoOf(remoteUrl) {
  const s = String(remoteUrl || '').trim();
  const m = /^[a-z]+:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/i.exec(s) || /^[^@\s]+@([^:\s]+):(.+?)(?:\.git)?\/?$/.exec(s);
  if (!m) return null;
  const pathPart = m[2].replace(/^\/+/, '');
  if (!/^[\w.-]+(\/[\w.-]+)+$/.test(pathPart)) return null;
  return { host: m[1].toLowerCase(), path: pathPart };
}

/**
 * Open (or find) the PR for head → base.
 * → { url, number, created: boolean, provider }
 */
async function openPullRequest({ conn, remoteUrl, head, base, title, body, draft = false }) {
  if (!conn) throw httpError(400, 'No connection to open pull requests: pick one under Edit project → Git → "Open pull requests with"');
  if (!SUPPORTED.includes(conn.provider)) throw httpError(400, `${conn.name} is a ${conn.provider} connection: pull requests need a GitHub or GitLab connection`);
  if (!BRANCH_RE.test(String(head || '')) || !BRANCH_RE.test(String(base || ''))) throw httpError(400, 'Feature and base branch are required (valid branch names)');
  if (head === base) throw httpError(400, 'The feature branch is the base branch: nothing to open a pull request for');
  const repo = repoOf(remoteUrl);
  if (!repo) throw httpError(400, `Cannot tell the repository from the remote URL "${remoteUrl}"`);
  const t = String(title || `Changes from ${head}`).slice(0, 250);
  const d = String(body || '').slice(0, 60000);

  if (conn.provider === 'github') {
    const [owner, name] = repo.path.split('/').slice(-2);
    const p = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls`;
    try {
      const open = await trackers.apiCall(conn, 'GET', p, { query: { head: `${owner}:${head}`, state: 'open', per_page: '5' } });
      if (Array.isArray(open) && open[0]) return { url: open[0].html_url, number: open[0].number, created: false, provider: 'github' };
      const pr = await trackers.apiCall(conn, 'POST', p, { body: { title: t, head, base, body: d, draft: Boolean(draft), maintainer_can_modify: true } });
      return { url: pr.html_url, number: pr.number, created: true, provider: 'github' };
    } catch (e) {
      // GitHub's own messages, translated into what to change.
      const m = String(e.message || '');
      if (/not all refs are readable/i.test(m)) throw httpError(400, `GitHub refused: the token of "${conn.name}" cannot read the branches. Edit the fine-grained token on github.com → Settings → Developer settings → Personal access tokens: give ${owner}/${name} "Contents: Read-only" (and "Pull requests: Read and write"), then open the PR again from GitPilot's panel.`);
      if (/No commits between/i.test(m)) throw httpError(400, `Nothing to merge: ${head} has no commits that ${base} does not already have.`);
      if (/A pull request already exists/i.test(m)) throw httpError(400, `A pull request for ${head} already exists on GitHub (maybe closed or into another base).`);
      if (/(head|base)\b.*invalid|Field "?(head|base)"?/i.test(m)) throw httpError(400, `GitHub does not know branch "${/base/i.test(m) ? base : head}" in ${owner}/${name}: is it pushed?`);
      throw e;
    }
  }
  // GitLab merge request
  const id = encodeURIComponent(repo.path);
  const open = await trackers.apiCall(conn, 'GET', `/api/v4/projects/${id}/merge_requests`, { query: { source_branch: head, state: 'opened' } });
  if (Array.isArray(open) && open[0]) return { url: open[0].web_url, number: open[0].iid, created: false, provider: 'gitlab' };
  const mr = await trackers.apiCall(conn, 'POST', `/api/v4/projects/${id}/merge_requests`, { body: { source_branch: head, target_branch: base, title: draft ? `Draft: ${t}` : t, description: d, remove_source_branch: false } });
  return { url: mr.web_url, number: mr.iid, created: true, provider: 'gitlab' };
}

/**
 * The current status of a PR / MR (read-only API calls).
 * → { state: 'open'|'merged'|'closed', draft, title, review: 'approved'|'changes_requested'|'pending', checks: 'passing'|'failing'|'pending'|'', mergedBy: '', updatedAt }
 */
async function prStatus({ conn, remoteUrl, number }) {
  const repo = repoOf(remoteUrl);
  if (!conn || !repo || !Number.isInteger(Number(number))) throw httpError(400, 'Unknown pull request');
  if (conn.provider === 'github') {
    const [owner, name] = repo.path.split('/').slice(-2);
    const p = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${Number(number)}`;
    const pr = await trackers.apiCall(conn, 'GET', p);
    let review = 'pending';
    try {
      const reviews = await trackers.apiCall(conn, 'GET', `${p}/reviews`, { query: { per_page: '100' } });
      const latest = new Map();
      for (const r of Array.isArray(reviews) ? reviews : []) if (['APPROVED', 'CHANGES_REQUESTED'].includes(r.state)) latest.set(r.user?.id, r.state);
      const states = [...latest.values()];
      review = states.includes('CHANGES_REQUESTED') ? 'changes_requested' : states.includes('APPROVED') ? 'approved' : 'pending';
    } catch { /* the token may not read reviews */ }
    let checks = '';
    try {
      const c = await trackers.apiCall(conn, 'GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/commits/${encodeURIComponent(pr.head?.sha || '')}/check-runs`, { query: { per_page: '100' } });
      const runs = Array.isArray(c?.check_runs) ? c.check_runs : [];
      if (runs.length) checks = runs.some((r) => ['failure', 'timed_out', 'cancelled', 'action_required'].includes(r.conclusion)) ? 'failing' : runs.some((r) => r.status !== 'completed') ? 'pending' : 'passing';
    } catch { /* needs "Checks: read": skip */ }
    return { state: pr.merged ? 'merged' : pr.state === 'closed' ? 'closed' : 'open', draft: Boolean(pr.draft), title: pr.title || '', review, checks, updatedAt: pr.updated_at || '' };
  }
  if (conn.provider === 'gitlab') {
    const mr = await trackers.apiCall(conn, 'GET', `/api/v4/projects/${encodeURIComponent(repo.path)}/merge_requests/${Number(number)}`);
    const pipe = mr.head_pipeline?.status || mr.pipeline?.status || '';
    return { state: mr.state === 'merged' ? 'merged' : mr.state === 'closed' ? 'closed' : 'open', draft: Boolean(mr.draft || mr.work_in_progress), title: mr.title || '',
      review: mr.detailed_merge_status === 'not_approved' ? 'pending' : 'pending', checks: /success/.test(pipe) ? 'passing' : /failed|canceled/.test(pipe) ? 'failing' : pipe ? 'pending' : '', updatedAt: mr.updated_at || '' };
  }
  throw httpError(400, `${conn.name} is not a GitHub or GitLab connection`);
}

/** GitPilot's handoff JSON (the last ```json block of its report) → what the server needs to open the PR. */
/** JSON.parse that tolerates what models often write: raw line breaks / tabs inside strings, trailing commas. */
function lenientJson(src) {
  try { return JSON.parse(src); } catch { /* repair below */ }
  const fixed = String(src)
    .replace(/"(?:[^"\\]|\\.)*"/gs, (m) => m.replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\t/g, '\\t'))
    .replace(/,\s*([}\]])/g, '$1');
  try { return JSON.parse(fixed); } catch { return null; }
}

function fromHandoff(text) {
  const blocks = [...String(text || '').matchAll(/```json\s*([\s\S]*?)```/gi)];
  for (const b of blocks.reverse()) {
    let j = lenientJson(b[1]);
    if (!j) {
      // Still not JSON: take the fields the server needs straight from the text.
      const f = (k) => (new RegExp(`"${k}"\\s*:\\s*"([^"\\n]{1,250})"`).exec(b[1]) || [])[1] || '';
      if (!f('feature_branch')) continue;
      j = { feature_branch: f('feature_branch'), base_branch: f('base_branch'), push_status: f('push_status'), pull_request: { title: f('title'), url: (/"url"\s*:\s*"(https?:[^"]+)"/.exec(b[1]) || [])[1] || '' } };
    }
    const pr = j.pull_request || {};
    return {
      head: j.feature_branch || pr.head || '', base: j.base_branch || pr.base || '',
      pushed: /success/i.test(String(j.push_status || '')) || Boolean(j.commits?.length),
      existingUrl: pr.url || '', title: pr.title || j.pr_title || '', body: pr.body || pr.description || j.pr_body || '',
      draft: pr.draft === true, workItem: j.work_item_id || '',
    };
  }
  return null;
}

/** The "ticket_summary" an agent wrote in its handoff JSON ('' when none). */
function ticketSummary(text) {
  const blocks = [...String(text || '').matchAll(/```json\s*([\s\S]*?)```/gi)];
  for (const b of blocks.reverse()) {
    const j = lenientJson(b[1]);
    const t = j && (j.ticket_summary || j.ticketSummary);
    if (typeof t === 'string' && t.trim()) return t.trim().slice(0, 1500);
    if (Array.isArray(t) && t.length) return t.map((x) => `- ${x}`).join('\n').slice(0, 1500);
  }
  return '';
}

/** The last JSON block of an agent's report that parses (its handoff), or null. */
function handoffJson(text) {
  for (const b of [...String(text || '').matchAll(/```json\s*([\s\S]*?)```/gi)].reverse()) { const j = lenientJson(b[1]); if (j && typeof j === 'object') return j; }
  return null;
}

module.exports = { openPullRequest, prStatus, fromHandoff, handoffJson, lenientJson, ticketSummary, repoOf, SUPPORTED };
