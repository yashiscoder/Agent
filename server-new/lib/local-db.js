// AGENTOVIX .NET: ONE sandbox database for every agent, the same for checking and for testing.
//
// The connection is set in ONE place: server-new/project.config.json → "database" (git-ignored, read again for every agent
// turn, so an edit needs no restart). Every Claude session the server starts gets it as environment variables:
//   ConnectionStrings__DbConnection   read FIRST by DB/KD.DbTools (KD.DbReader: what triage, investigator and developer check
//                                     data and SPs with) and by KDBE (`dotnet run`: what the playwright-tester tests against),
//                                     so checking and testing always use the same connection string, never appsettings.json
//   SQLCMDSERVER / SQLCMDDBNAME / SQLCMDUSER / SQLCMDPASSWORD   sqlcmd defaults -> no password on a command line
// Fallback, only when project.config.json has no "database": <workspace>/config/local-db.json (the file KD.DbReader also
// reads by itself in a plain `claude` session). When both exist and disagree, the central setting wins and the run says so.
// A *_Live database or a denied (production) server is refused: agents then get no DB variables and the run log says why.

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { CONFIG_FILE } = require('./single-project');
const secure = require('./secure-store');

const FILE = path.join('config', 'local-db.json');
const CENTRAL = 'project.config.json "database"';
const FORBIDDEN_DB = /_live\b|^live$/i;
// Production servers (also refused by KD.DbReader and denied in the kit's .claude/settings.json). More via "denyServers".
const DEFAULT_DENY = ['192.168.10.23']; // 172.18.177.221 is the team's own non-production copy (Kaushal_Darpan_Live), allowed
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const DB_VARS = ['ConnectionStrings__DbConnection', 'SQLCMDSERVER', 'SQLCMDDBNAME', 'SQLCMDUSER', 'SQLCMDPASSWORD', 'KD_DB_APPROVED', 'KD_DB_ALLOW_LIVE_NAME'];

/** Parse "Key=Value; Key2=Value2" (ADO.NET connection string) into a lower-cased key map. */
function parseConn(s) {
  const out = {};
  for (const part of String(s || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  return out;
}

/** A connection-string value: quoted when it holds ; or quotes (ADO.NET rules), so a password cannot add options. */
const quoteValue = (v) => (/[;"'=]|^\s|\s$/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));

const hostOf = (server) => String(server || '').split(/[,\\]/)[0].replace(/^tcp:/i, '').trim().toLowerCase();

/**
 * { env, summary, server, database } from one config object ({ server, database, user, password | passwordEnv,
 * connectionString, denyServers }), or { env: {}, error }. label names the source in messages.
 */
function fromConfig(j, label) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { env: {}, error: `${label} must be an object with "server" and "database"` };
  const c = parseConn(j.connectionString);
  const server = String(j.server || c.server || c['data source'] || '').trim();
  const database = String(j.database || c.database || c['initial catalog'] || '').trim();
  const user = String(j.user || c['user id'] || c.uid || '').trim();
  const passwordEnv = String(j.passwordEnv || '').trim();
  if (passwordEnv && !ENV_NAME.test(passwordEnv)) return { env: {}, error: `${label}: "passwordEnv" must be an environment variable name` };
  let password;
  try {
    // The example's placeholder counts as not set; a password saved from the app is encrypted (enc:v1:…, secure-store.js).
    const given = (v) => (v && !/^<password>$/i.test(String(v)) ? secure.decrypt(String(v), `the database password in ${label}`) : '');
    password = given(j.password) || (passwordEnv ? process.env[passwordEnv] || '' : '') || given(c.password) || given(c.pwd);
  } catch (e) { return { env: {}, error: `${label}: ${e.message}` }; }
  if (!server || !database) return { env: {}, error: `${label} needs "server" and "database" (or a "connectionString" with both)` };
  // "allowLiveName": the person marked it as their own non-production copy whose name merely contains "Live" (the
  // checkbox in Edit project). It lifts the NAME check only: the production servers below stay refused.
  const liveName = FORBIDDEN_DB.test(database);
  if (liveName && j.allowLiveName !== true) return { env: {}, error: `${label} names the database "${database}": a Live database is never allowed for agents. If it is your own local, non-production copy, tick "Not production: allow a name with Live" (allowLiveName)` };
  const deny = [...DEFAULT_DENY, ...(Array.isArray(j.denyServers) ? j.denyServers : [])].map(hostOf);
  if (deny.includes(hostOf(server))) return { env: {}, error: `${label} names the server ${server}: it is a production server, never allowed for agents` };
  if (user && !password) return { env: {}, error: `${label} has a user but no password${passwordEnv ? ` (the environment variable ${passwordEnv} is not set for the server)` : ': fill in "password" (or "passwordEnv")'}` };
  // A saved connection string keeps its own options; its password is stored apart (encrypted) as "Password=<password>".
  const conn = j.connectionString
    ? String(j.connectionString).replace(/<password>/gi, () => quoteValue(password))
    : `Server=${server}; Database=${database}; ${user ? `User Id=${user}; Password=${quoteValue(password)};` : 'Integrated Security=True;'} MultipleActiveResultSets=true;TrustServerCertificate=True;Max Pool Size=1000;`;
  // The connection string must agree with server/database, so no field can quietly point somewhere else.
  const cs = parseConn(conn);
  if ((cs.server || cs['data source'] || '').trim() !== server || (cs.database || cs['initial catalog'] || '').trim() !== database) {
    return { env: {}, error: `${label}: "connectionString" points at another server/database than "server"/"database"` };
  }
  const env = {
    ConnectionStrings__DbConnection: conn,
    SQLCMDSERVER: server,
    SQLCMDDBNAME: database,
    ...(user ? { SQLCMDUSER: user } : {}),
    ...(password ? { SQLCMDPASSWORD: password } : {}),
    // The one database the project approved, so agents can check the connection against it (CLAUDE.kit.md 1a).
    KD_DB_APPROVED: `${server} / ${database}`,
    // KD.DbReader and the agents accept a "Live" name only with this flag (never the production servers).
    ...(liveName ? { KD_DB_ALLOW_LIVE_NAME: '1' } : {}),
  };
  return { env, summary: `${server} / ${database}`, server, database, liveName };
}

/** The central setting: { cfg } (null when project.config.json has no "database"), or { error }. */
function readCentral() {
  let j;
  try { j = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (e) {
    return e.code === 'ENOENT' ? { cfg: null } : { error: `project.config.json is not valid JSON (${e.message})` };
  }
  return { cfg: j && j.database ? j.database : null };
}

/** The workspace file: { cfg } (null when missing), or { error }. */
function readWorkspaceFile(repo) {
  try { return { cfg: JSON.parse(fs.readFileSync(path.join(repo || '', FILE), 'utf8')) }; } catch (e) {
    return e.code === 'ENOENT' ? { cfg: null } : { error: `${FILE} is not valid JSON (${e.message})` };
  }
}

/**
 * The database for the agents of a workspace: { env, summary, source, warning? }, { env, error } or { env, missing: true }.
 * When nothing usable is configured, env blanks the DB variables, so an agent never inherits one from the server's own
 * environment (KDBE would then use it, or fall back to appsettings.json, which may point at Live).
 */
function forRepo(repo) {
  const blank = Object.fromEntries(DB_VARS.filter((k) => process.env[k] !== undefined).map((k) => [k, '']));
  const central = readCentral();
  if (central.error) return { env: blank, error: central.error };
  const file = readWorkspaceFile(repo);
  if (central.cfg) {
    const r = fromConfig(central.cfg, CENTRAL);
    if (r.error) return { env: blank, error: r.error };
    let warning = '';
    if (file.cfg) {
      const f = fromConfig(file.cfg, FILE);
      if (f.error || hostOf(f.server) !== hostOf(r.server) || f.database.toLowerCase() !== r.database.toLowerCase()) {
        warning = `${FILE} in the workspace points at ${f.summary || 'an invalid database'}, but agents use ${r.summary} from ${CENTRAL} (the central setting). Align or delete ${FILE}, or a plain \`claude\` session will check another database than the one the agents test with.`;
      }
    }
    return { env: r.env, summary: r.summary, source: CENTRAL, liveName: r.liveName, ...(warning ? { warning } : {}) };
  }
  if (file.error) return { env: blank, error: file.error };
  if (file.cfg) {
    const r = fromConfig(file.cfg, FILE);
    return r.error ? { env: blank, error: r.error } : { env: r.env, summary: r.summary, source: FILE, liveName: r.liveName };
  }
  return { env: blank, missing: true };
}

/** A claude-agents-kit workspace (it has the read-only DB tool), where agents need the sandbox database. */
const needsDb = (repo) => fs.existsSync(path.join(repo || '', 'DB', 'KD.DbTools'));

// ---------- the app's "Sandbox database" section (Edit project) ----------
// It reads and writes the same project.config.json "database" block: still ONE place. The password never goes to the
// browser ("passwordSet" only) and is written encrypted (secure-store.js); a hand-typed plaintext password still works.

const httpError = (status, message) => Object.assign(new Error(message), { status });
const DEFAULT_COMMENT = 'The ONE sandbox database for checking (KD.DbReader) and testing (KDBE). Edit it here or in the app (Edit project → Sandbox database); the password is stored encrypted when saved from the app.';
const PWD_RE = /(^|;)(\s*)(password|pwd)(\s*=\s*)("(?:[^"]|"")*"|[^;]*)/i;
const unquote = (v) => { const s = String(v).trim(); return /^".*"$/.test(s) ? s.slice(1, -1).replace(/""/g, '"') : s; };
/** The connection string without its password (shown in the app and saved to the file). */
const maskConn = (cs) => String(cs || '').replace(PWD_RE, (m, a, b, k, eq) => `${a}${b}Password${eq}<password>`);

function readConfigFile() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw httpError(400, `project.config.json is not valid JSON (${e.message}): fix the file first`);
  }
}

const cleanText = (v, max, what) => {
  const s = String(v ?? '').trim();
  if (s.length > max || /[\u0000-\u001f]/.test(s)) throw httpError(400, `${what} is invalid`);
  return s;
};

/** The "database" block for a form body ({ server, database, user, password, clearPassword, passwordEnv, connectionString }). */
function configFromBody(body, prev = {}) {
  if (!body || typeof body !== 'object') throw httpError(400, 'Send the database settings as an object');
  let connectionString = cleanText(body.connectionString, 1500, 'The connection string');
  let password = typeof body.password === 'string' ? body.password : '';
  if (password.length > 500 || /[\r\n]/.test(password)) throw httpError(400, 'The password is invalid');
  // A password typed inside the connection string is taken out of it and stored apart (encrypted).
  const m = PWD_RE.exec(connectionString);
  if (m && !/^<password>$/i.test(unquote(m[5]))) { password ||= unquote(m[5]); }
  if (connectionString) connectionString = maskConn(connectionString);
  if (!password && body.clearPassword !== true) password = prev.password || '';
  const c = parseConn(connectionString);
  const cfg = {
    _comment: prev._comment || DEFAULT_COMMENT,
    server: cleanText(body.server, 200, 'Server') || c.server || c['data source'] || '',
    database: cleanText(body.database, 128, 'Database') || c.database || c['initial catalog'] || '',
    user: cleanText(body.user, 128, 'User') || c['user id'] || c.uid || '',
    password: password ? secure.encrypt(password) : '',
    passwordEnv: cleanText(body.passwordEnv ?? prev.passwordEnv, 64, 'Password environment variable'),
    denyServers: Array.isArray(prev.denyServers) && prev.denyServers.length ? prev.denyServers : DEFAULT_DENY,
    ...(connectionString ? { connectionString } : {}),
  };
  // The "Not production" checkbox: kept as it was when the form does not send it.
  if (body.allowLiveName !== undefined ? body.allowLiveName === true : prev.allowLiveName === true) cfg.allowLiveName = true;
  return cfg;
}

/** For the app: the saved settings (no password) and whether agents can use them right now. */
function publicCentral(repo) {
  let d = null, fileError = '';
  try { d = readConfigFile().database || null; } catch (e) { fileError = e.message; }
  const st = forRepo(repo);
  return {
    file: path.basename(CONFIG_FILE),
    configured: Boolean(d),
    server: String(d?.server || ''), database: String(d?.database || ''), user: String(d?.user || ''),
    passwordSet: Boolean(d?.password && !/^<password>$/i.test(String(d.password))),
    passwordEnv: String(d?.passwordEnv || ''),
    connectionString: maskConn(d?.connectionString || ''),
    allowLiveName: d?.allowLiveName === true,
    denyServers: (Array.isArray(d?.denyServers) && d.denyServers.length ? d.denyServers : DEFAULT_DENY).map(String),
    status: { summary: st.summary || '', source: st.source || '', error: fileError || st.error || '', warning: st.warning || '', missing: Boolean(st.missing) },
  };
}

/** Save the form into project.config.json "database" (validated first; { remove: true } deletes the block). */
function saveCentral(body) {
  const j = readConfigFile();
  if (body?.remove === true) delete j.database;
  else {
    const cfg = configFromBody(body, j.database || {});
    const r = fromConfig(cfg, 'The sandbox database');
    if (r.error) throw httpError(400, r.error);
    j.database = cfg;
  }
  secure.writeFileAtomic(CONFIG_FILE, `${JSON.stringify(j, null, 2)}\n`);
}

let testing = false;
/**
 * Test the form's values (not saved yet; an empty password keeps the saved one) with the workspace's own read-only tool:
 * `dotnet run --project DB/KD.DbTools/KD.DbReader -- test`, given the connection the way agents get it.
 */
async function testCentral(repo, body) {
  if (!needsDb(repo)) throw httpError(400, 'This workspace has no DB/KD.DbTools: run project setup first');
  if (testing) throw httpError(409, 'A connection test is already running');
  let prev = {};
  try { prev = readConfigFile().database || {}; } catch { /* test the form alone */ }
  const cfg = configFromBody(body, prev);
  const r = fromConfig(cfg, 'The sandbox database');
  if (r.error) return { ok: false, summary: '', output: r.error };
  const secret = r.env.SQLCMDPASSWORD || '';
  const scrub = (s) => (secret ? String(s).split(secret).join('***') : String(s));
  testing = true;
  try {
    return await new Promise((resolve) => {
      execFile('dotnet', ['run', '--project', path.join('DB', 'KD.DbTools', 'KD.DbReader'), '--', 'test'], {
        cwd: repo, env: { ...process.env, ...r.env }, timeout: 180000, windowsHide: true, maxBuffer: 1024 * 1024,
      }, (err, stdout, stderr) => {
        const text = scrub(`${stdout || ''}${stderr ? `\n${stderr}` : ''}`).trim().split('\n').slice(-20).join('\n').slice(0, 4000);
        if (err && err.code === 'ENOENT') return resolve({ ok: false, summary: r.summary, output: 'dotnet was not found on the server: install the .NET 8 SDK.' });
        if (err && err.killed) return resolve({ ok: false, summary: r.summary, output: `No answer within 3 minutes.\n${text}` });
        resolve({ ok: !err, summary: r.summary, output: text || (err ? err.message : 'Connected') });
      });
    });
  } finally { testing = false; }
}

// ---------- test login (Edit project → Test login): project.config.json "testLogin" ----------
// One user + password the playwright-tester logs in to the local app with (AGENTOVIX starts KDBE + KDFE itself, so there
// is no app URL to set). Agents get it as KD_TEST_USER / KD_TEST_PASSWORD (environment only, never in a prompt or a file).
// Not set → the tester takes a login from the sandbox database (KD.DbReader query --secret-out). The password is stored
// encrypted and never sent back to the browser. An older { appUrl, logins: [...] } block still works: its first login counts.

const LOGIN_COMMENT = 'The login the playwright-tester uses on the local app (agents get KD_TEST_USER / KD_TEST_PASSWORD). Leave it out to let the tester take a login from the sandbox database. The password saved from the app is encrypted.';

function readTestLogin() {
  let t;
  try { t = readConfigFile().testLogin; } catch { return null; }
  if (!t || typeof t !== 'object') return null;
  if (t.user) return { user: String(t.user), password: String(t.password || '') };
  const first = (Array.isArray(t.logins) ? t.logins : []).find((l) => l && l.user);
  return first ? { user: String(first.user), password: String(first.password || '') } : null;
}

/** The environment variables for agents ({} when no login is set: the tester then takes one from the database). */
function testLoginEnv() {
  const t = readTestLogin();
  if (!t) return {};
  let password = '';
  try { password = secure.decrypt(t.password, 'the test login password'); } catch { password = ''; }
  return password ? { KD_TEST_USER: t.user, KD_TEST_PASSWORD: password } : {};
}

/** For the app: the user, and whether a password is saved (never the password). */
function publicTestLogin() {
  const t = readTestLogin();
  return { user: t?.user || '', passwordSet: Boolean(t?.password) };
}

/** Save { user, password, clearPassword }: an empty password keeps the saved one of the same user; no user = from the database. */
function saveTestLogin(body) {
  if (!body || typeof body !== 'object') throw httpError(400, 'Send the test login settings as an object');
  const j = readConfigFile();
  const prev = readTestLogin();
  const user = cleanText(body.user, 128, 'User');
  const typed = typeof body.password === 'string' ? body.password : '';
  if (typed.length > 300 || /[\r\n]/.test(typed)) throw httpError(400, 'The password is invalid');
  if (!user) {
    if (typed) throw httpError(400, 'Give the user for this password');
    delete j.testLogin;
  } else {
    const same = prev && prev.user.toLowerCase() === user.toLowerCase();
    const password = typed ? secure.encrypt(typed) : body.clearPassword === true ? '' : same ? prev.password : '';
    if (!password) throw httpError(400, `The test login "${user}" has no password`);
    j.testLogin = { _comment: LOGIN_COMMENT, user, password: secure.encrypt(password) };
  }
  secure.writeFileAtomic(CONFIG_FILE, `${JSON.stringify(j, null, 2)}\n`);
}

module.exports = { forRepo, needsDb, fromConfig, publicCentral, saveCentral, testCentral, testLoginEnv, publicTestLogin, saveTestLogin, FILE, CENTRAL };
