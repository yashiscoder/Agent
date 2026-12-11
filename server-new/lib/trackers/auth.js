// Authentication methods for ticket-system connections. A connection picks one; its provider lists which it allows.
// Secret fields are stored only in server/data/settings.json and never sent back to the browser.

const AUTH_TYPES = {
  none: { label: 'No authentication (public)', fields: [] },
  apiKeySecret: {
    label: 'API key + secret (two headers)',
    fields: [
      { key: 'keyHeader', label: 'Key header name', default: 'X-Api-Key', header: true },
      { key: 'apiKey', label: 'API key', secret: true },
      { key: 'secretHeader', label: 'Secret header name', default: 'X-Api-Secret', header: true },
      { key: 'apiSecret', label: 'API secret', secret: true },
    ],
  },
  bearer: { label: 'Bearer token / personal access token', fields: [{ key: 'token', label: 'Token', secret: true }] },
  basic: {
    label: 'Basic (username + password or API token)',
    fields: [{ key: 'username', label: 'Username / email', optional: true }, { key: 'password', label: 'Password / API token', secret: true }],
  },
  header: {
    label: 'Custom header',
    fields: [{ key: 'headerName', label: 'Header name', default: 'Authorization', header: true }, { key: 'headerValue', label: 'Header value', secret: true }],
  },
  query: {
    label: 'Token in the query string',
    fields: [{ key: 'paramName', label: 'Query parameter', default: 'api_key', param: true }, { key: 'paramValue', label: 'Value', secret: true }],
  },
  oauth2: {
    label: 'OAuth 2.0 client credentials',
    fields: [
      { key: 'tokenUrl', label: 'Token URL', url: true },
      { key: 'clientId', label: 'Client ID' },
      { key: 'clientSecret', label: 'Client secret', secret: true },
      { key: 'scope', label: 'Scope', optional: true },
    ],
  },
  // Generic "log in first, then send the token": POST a JSON body (with the user name and password filled in) to a login
  // URL, read the token from a response header or a JSON field, and send it on every API call. Fits e.g. the KD SSO API:
  //   POST https://kdhteapi.rajasthan.gov.in/Api/api/SSO/Login  {"UserName":…,"Password":…,"DepartmentID":0}
  //   → response header X-AuthToken: <JWT>  → later calls send Authorization: Bearer <JWT>
  loginToken: {
    label: 'Login request (token from the login response)',
    fields: [
      { key: 'loginUrl', label: 'Login URL', url: true, hint: 'POST endpoint, e.g. https://kdhteapi.rajasthan.gov.in/Api/api/SSO/Login' },
      { key: 'username', label: 'User name / SSO ID' },
      { key: 'password', label: 'Password', secret: true },
      { key: 'loginBody', label: 'Login JSON body', json: true, default: '{"UserName":"{{username}}","Password":"{{password}}","DepartmentID":0}',
        hint: '{{username}} and {{password}} are filled in (JSON-escaped)' },
      { key: 'loginHeaders', label: 'Extra login headers', optional: true, headerList: true,
        hint: 'Name: value pairs separated by ";", e.g. x-frontend-url: https://kdhte.rajasthan.gov.in/login; Referer: https://kdhte.rajasthan.gov.in/' },
      { key: 'tokenFrom', label: 'Where the token is', default: 'header:x-authtoken', tokenSource: true,
        hint: 'header:<name> or json:<path> (e.g. json:data.token); several, comma-separated, are tried in order' },
      { key: 'tokenHeader', label: 'Send the token in header', default: 'Authorization', header: true },
      { key: 'tokenPrefix', label: 'Token prefix', default: 'Bearer', hint: 'Sent as "<prefix> <token>"; "none" sends the token alone' },
      { key: 'tokenTtlMin', label: 'Reuse the token for (minutes)', default: '30', hint: 'Used when the token is not a JWT with an expiry' },
    ],
  },
};

const httpError = (status, message) => Object.assign(new Error(message), { status });
const HEADER_RE = /^[A-Za-z0-9-]{1,64}$/;
const PARAM_RE = /^[A-Za-z0-9_.-]{1,64}$/;

/** https anywhere; plain http only for this machine (local test servers). */
function safeUrl(value) {
  let u;
  try { u = new URL(String(value || '').trim()); } catch { return null; }
  if (u.username || u.password) return null;
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  return u;
}

/**
 * Validate and merge submitted auth fields into the stored auth.
 * A blank secret keeps the stored one (only when the auth type did not change).
 */
function mergeAuth(stored, body, allowed) {
  const type = String(body?.type || stored?.type || '');
  if (!AUTH_TYPES[type]) throw httpError(400, `Unknown auth type "${type}"`);
  if (!allowed.includes(type)) throw httpError(400, `This ticket system does not support "${AUTH_TYPES[type].label}"`);
  const prev = stored?.type === type ? stored : {};
  const out = { type };
  for (const f of AUTH_TYPES[type].fields) {
    let v = body?.[f.key];
    v = typeof v === 'string' ? v.trim() : '';
    if (/[\r\n]/.test(v)) throw httpError(400, `${f.label} must be a single line`);
    if (!v) {
      if (f.secret) v = prev[f.key] || '';                                    // blank secret = keep the saved one
      else if (body?.[f.key] === undefined) v = prev[f.key] || f.default || ''; // not sent = keep
      else v = f.default || '';                                               // cleared = back to the default
    }
    if (f.header && v && !HEADER_RE.test(v)) throw httpError(400, `${f.label}: only letters, digits and "-"`);
    if (f.param && v && !PARAM_RE.test(v)) throw httpError(400, `${f.label}: only letters, digits, "_", "." and "-"`);
    if (f.url && v && !safeUrl(v)) throw httpError(400, `${f.label} must be an https URL`);
    if (f.json && v) loginBodyOf(v, 'x', 'x'); // throws 400 when it is not a JSON object
    if (f.headerList && v) parseHeaderList(v);
    if (f.tokenSource && v) parseTokenSources(v);
    if (f.key === 'tokenTtlMin' && v && !(Number(v) >= 1 && Number(v) <= 1440)) throw httpError(400, `${f.label}: a number of minutes from 1 to 1440`);
    if (v.length > 4000) throw httpError(400, `${f.label} is too long`);
    out[f.key] = v;
  }
  return out;
}

/** Browser view: non-secret fields as-is, secrets only as "<key>Set: true/false". */
function publicAuth(auth) {
  const def = AUTH_TYPES[auth?.type];
  if (!def) return { type: 'none' };
  const out = { type: auth.type };
  for (const f of def.fields) {
    if (f.secret) out[`${f.key}Set`] = Boolean(auth[f.key]);
    else out[f.key] = auth[f.key] || '';
  }
  return out;
}

/** Missing required secrets, for a friendly error before calling the remote API. */
function missingFields(auth) {
  const def = AUTH_TYPES[auth?.type];
  if (!def) return ['auth type'];
  return def.fields.filter((f) => !f.optional && !auth[f.key]).map((f) => f.label);
}

// ---------- OAuth 2.0 client credentials (tokens cached until shortly before they expire) ----------
const tokenCache = new Map(); // connection id -> { token, exp, sig }

async function oauthToken(connId, a, ca) {
  const sig = `${a.tokenUrl}|${a.clientId}|${a.clientSecret}|${a.scope}`;
  const hit = tokenCache.get(connId);
  if (hit && hit.sig === sig && hit.exp > Date.now() + 30e3) return hit.token;
  const url = safeUrl(a.tokenUrl);
  if (!url) throw httpError(400, 'OAuth token URL must be https');
  const form = new URLSearchParams({ grant_type: 'client_credentials', client_id: a.clientId, client_secret: a.clientSecret });
  if (a.scope) form.set('scope', a.scope);
  let res;
  try {
    res = await require('../net').request(url, {
      method: 'POST', body: form, timeoutMs: 20000, ca,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    });
  } catch (e) { throw httpError(502, require('../net').explain(e, 'the OAuth token URL')); }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw httpError(res.status === 400 || res.status === 401 ? 401 : 502, `OAuth token request failed (${res.status}${body.error ? `: ${body.error}` : ''})`);
  tokenCache.set(connId, { token: body.access_token, exp: Date.now() + (Number(body.expires_in) || 3600) * 1000, sig });
  return body.access_token;
}
const forgetToken = (connId) => tokenCache.delete(connId);

// ---------- generic login request (token taken from the login response, cached) ----------
const FORBIDDEN_LOGIN_HEADERS = new Set(['host', 'content-length', 'content-type', 'transfer-encoding', 'connection', 'cookie']);

/** The login body template with the user name and password filled in (JSON-escaped). Throws 400 when it is not JSON. */
function loginBodyOf(template, username, password) {
  const esc = (v) => JSON.stringify(String(v ?? '')).slice(1, -1);
  const text = String(template || '').replace(/\{\{\s*(username|password)\s*\}\}/g, (_, k) => esc(k === 'username' ? username : password));
  let body;
  try { body = JSON.parse(text); } catch (e) { throw httpError(400, `Login JSON body is not valid JSON (${e.message})`); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'Login JSON body must be a JSON object');
  return text;
}

/** "Name: value; Name2: value" → { Name: value, … }. Throws 400 on a bad or forbidden header. */
function parseHeaderList(text) {
  const out = {};
  for (const part of String(text || '').split(';').map((x) => x.trim()).filter(Boolean)) {
    const i = part.indexOf(':');
    const name = i > 0 ? part.slice(0, i).trim() : '';
    const value = i > 0 ? part.slice(i + 1).trim() : '';
    if (!HEADER_RE.test(name)) throw httpError(400, `Extra login headers: "${part}" is not "Name: value"`);
    if (FORBIDDEN_LOGIN_HEADERS.has(name.toLowerCase())) throw httpError(400, `Extra login headers: ${name} is set by the server`);
    if (!value || /[\x00-\x1f\x7f]/.test(value) || value.length > 1000) throw httpError(400, `Extra login headers: bad value for ${name}`);
    out[name] = value;
  }
  return out;
}

/** "header:x-authtoken, json:data.token" → [{ kind, name }]. Throws 400 on a bad entry. */
function parseTokenSources(text) {
  const list = String(text || '').split(',').map((x) => x.trim()).filter(Boolean).map((s) => {
    const m = /^(header|json):(.+)$/i.exec(s);
    const kind = m?.[1].toLowerCase(), name = m?.[2].trim();
    if (!m || (kind === 'header' && !HEADER_RE.test(name)) || (kind === 'json' && !/^[A-Za-z0-9_$.-]{1,200}$/.test(name))) {
      throw httpError(400, `Where the token is: "${s}" must be header:<name> or json:<path>`);
    }
    return { kind, name };
  });
  if (!list.length) throw httpError(400, 'Where the token is: give at least one header:<name> or json:<path>');
  return list;
}

/** Expiry of a JWT (ms), or 0 when the token is not a JWT with "exp". */
function jwtExpiry(token) {
  try {
    const exp = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8')).exp;
    return Number.isFinite(exp) ? exp * 1000 : 0;
  } catch { return 0; }
}

/** Value at a dot path (case-insensitive keys, so "data.token" also finds "Data.Token"). */
function pathGet(obj, dotted) {
  let cur = obj;
  for (const key of dotted.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    const hit = Object.keys(cur).find((k) => k === key) ?? Object.keys(cur).find((k) => k.toLowerCase() === key.toLowerCase());
    cur = hit === undefined ? undefined : cur[hit];
  }
  return cur;
}

/**
 * Log in and return a token. Generic: POST the JSON body to loginUrl, then read the token from the first source that
 * has one (a response header such as X-AuthToken, or a JSON field). Cached per connection until it expires (JWT "exp",
 * else tokenTtlMin), and refreshed after a 401/403 (see forgetToken). The token is never logged or returned to the browser.
 */
async function loginToken(connId, a, ca) {
  const sig = ['loginUrl', 'username', 'password', 'loginBody', 'loginHeaders', 'tokenFrom'].map((k) => a[k]).join('|');
  const hit = tokenCache.get(connId);
  if (hit && hit.sig === sig && hit.exp > Date.now() + 30e3) return hit.token;
  const url = safeUrl(a.loginUrl);
  if (!url) throw httpError(400, 'Login URL must be https');
  const net = require('../net');
  let res;
  try {
    res = await net.request(url, {
      method: 'POST', timeoutMs: 20000, ca,
      body: loginBodyOf(a.loginBody || AUTH_TYPES.loginToken.fields.find((f) => f.key === 'loginBody').default, a.username, a.password),
      headers: { Accept: 'application/json, text/plain, */*', ...parseHeaderList(a.loginHeaders), 'Content-Type': 'application/json' },
    });
  } catch (e) { throw httpError(502, net.explain(e, 'the login URL')); }
  const text = await res.text().catch(() => '');
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON: header sources may still work */ }
  if (!res.ok) {
    const why = body && typeof body === 'object' ? String(body.Message ?? body.message ?? body.error ?? '').slice(0, 200) : '';
    throw httpError(res.status === 400 || res.status === 401 || res.status === 403 ? 401 : 502, `Login failed (${res.status}${why ? `: ${why}` : ''})`);
  }
  let token = '';
  for (const s of parseTokenSources(a.tokenFrom || 'header:x-authtoken')) {
    const v = s.kind === 'header' ? res.headers.get(s.name) : body && pathGet(body, s.name);
    if (typeof v === 'string' && v.trim()) { token = v.trim().replace(/^Bearer\s+/i, ''); break; }
  }
  if (!token) {
    // The login answered 200 but without a token: usually wrong credentials reported in the body, or the wrong source.
    const why = body && typeof body === 'object' ? String(body.Message ?? body.message ?? '').slice(0, 200) : '';
    throw httpError(401, `Login returned no token at "${a.tokenFrom || 'header:x-authtoken'}"${why ? ` (${why})` : ''}: check the credentials and "Where the token is"`);
  }
  if (/[\r\n]/.test(token) || token.length > 16000) throw httpError(502, 'The login returned an unusable token');
  const ttl = Math.min(Math.max(Number(a.tokenTtlMin) || 30, 1), 1440) * 60e3;
  tokenCache.set(connId, { token, exp: jwtExpiry(token) || Date.now() + ttl, sig });
  return token;
}

/** The header value for a token: "<prefix> <token>", or the token alone when the prefix is "none" (or empty). */
const withPrefix = (prefix, token) => (!prefix || /^none$/i.test(prefix) ? token : `${prefix} ${token}`);

/** Add the connection's credentials to an outgoing request (headers object and URL are modified). */
async function apply(conn, url, headers) {
  const a = conn.auth || { type: 'none' };
  switch (a.type) {
    case 'apiKeySecret':
      headers[a.keyHeader || 'X-Api-Key'] = a.apiKey;
      headers[a.secretHeader || 'X-Api-Secret'] = a.apiSecret;
      break;
    case 'bearer': headers.Authorization = `Bearer ${a.token}`; break;
    case 'basic': headers.Authorization = `Basic ${Buffer.from(`${a.username || ''}:${a.password}`).toString('base64')}`; break;
    case 'header': headers[a.headerName || 'Authorization'] = a.headerValue; break;
    case 'query': url.searchParams.set(a.paramName || 'api_key', a.paramValue); break;
    case 'oauth2': headers.Authorization = `Bearer ${await oauthToken(conn.id, a, conn.tls?.caPem)}`; break;
    case 'loginToken': headers[a.tokenHeader || 'Authorization'] = withPrefix(a.tokenPrefix ?? 'Bearer', await loginToken(conn.id, a, conn.tls?.caPem)); break;
    default: break;
  }
}

/** Auth types whose token is fetched by the server (dropped from the cache after a 401/403 so the next call logs in again). */
const usesCachedToken = (conn) => ['oauth2', 'loginToken'].includes(conn?.auth?.type);

/** Types for the browser: labels and field definitions (no values). */
const describe = () => Object.fromEntries(Object.entries(AUTH_TYPES).map(([id, t]) => [id, { label: t.label, fields: t.fields }]));

module.exports = { AUTH_TYPES, mergeAuth, publicAuth, missingFields, apply, forgetToken, usesCachedToken, loginToken, describe, safeUrl };
