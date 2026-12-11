// Generic ticket systems. Each provider turns its API into one ticket shape:
//   { id, key, summary, description, status, updatedAt, url }
// Provider interface: listScopes(ctx), listTickets(ctx, scope, { filter, cursor }) → { items, next }, getTicket(ctx, scope, id).
// ctx.req(path, opts) calls the connection's base URL with the connection's auth (see auth.js).

const auth = require('./auth');
const format = require('./format');
const net = require('../net');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const PAGE = 25;
const enc = encodeURIComponent;

// ---------- helpers ----------
function htmlToText(html) {
  return String(html || '')
    .replace(/<\s*(br|\/p|\/div|\/li|\/h\d)\s*\/?>/gi, '\n').replace(/<li[^>]*>/gi, '- ').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n').trim();
}

/** Atlassian Document Format (Jira Cloud v3 descriptions) → plain text. */
function adfToText(node) {
  if (!node || typeof node !== 'object') return typeof node === 'string' ? node : '';
  if (node.type === 'text') return node.text || '';
  if (node.type === 'hardBreak') return '\n';
  const inner = (node.content || []).map(adfToText).join('');
  if (node.type === 'listItem') return `- ${inner.trim()}\n`;
  if (['paragraph', 'heading', 'codeBlock', 'blockquote'].includes(node.type)) return `${inner}\n\n`;
  return inner;
}

const get = (obj, dotted) => String(dotted || '').split('.').filter(Boolean).reduce((o, k) => (o == null ? undefined : o[k]), obj);

/** Fill {name} placeholders with URL-encoded values. */
const fill = (tpl, vars) => String(tpl).replace(/\{(\w+)\}/g, (_, k) => (vars[k] === undefined ? '' : enc(String(vars[k]))));

/** Fill "{name}" placeholders in a JSON body template (values JSON-escaped) and parse it. */
function fillJson(tpl, vars) {
  const text = String(tpl).replace(/\{(\w+)\}/g, (m, k) => (vars[k] === undefined ? m : JSON.stringify(String(vars[k])).slice(1, -1)));
  try { return JSON.parse(text); } catch (e) { throw httpError(400, `The JSON body is not valid JSON (${e.message})`); }
}

const pageOf = (cursor) => Math.max(1, Number.parseInt(cursor, 10) || 1);

// ---------- providers ----------
const PROVIDERS = {
  assembla: {
    label: 'Assembla', defaultBaseUrl: 'https://api.assembla.com',
    authTypes: ['apiKeySecret', 'bearer'], defaultAuth: 'apiKeySecret',
    authHint: 'API key and secret: Assembla profile → API applications & sessions.',
    scopeLabel: 'Space', scopeHint: 'Space wiki name or ID',
    filters: [{ value: '1', label: 'Active tickets' }, { value: '0', label: 'All tickets' }, { value: '4', label: 'Closed tickets' }],
    idRe: /^\d{1,9}$/,
    async listScopes(ctx) {
      return (await ctx.req('/v1/spaces.json')).map((s) => ({ id: s.wiki_name || s.id, name: s.name }));
    },
    async listTickets(ctx, scope, { filter, cursor }) {
      const page = pageOf(cursor);
      const rows = await ctx.req(`/v1/spaces/${enc(scope)}/tickets.json`, { query: { report: filter || '1', page, per_page: PAGE } });
      const list = Array.isArray(rows) ? rows : [];
      return { items: list.map((t) => this.slim(t, scope)), next: list.length === PAGE ? String(page + 1) : null };
    },
    async getTicket(ctx, scope, id) { return this.slim(await ctx.req(`/v1/spaces/${enc(scope)}/tickets/${enc(id)}.json`), scope); },
    async addComment(ctx, scope, id, text) { const r = await ctx.req(`/v1/spaces/${enc(scope)}/tickets/${enc(String(id).replace('#', ''))}/ticket_comments.json`, { method: 'POST', body: { ticket_comment: { comment: String(text) } } }); return { id: String(r?.id || '') }; },
    slim: (t, scope) => ({
      id: String(t.number), key: `#${t.number}`, summary: t.summary || '', description: t.description || '', status: String(t.status || ''),
      updatedAt: t.updated_at || null, url: `https://app.assembla.com/spaces/${enc(scope)}/tickets/${t.number}`,
    }),
  },

  jira: {
    label: 'Jira', defaultBaseUrl: 'https://your-company.atlassian.net',
    authTypes: ['basic', 'bearer', 'oauth2', 'header'], defaultAuth: 'basic',
    authHint: 'Jira Cloud: Basic with your Atlassian email + an API token (id.atlassian.com → Security → API tokens). Jira Server/Data Center: Bearer with a personal access token.',
    scopeLabel: 'Project key', scopeHint: 'e.g. PROJ',
    options: [{ key: 'deployment', label: 'Deployment', type: 'select', default: 'cloud', choices: [{ value: 'cloud', label: 'Jira Cloud' }, { value: 'server', label: 'Server / Data Center' }] }],
    filters: [{ value: 'open', label: 'Open (not done)' }, { value: 'all', label: 'All issues' }, { value: 'done', label: 'Done' }],
    idRe: /^([A-Za-z][A-Za-z0-9_]*-)?\d{1,9}$/,
    scopeRe: /^[A-Za-z][A-Za-z0-9_]{0,49}$/,
    v: (ctx) => (ctx.conn.options?.deployment === 'server' ? '2' : '3'),
    async listScopes(ctx) {
      if (this.v(ctx) === '3') return ((await ctx.req('/rest/api/3/project/search', { query: { maxResults: 100 } })).values || []).map((p) => ({ id: p.key, name: p.name }));
      return (await ctx.req('/rest/api/2/project')).map((p) => ({ id: p.key, name: p.name }));
    },
    async listTickets(ctx, scope, { filter, cursor }) {
      const cond = filter === 'all' ? '' : filter === 'done' ? ' AND statusCategory = Done' : ' AND statusCategory != Done';
      const jql = `project = "${scope}"${cond} ORDER BY updated DESC`;
      const fields = 'summary,description,status,updated';
      if (this.v(ctx) === '3') {
        // Jira Cloud: the old /search endpoint is gone; /search/jql pages with an opaque nextPageToken.
        const body = await ctx.req('/rest/api/3/search/jql', { query: { jql, maxResults: PAGE, fields, nextPageToken: cursor || undefined } });
        const next = body.nextPageToken && body.nextPageToken !== cursor && !body.isLast ? body.nextPageToken : null;
        return { items: (body.issues || []).map((i) => this.slim(ctx, i)), next };
      }
      const startAt = Math.max(0, Number.parseInt(cursor, 10) || 0);
      const body = await ctx.req('/rest/api/2/search', { query: { jql, startAt, maxResults: PAGE, fields } });
      const got = (body.issues || []).length;
      return { items: (body.issues || []).map((i) => this.slim(ctx, i)), next: got && startAt + got < (body.total || 0) ? String(startAt + got) : null };
    },
    /**
     * Tickets for polling: open issues of the project matching the filters, oldest first.
     * f: { statuses[], types[], assignee, labels[] } (validated by settings: no quotes or backslashes in any value).
     */
    async pollTickets(ctx, scope, f) {
      const q = (list) => list.map((x) => `"${x}"`).join(', ');
      const parts = [`project = "${scope}"`];
      parts.push(f.statuses?.length ? `status in (${q(f.statuses)})` : 'statusCategory != Done');
      if (f.types?.length) parts.push(`issuetype in (${q(f.types)})`);
      if (f.labels?.length) parts.push(`labels in (${q(f.labels)})`);
      const a = String(f.assignee || '').trim();
      if (/^unassigned$/i.test(a)) parts.push('assignee is EMPTY');
      else if (/^currentUser\(\)$/i.test(a)) parts.push('assignee = currentUser()');
      else if (a) parts.push(`assignee = "${a}"`);
      const jql = `${parts.join(' AND ')} ORDER BY created ASC`;
      const fields = 'summary,description,status,updated,created,comment';
      const body = this.v(ctx) === '3'
        ? await ctx.req('/rest/api/3/search/jql', { query: { jql, maxResults: 50, fields } })
        : await ctx.req('/rest/api/2/search', { query: { jql, startAt: 0, maxResults: 50, fields } });
      return { items: (body.issues || []).map((i) => this.slim(ctx, i)), query: jql };
    },
    async getTicket(ctx, scope, id) {
      const key = /^\d+$/.test(id) ? `${scope}-${id}` : id.toUpperCase();
      return this.slim(ctx, await ctx.req(`/rest/api/${this.v(ctx)}/issue/${enc(key)}`, { query: { fields: 'summary,description,status,updated,comment' } }));
    },
    slim(ctx, i) {
      const f = i.fields || {};
      const desc = typeof f.description === 'string' ? f.description : adfToText(f.description).trim();
      // The discussion (when the comment field was requested): author display name, date and text; newest 30.
      const all = Array.isArray(f.comment?.comments) ? f.comment.comments : null;
      const comments = all ? all.slice(-30).map((c) => ({
        author: String(c.author?.displayName || 'unknown').slice(0, 80), created: c.created || '',
        body: (typeof c.body === 'string' ? c.body : adfToText(c.body)).trim().slice(0, 3000),
      })) : undefined;
      return { id: i.key, key: i.key, summary: f.summary || '', description: desc, status: f.status?.name || '', updatedAt: f.updated || null,
        url: `${ctx.base}/browse/${enc(i.key)}`, ...(comments ? { comments, commentCount: f.comment.total ?? all.length } : {}) };
    },
    /**
     * Move an issue to the status named `target` (case-insensitive), using a transition the workflow offers from its
     * current status. → { changed, from, to } ; throws with the reachable statuses when no transition leads there.
     */
    async transition(ctx, scope, id, target) {
      const key = /^\d+$/.test(id) ? `${scope}-${id}` : id.toUpperCase();
      const want = String(target).trim().toLowerCase();
      const issue = await ctx.req(`/rest/api/${this.v(ctx)}/issue/${enc(key)}`, { query: { fields: 'status' } });
      const from = issue?.fields?.status?.name || '';
      if (from.toLowerCase() === want) return { changed: false, from, to: from };
      const list = (await ctx.req(`/rest/api/${this.v(ctx)}/issue/${enc(key)}/transitions`))?.transitions || [];
      const tr = list.find((t) => String(t.to?.name || '').toLowerCase() === want) || list.find((t) => String(t.name || '').toLowerCase() === want);
      if (!tr) throw httpError(409, `No transition from "${from}" to "${target}". Reachable from here: ${[...new Set(list.map((t) => t.to?.name || t.name))].join(', ') || 'none'}`);
      await ctx.req(`/rest/api/${this.v(ctx)}/issue/${enc(key)}/transitions`, { method: 'POST', body: { transition: { id: tr.id } } });
      return { changed: true, from, to: tr.to?.name || target };
    },
    /** All status names used by the project (for the settings suggestions). */
    async statuses(ctx, scope) {
      const res = await ctx.req(`/rest/api/${this.v(ctx)}/project/${enc(scope)}/statuses`);
      const names = new Set();
      for (const type of Array.isArray(res) ? res : []) for (const st of type.statuses || []) if (st.name) names.add(st.name);
      return [...names];
    },
    /** Attach files (e.g. test screenshots) to an issue: multipart/form-data, field "file". */
    async addAttachments(ctx, scope, id, files) {
      const key = /^\d+$/.test(id) ? `${scope}-${id}` : id.toUpperCase();
      const boundary = `----cc${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
      const parts = [];
      for (const f of files) {
        const name = String(f.name).replace(/[^\w.-]+/g, '_').slice(0, 120);
        parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${f.type || 'image/png'}\r\n\r\n`), f.data, Buffer.from('\r\n'));
      }
      parts.push(Buffer.from(`--${boundary}--\r\n`));
      const res = await ctx.req(`/rest/api/${this.v(ctx)}/issue/${enc(key)}/attachments`, {
        method: 'POST', raw: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}`, extraHeaders: { 'X-Atlassian-Token': 'no-check' }, timeoutMs: 120000 });
      return (Array.isArray(res) ? res : []).map((a) => ({ id: String(a.id || ''), filename: a.filename || '' }));
    },
    /** Post a plain-text comment on an issue (Jira Cloud v3 needs Atlassian Document Format). */
    async addComment(ctx, scope, id, text) {
      const key = /^\d+$/.test(id) ? `${scope}-${id}` : id.toUpperCase();
      // Markdown from the agents → Atlassian Document Format (Cloud) or wiki markup (Server / Data Center).
      const body = this.v(ctx) === '3' ? { body: format.toAdf(text) } : { body: format.toJiraWiki(text) };
      const res = await ctx.req(`/rest/api/${this.v(ctx)}/issue/${enc(key)}/comment`, { method: 'POST', body });
      return { id: String(res?.id || '') };
    },
  },

  github: {
    label: 'GitHub Issues', defaultBaseUrl: 'https://api.github.com',
    authTypes: ['bearer', 'none', 'header'], defaultAuth: 'bearer',
    authHint: 'A fine-grained personal access token with "Issues: read" on the repo. GitHub Enterprise: base URL https://<host>/api/v3.',
    scopeLabel: 'Repository', scopeHint: 'owner/repo',
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'flowvane-ai' },
    filters: [{ value: 'open', label: 'Open' }, { value: 'all', label: 'All' }, { value: 'closed', label: 'Closed' }],
    idRe: /^#?\d{1,9}$/,
    scopeRe: /^[\w.-]{1,100}\/[\w.-]{1,100}$/,
    async listScopes(ctx) {
      if (ctx.conn.auth?.type === 'none') return [];
      return (await ctx.req('/user/repos', { query: { per_page: 100, sort: 'updated' } })).map((r) => ({ id: r.full_name, name: r.full_name }));
    },
    async listTickets(ctx, scope, { filter, cursor }) {
      const page = pageOf(cursor);
      const rows = await ctx.req(`/repos/${scope.split('/').map(enc).join('/')}/issues`, { query: { state: filter || 'open', per_page: PAGE, page, sort: 'updated' } });
      return { items: rows.filter((r) => !r.pull_request).map((r) => this.slim(r)), next: rows.length === PAGE ? String(page + 1) : null };
    },
    async getTicket(ctx, scope, id) { return this.slim(await ctx.req(`/repos/${scope.split('/').map(enc).join('/')}/issues/${enc(id.replace('#', ''))}`)); },
    async addComment(ctx, scope, id, text) { const r = await ctx.req(`/repos/${scope.split('/').map(enc).join('/')}/issues/${enc(String(id).replace('#', ''))}/comments`, { method: 'POST', body: { body: String(text) } }); return { id: String(r?.id || '') }; },
    slim: (r) => ({ id: String(r.number), key: `#${r.number}`, summary: r.title || '', description: r.body || '', status: r.state || '', updatedAt: r.updated_at || null, url: r.html_url }),
  },

  gitlab: {
    label: 'GitLab Issues', defaultBaseUrl: 'https://gitlab.com',
    authTypes: ['header', 'bearer', 'oauth2', 'none'], defaultAuth: 'header', authDefaults: { header: { headerName: 'PRIVATE-TOKEN' } },
    authHint: 'A personal or project access token with read_api, sent in the PRIVATE-TOKEN header.',
    scopeLabel: 'Project', scopeHint: 'group/project or numeric ID',
    filters: [{ value: 'opened', label: 'Open' }, { value: 'all', label: 'All' }, { value: 'closed', label: 'Closed' }],
    idRe: /^#?\d{1,9}$/,
    scopeRe: /^[\w.\-/]{1,200}$/,
    async listScopes(ctx) {
      return (await ctx.req('/api/v4/projects', { query: { membership: 'true', simple: 'true', per_page: 100, order_by: 'last_activity_at' } }))
        .map((p) => ({ id: p.path_with_namespace, name: p.name_with_namespace || p.path_with_namespace }));
    },
    async listTickets(ctx, scope, { filter, cursor }) {
      const page = pageOf(cursor);
      const rows = await ctx.req(`/api/v4/projects/${enc(scope)}/issues`, { query: { state: filter === 'all' ? undefined : filter || 'opened', per_page: PAGE, page, order_by: 'updated_at' } });
      return { items: rows.map((r) => this.slim(r)), next: rows.length === PAGE ? String(page + 1) : null };
    },
    async getTicket(ctx, scope, id) { return this.slim(await ctx.req(`/api/v4/projects/${enc(scope)}/issues/${enc(id.replace('#', ''))}`)); },
    async addComment(ctx, scope, id, text) { const r = await ctx.req(`/api/v4/projects/${enc(scope)}/issues/${enc(String(id).replace('#', ''))}/notes`, { method: 'POST', body: { body: String(text) } }); return { id: String(r?.id || '') }; },
    slim: (r) => ({ id: String(r.iid), key: `#${r.iid}`, summary: r.title || '', description: r.description || '', status: r.state || '', updatedAt: r.updated_at || null, url: r.web_url }),
  },

  azure: {
    label: 'Azure DevOps Boards', defaultBaseUrl: 'https://dev.azure.com/your-organization',
    authTypes: ['basic', 'bearer', 'oauth2'], defaultAuth: 'basic',
    authHint: 'Basic with an empty username and a personal access token (Work Items: Read) as the password. Base URL includes your organization.',
    scopeLabel: 'Project', scopeHint: 'Project name',
    filters: [{ value: 'open', label: 'Open' }, { value: 'all', label: 'All' }, { value: 'closed', label: 'Closed / done' }],
    idRe: /^\d{1,9}$/,
    scopeRe: /^[^\\/:*?"<>|#%&]{1,64}$/,
    FIELDS: 'System.Id,System.Title,System.State,System.Description,System.ChangedDate,System.WorkItemType',
    async listScopes(ctx) {
      return ((await ctx.req('/_apis/projects', { query: { 'api-version': '7.0' } })).value || []).map((p) => ({ id: p.name, name: p.name }));
    },
    async listTickets(ctx, scope, { filter, cursor }) {
      const closed = "('Closed','Done','Removed','Resolved')";
      const cond = filter === 'all' ? '' : filter === 'closed' ? ` AND [System.State] IN ${closed}` : ` AND [System.State] NOT IN ${closed}`;
      const wiql = await ctx.req(`/${enc(scope)}/_apis/wit/wiql`, {
        method: 'POST', query: { 'api-version': '7.0', $top: 1000 },
        body: { query: `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project${cond} ORDER BY [System.ChangedDate] DESC` },
      });
      const ids = (wiql.workItems || []).map((w) => w.id);
      const offset = Math.max(0, Number.parseInt(cursor, 10) || 0);
      const slice = ids.slice(offset, offset + PAGE);
      if (!slice.length) return { items: [], next: null };
      const items = await ctx.req(`/${enc(scope)}/_apis/wit/workitems`, { query: { ids: slice.join(','), fields: this.FIELDS, 'api-version': '7.0' } });
      return { items: (items.value || []).map((w) => this.slim(ctx, scope, w)), next: offset + PAGE < ids.length ? String(offset + PAGE) : null };
    },
    async getTicket(ctx, scope, id) {
      return this.slim(ctx, scope, await ctx.req(`/${enc(scope)}/_apis/wit/workitems/${enc(id)}`, { query: { 'api-version': '7.0' } }));
    },
    async addComment(ctx, scope, id, text) {
      const r = await ctx.req(`/${enc(scope)}/_apis/wit/workItems/${enc(id)}/comments`, { method: 'POST', query: { 'api-version': '7.1-preview.4' }, body: { text: format.toHtml(text) } });
      return { id: String(r?.id || '') };
    },
    slim(ctx, scope, w) {
      const f = w.fields || {};
      return { id: String(w.id), key: `${f['System.WorkItemType'] ? `${f['System.WorkItemType']} ` : ''}#${w.id}`, summary: f['System.Title'] || '',
        description: htmlToText(f['System.Description']), status: f['System.State'] || '', updatedAt: f['System.ChangedDate'] || null,
        url: `${ctx.base}/${enc(scope)}/_workitems/edit/${w.id}` };
    },
  },

  generic: {
    label: 'Other (generic REST API)', defaultBaseUrl: 'https://tickets.example.com',
    authTypes: ['none', 'bearer', 'basic', 'apiKeySecret', 'header', 'query', 'oauth2', 'loginToken'], defaultAuth: 'bearer',
    authHint: 'Any JSON REST API. Describe its paths and field names below.',
    scopeLabel: 'Project / board', scopeHint: 'Value used for {scope} in the paths',
    filters: [{ value: 'open', label: 'Open' }, { value: 'all', label: 'All' }, { value: 'closed', label: 'Closed' }],
    idRe: /^[A-Za-z0-9._#-]{1,60}$/,
    scopeRe: /^[^\s]{1,200}$/,
    // Every option has a default that keeps the older GET-only behaviour; the POST / body / filter / key options are for
    // APIs such as KD's Grievance API (POST a JSON filter, the whole list comes back at once).
    options: [
      { key: 'workStatuses', label: 'Start work only for these statuses', type: 'text', default: '', hint: 'Comma-separated, as the ticket system writes them, e.g. Under Process, Pending At Technical Team. Other statuses are never started (polling, Tickets page, webhook); polling then checks all tickets, not only the Open filter. Empty = any status' },
      { key: 'listMethod', label: 'List request method', type: 'select', default: 'GET', choices: [{ value: 'GET', label: 'GET' }, { value: 'POST', label: 'POST (JSON body)' }] },
      { key: 'listPath', label: 'List path', type: 'path', default: '/api/projects/{scope}/issues?state={filter}&page={page}', hint: 'Placeholders: {scope} {filter} {page}. Without {page} (here or in the body) the whole list comes in one request.' },
      { key: 'listBody', label: 'List JSON body (POST)', type: 'json', default: '', hint: 'JSON with placeholders "{scope}" "{filter}" "{page}", e.g. {"StatusID":"{filter}","Action":"GetAllData"}' },
      { key: 'filterMap', label: 'Filter values (optional)', type: 'text', default: '', hint: 'What {filter} becomes per filter, e.g. open=208, all=0. Empty = open / all / closed' },
      { key: 'ticketMethod', label: 'Single ticket request method', type: 'select', default: 'GET', choices: [{ value: 'GET', label: 'GET' }, { value: 'POST', label: 'POST (JSON body)' }] },
      { key: 'ticketPath', label: 'Single ticket path (optional)', type: 'path', default: '/api/projects/{scope}/issues/{id}', hint: 'Placeholders: {scope} {id}. Empty = the ticket is looked up in the list' },
      { key: 'ticketBody', label: 'Single ticket JSON body (POST)', type: 'json', default: '', hint: 'JSON with placeholders "{scope}" "{id}"' },
      { key: 'ticketField', label: 'Where the ticket is in its response (optional)', type: 'text', default: '', hint: 'Empty = the response is the ticket; e.g. Data (an array: its first item)' },
      { key: 'scopesPath', label: 'Projects list path (optional)', type: 'path', default: '', hint: 'Used to suggest scopes; items need id/key and name' },
      { key: 'itemsField', label: 'Where the list is in the response', type: 'text', default: '', hint: 'Empty = the response is the array; or e.g. data.items' },
      { key: 'idField', label: 'ID field', type: 'text', default: 'id' },
      { key: 'keyField', label: 'Display key field (optional)', type: 'text', default: '', hint: 'Shown as the ticket key, e.g. ComplainNo; empty = the ID' },
      { key: 'keyPrefix', label: 'Display key prefix (optional)', type: 'text', default: '', hint: 'e.g. GRV- gives GRV-0146' },
      { key: 'titleField', label: 'Title field', type: 'text', default: 'title' },
      { key: 'descriptionField', label: 'Description field', type: 'text', default: 'description' },
      { key: 'extraFields', label: 'Extra fields for the agents (optional)', type: 'text', default: '', hint: 'Comma-separated fields added to the description as "Field: value", e.g. CategoryName, Module, IssueTypeName' },
      { key: 'statusField', label: 'Status field', type: 'text', default: 'status' },
      { key: 'urlField', label: 'Web link field (optional)', type: 'text', default: 'url' },
      { key: 'updatedField', label: 'Updated-at field (optional)', type: 'text', default: 'updated_at' },
      // Trail / history of one ticket (e.g. KD's /api/Grivience/GetResponseData): fetched after the ticket is found and
      // given to the agents as the ticket's discussion, oldest first.
      { key: 'trailMethod', label: 'Ticket trail request method', type: 'select', default: 'POST', choices: [{ value: 'GET', label: 'GET' }, { value: 'POST', label: 'POST (JSON body)' }] },
      { key: 'trailPath', label: 'Ticket trail path (optional)', type: 'path', default: '', hint: 'Full history of one ticket. Placeholders: {scope} {id}. Empty = no trail' },
      { key: 'trailBody', label: 'Ticket trail JSON body (POST)', type: 'json', default: '', hint: 'JSON with placeholders "{scope}" "{id}", e.g. {"GrivienceID":"{id}","Action":"GetAllData"}' },
      { key: 'trailField', label: 'Where the trail is in its response', type: 'text', default: '', hint: 'Empty = the response is the array; e.g. Data' },
      { key: 'trailTextField', label: 'Trail entry text field', type: 'text', default: 'Remark' },
      { key: 'trailStatusField', label: 'Trail entry status field (optional)', type: 'text', default: 'Status' },
      { key: 'trailDateField', label: 'Trail entry date field (optional)', type: 'text', default: 'RTS' },
      { key: 'trailAuthorField', label: 'Trail entry author field (optional)', type: 'text', default: '', hint: 'Empty = the entry is headed by its status' },
      { key: 'trailExtraFields', label: 'Trail entry extra fields (optional)', type: 'text', default: '', hint: 'Comma-separated, e.g. Dis_RequestFile, Dis_ResponseFile' },
    ],
    o: (ctx, k) => ctx.conn.options?.[k] ?? PROVIDERS.generic.options.find((x) => x.key === k).default,
    /** {filter} value for a filter: from "Filter values" (open=208, all=0), else the filter name. */
    filterValue(ctx, filter) {
      for (const pair of String(this.o(ctx, 'filterMap') || '').split(',')) {
        const [k, ...v] = pair.split('=');
        if (k && k.trim() === filter) return v.join('=').trim();
      }
      return filter;
    },
    /** One request: GET path, or POST path with the JSON body template filled (values JSON-escaped). */
    async call(ctx, method, pathTpl, bodyTpl, vars) {
      const path = fill(pathTpl, vars);
      if (method !== 'POST') return ctx.req(path);
      return ctx.req(path, { method: 'POST', body: bodyTpl ? fillJson(bodyTpl, vars) : {} });
    },
    async listScopes(ctx) {
      const p = this.o(ctx, 'scopesPath');
      if (!p) return [];
      const body = await ctx.req(p);
      const list = Array.isArray(body) ? body : get(body, this.o(ctx, 'itemsField')) || [];
      return list.map((s) => ({ id: String(s.key ?? s.id ?? s.slug ?? ''), name: String(s.name ?? s.title ?? s.key ?? s.id ?? '') })).filter((s) => s.id);
    },
    async listTickets(ctx, scope, { filter, cursor }) {
      const page = pageOf(cursor);
      const method = this.o(ctx, 'listMethod');
      const pathTpl = this.o(ctx, 'listPath'), bodyTpl = method === 'POST' ? this.o(ctx, 'listBody') : '';
      const body = await this.call(ctx, method, pathTpl, bodyTpl, { scope, filter: this.filterValue(ctx, filter || 'open'), page });
      const field = this.o(ctx, 'itemsField');
      const list = field ? get(body, field) : body;
      if (!Array.isArray(list)) throw httpError(502, `The response has no list${field ? ` at "${field}"` : ''}: check "Where the list is in the response"${body && typeof body === 'object' && body.Message ? ` (${String(body.Message).slice(0, 200)})` : ''}`);
      const paged = /\{page\}/.test(pathTpl + bodyTpl); // no {page}: the API returns everything at once
      return { items: list.map((t) => this.slim(ctx, t)), next: paged && list.length ? String(page + 1) : null };
    },
    async getTicket(ctx, scope, id) {
      return this.withTrail(ctx, scope, await this.findTicket(ctx, scope, id));
    },
    async findTicket(ctx, scope, id) {
      const pathTpl = this.o(ctx, 'ticketPath');
      if (!pathTpl) {
        // No single-ticket endpoint: look it up in the list ("all" first, then the default filter), by ID or display key.
        const match = (t) => t.id === String(id) || t.key === String(id);
        for (const filter of [...new Set(['all', PROVIDERS.generic.filters[0].value])]) {
          const page = await this.listTickets(ctx, scope, { filter, cursor: null });
          const hit = page.items.find(match);
          if (hit) return hit;
        }
        throw httpError(404, `Ticket ${id} was not found in the list`);
      }
      const method = this.o(ctx, 'ticketMethod');
      let body = await this.call(ctx, method, pathTpl, method === 'POST' ? this.o(ctx, 'ticketBody') : '', { scope, id });
      const field = this.o(ctx, 'ticketField');
      if (field) body = get(body, field);
      if (Array.isArray(body)) body = body.find((t) => String(get(t, this.o(ctx, 'idField'))) === String(id)) || body[0];
      if (!body || typeof body !== 'object') throw httpError(404, `Ticket ${id} was not found`);
      return this.slim(ctx, body);
    },
    /** Adds the ticket's trail (when "Ticket trail path" is set) as comments, oldest first. A failed trail call keeps the ticket. */
    async withTrail(ctx, scope, ticket) {
      const pathTpl = this.o(ctx, 'trailPath');
      if (!pathTpl) return ticket;
      try {
        const method = this.o(ctx, 'trailMethod');
        let body = await this.call(ctx, method, pathTpl, method === 'POST' ? this.o(ctx, 'trailBody') : '', { scope, id: ticket.id });
        const field = this.o(ctx, 'trailField');
        const rows = field ? get(body, field) : body;
        if (!Array.isArray(rows)) return ticket;
        const val = (row, k) => { const name = this.o(ctx, k); const v = name ? get(row, name) : undefined; return v === undefined || v === null ? '' : String(v).trim(); };
        const extras = String(this.o(ctx, 'trailExtraFields') || '').split(',').map((x) => x.trim()).filter(Boolean);
        const comments = rows.slice(-50).map((row) => {
          const status = val(row, 'trailStatusField');
          const raw = val(row, 'trailTextField');
          const text = /<[a-z][\s\S]*>/i.test(raw) ? htmlToText(raw) : raw;
          const more = extras.map((k) => [k, get(row, k)]).filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '').map(([k, v]) => `- ${k}: ${String(v).trim()}`);
          const author = val(row, 'trailAuthorField');
          return {
            author: (author || status || 'Update').slice(0, 80), created: val(row, 'trailDateField'),
            body: [author && status ? `Status: ${status}` : '', text, ...more].filter(Boolean).join('\n').slice(0, 3000),
          };
        });
        return comments.length ? { ...ticket, comments } : ticket;
      } catch (e) {
        return { ...ticket, description: `${ticket.description || ''}\n\n(Ticket trail could not be loaded: ${String(e.message).slice(0, 200)})`.trim() };
      }
    },
    slim(ctx, t) {
      const f = (k) => get(t, this.o(ctx, k));
      const id = String(f('idField') ?? '');
      const keyVal = this.o(ctx, 'keyField') ? f('keyField') : '';
      const desc = f('descriptionField');
      let description = typeof desc === 'string' ? (/<[a-z][\s\S]*>/i.test(desc) ? htmlToText(desc) : desc) : desc ? JSON.stringify(desc) : '';
      const extra = String(this.o(ctx, 'extraFields') || '').split(',').map((x) => x.trim()).filter(Boolean)
        .map((k) => [k, get(t, k)]).filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
        .map(([k, v]) => `- ${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v).trim()}`);
      if (extra.length) description = [description.trim(), '', 'Details:', ...extra].join('\n').trim();
      return { id, key: `${this.o(ctx, 'keyPrefix') || ''}${keyVal !== undefined && keyVal !== null && String(keyVal) !== '' ? String(keyVal) : id}`, summary: String(f('titleField') ?? ''), description,
        status: String(f('statusField') ?? ''), updatedAt: f('updatedField') || null, url: typeof f('urlField') === 'string' ? f('urlField') : '' };
    },
  },
};

// ---------- requests ----------
function context(conn) {
  const provider = PROVIDERS[conn.provider];
  if (!provider) throw httpError(400, `Unknown ticket system "${conn.provider}"`);
  const baseUrl = auth.safeUrl(conn.baseUrl);
  if (!baseUrl) throw httpError(400, `${conn.name}: the base URL must be https`);
  const base = baseUrl.href.replace(/\/+$/, '');
  const missing = auth.missingFields(conn.auth);
  if (missing.length) throw httpError(400, `${conn.name}: set ${missing.join(', ')} in Settings → Ticket connections`);

  async function req(pathAndQuery, { method = 'GET', query = {}, body, raw, contentType, extraHeaders, timeoutMs = 20000 } = {}) {
    if (!String(pathAndQuery).startsWith('/')) throw httpError(400, 'API paths must start with "/"');
    const url = new URL(base + pathAndQuery);
    // Never let a path or template leave the configured server.
    if (url.origin !== baseUrl.origin || !url.pathname.startsWith(baseUrl.pathname.replace(/\/+$/, ''))) throw httpError(400, 'Path leaves the configured base URL');
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') url.searchParams.set(k, v);
    const headers = { Accept: 'application/json', ...(provider.headers || {}), ...(extraHeaders || {}) };
    if (body) headers['Content-Type'] = 'application/json';
    if (raw) headers['Content-Type'] = contentType || 'application/octet-stream';
    await auth.apply(conn, url, headers);
    let res;
    try {
      res = await net.request(url, { method, headers, body: raw || (body ? JSON.stringify(body) : undefined), timeoutMs, ca: conn.tls?.caPem });
    } catch (e) {
      throw httpError(502, net.explain(e, conn.name));
    }
    if (res.status === 204) return [];
    if (res.status === 401 || res.status === 403) {
      if (auth.usesCachedToken(conn)) auth.forgetToken(conn.id); // a fresh token (or login) on the next call
      throw httpError(res.status, `${conn.name} rejected the credentials (${res.status}), or this account cannot see that ${provider.scopeLabel.toLowerCase()}.`);
    }
    if (res.status === 404) throw httpError(404, `${conn.name} returned 404: check the base URL, ${provider.scopeLabel.toLowerCase()} and ticket ID.`);
    if (res.status === 410) throw httpError(502, `${conn.name} says this API endpoint no longer exists (410). Check the deployment option.`);
    if (!res.ok) throw httpError(502, `${conn.name} error ${res.status}: ${(await res.text()).slice(0, 200)}`);
    try { return await res.json(); } catch { throw httpError(502, `${conn.name} did not return JSON: check the base URL`); }
  }
  return { provider, conn, base, req };
}

function checkScope(provider, scope) {
  const s = String(scope || '').trim();
  if (!s) throw httpError(400, `This project has no ${provider.scopeLabel.toLowerCase()} for its ticket system. Set it on the Projects page.`);
  if (provider.scopeRe && !provider.scopeRe.test(s)) throw httpError(400, `"${s}" is not a valid ${provider.scopeLabel.toLowerCase()} (${provider.scopeHint})`);
  return s;
}

function checkId(provider, id) {
  const s = String(id || '').trim();
  if (!provider.idRe.test(s)) throw httpError(400, `"${s}" is not a valid ${provider.label} ticket ID`);
  return s;
}

const listScopes = async (conn) => { const ctx = context(conn); return ctx.provider.listScopes(ctx); };

async function listTickets(conn, scope, { filter, cursor } = {}) {
  const ctx = context(conn);
  const p = ctx.provider;
  const f = p.filters.some((x) => x.value === filter) ? filter : p.filters[0].value;
  if (cursor !== undefined && cursor !== null && String(cursor).length > 2000) throw httpError(400, 'Bad page cursor');
  return p.listTickets(ctx, checkScope(p, scope), { filter: f, cursor: cursor || null });
}

/**
 * Tickets for polling. Jira applies status / type / assignee / label filters in JQL; other ticket systems return their
 * first page of open tickets (those filters are Jira-only, see `note`).
 */
async function pollTickets(conn, scope, filters = {}) {
  const ctx = context(conn);
  const p = ctx.provider;
  const s = checkScope(p, scope);
  if (p.pollTickets) return p.pollTickets(ctx, s, filters);
  // "Start work only for these statuses" set: poll all tickets; the poller keeps only those statuses (e.g. Under Process
  // and Pending At Technical Team, which one Open filter value cannot cover).
  const all = workStatuses(conn).length && p.filters.some((x) => x.value === 'all');
  const page = await p.listTickets(ctx, s, { filter: all ? 'all' : p.filters[0].value, cursor: null });
  const used = ['statuses', 'types', 'labels'].some((k) => filters[k]?.length) || filters.assignee;
  return { items: page.items, note: used ? `Status / type / assignee / label filters work with Jira only; ${p.label} returns its open tickets.` : '' };
}

async function getTicket(conn, scope, id) {
  const ctx = context(conn);
  return ctx.provider.getTicket(ctx, checkScope(ctx.provider, scope), checkId(ctx.provider, id));
}

/** A ticket from a list (polling) with its trail added, for providers that have one; otherwise the ticket as it is. */
async function withTrail(conn, scope, ticket) {
  const ctx = context(conn);
  return ctx.provider.withTrail ? ctx.provider.withTrail(ctx, scope, ticket) : ticket;
}

/** The statuses a connection allows work on ("Start work only for status"), lower-cased; empty = any status. */
function workStatuses(conn) {
  return String(conn?.options?.workStatuses || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
}

/** null when work may start on this ticket, else the reason it may not (its status is not one of the allowed ones). */
function workBlocked(conn, ticket) {
  const allowed = workStatuses(conn);
  if (!allowed.length) return null;
  const status = String(ticket?.status || '').trim();
  if (allowed.includes(status.toLowerCase())) return null;
  return `${ticket?.key || ticket?.id || 'This ticket'} is "${status || 'no status'}": work starts only for ${conn.options.workStatuses}. Change it in Settings → Ticket connections → ${conn.name} → Start work only for these statuses`;
}

function ticketToStory(t, providerLabel) {
  const talk = t.comments?.length
    ? ['', `## Discussion / trail on the ticket (${t.comments.length} comment${t.comments.length > 1 ? 's' : ''}, oldest first)`,
      ...t.comments.map((c) => `### ${c.author} · ${String(c.created).slice(0, 16).replace('T', ' ')}\n${c.body || '(empty)'}`)]
    : [];
  return [`${providerLabel} ticket ${t.key}: ${t.summary}`, '', t.description || '(no description)', ...talk, '', t.url ? `Ticket link: ${t.url}` : ''].join('\n').trim();
}

/** Attach files to a ticket (Jira only for now). files: [{ name, data: Buffer, type }] */
async function addAttachments(conn, scope, id, files) {
  const ctx = context(conn);
  if (!ctx.provider.addAttachments) throw httpError(400, `Attaching files is supported for Jira only, not ${ctx.provider.label}`);
  return ctx.provider.addAttachments(ctx, checkScope(ctx.provider, scope), checkId(ctx.provider, id), files);
}

/** Move a ticket to a status (Jira only for now). */
async function transition(conn, scope, id, status) {
  const ctx = context(conn);
  if (!ctx.provider.transition) throw httpError(400, `Changing the status is supported for Jira only, not ${ctx.provider.label}`);
  return ctx.provider.transition(ctx, checkScope(ctx.provider, scope), checkId(ctx.provider, id), status);
}
/** Status names of the project (Jira only; [] otherwise). */
async function statuses(conn, scope) {
  const ctx = context(conn);
  return ctx.provider.statuses ? ctx.provider.statuses(ctx, checkScope(ctx.provider, scope)) : [];
}

/** A call to a connection's API (e.g. a GitHub / GitLab connection used to open pull requests), with its auth. */
async function apiCall(conn, method, pathAndQuery, { body, query } = {}) {
  const ctx = context(conn);
  return ctx.req(pathAndQuery, { method, body, query });
}

/** Post a comment on a ticket (Jira only for now). */
async function addComment(conn, scope, id, text) {
  const ctx = context(conn);
  if (!ctx.provider.addComment) throw httpError(400, `Posting comments is not supported for ${ctx.provider.label}`);
  return ctx.provider.addComment(ctx, checkScope(ctx.provider, scope), checkId(ctx.provider, id), String(text).slice(0, 20000));
}

/** Provider metadata for the browser. */
function describe() {
  return Object.fromEntries(Object.entries(PROVIDERS).map(([id, p]) => [id, {
    label: p.label, defaultBaseUrl: p.defaultBaseUrl, authTypes: p.authTypes, defaultAuth: p.defaultAuth, authDefaults: p.authDefaults || {},
    authHint: p.authHint, scopeLabel: p.scopeLabel, scopeHint: p.scopeHint, filters: p.filters, options: p.options || [],
  }]));
}

module.exports = { PROVIDERS, listScopes, listTickets, pollTickets, getTicket, addComment, addAttachments, apiCall, transition, statuses, ticketToStory, workBlocked, withTrail, describe, auth, htmlToText, adfToText };
