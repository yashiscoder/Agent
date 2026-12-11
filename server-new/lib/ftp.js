// Minimal FTP / FTPS client for deployments (no dependencies).
//
//   security 'explicit'  FTPS: plain connect, then AUTH TLS (default, port 21)
//            'implicit'  FTPS: TLS from the first byte (port 990)
//            'none'      plain FTP: password and files travel unencrypted (allowed, but warned about in the UI)
//
// Certificates are always verified (Node CAs + Windows store + an optional custom CA). Passive mode only; the data
// connection always goes to the control host (the IP in the PASV reply is ignored), which also blocks "FTP bounce".

const net = require('node:net');
const tls = require('node:tls');
const fs = require('node:fs');
const path = require('node:path');

class FtpError extends Error {
  constructor(message, code) { super(message); this.ftpCode = code; }
}

class FtpClient {
  constructor({ host, port, security = 'explicit', ca, timeoutMs = 30000, log = () => {} }) {
    this.host = host;
    this.security = security;
    this.port = Number(port) || (security === 'implicit' ? 990 : 21);
    this.ca = ca;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.buf = '';
    this.lines = [];
    this.waiters = [];
    this.sock = null;
    this.closed = false;
  }

  tlsOpts(socket) {
    // host is always set: the certificate is checked against it (also when an existing socket is upgraded)
    const o = { ca: this.ca, host: this.host, servername: net.isIP(this.host) ? undefined : this.host, minVersion: 'TLSv1.2' };
    if (socket) o.socket = socket; else o.port = this.port;
    return o;
  }

  attach(sock) {
    this.sock = sock;
    sock.setEncoding('utf8');
    sock.on('data', (d) => { this.buf += d; this.drain(); });
    sock.on('error', (e) => this.fail(e));
    sock.on('close', () => this.fail(new FtpError('The FTP server closed the connection')));
    sock.setTimeout(this.timeoutMs, () => sock.destroy(Object.assign(new Error('FTP connection timed out'), { code: 'ETIMEDOUT' })));
  }

  fail(e) {
    this.closed = true;
    this.lastError = this.lastError || e;
    while (this.waiters.length) this.waiters.shift().reject(this.lastError);
  }

  /** Split the buffer into complete replies (multi-line "123-…" up to "123 …"). */
  drain() {
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      this.lines.push(this.buf.slice(0, i).replace(/\r$/, ''));
      this.buf = this.buf.slice(i + 1);
    }
    while (this.lines.length && this.waiters.length) {
      const first = this.lines[0];
      const m = /^(\d{3})([ -])/.exec(first);
      if (!m) { this.lines.shift(); continue; }
      let end = 0;
      if (m[2] === '-') {
        end = this.lines.findIndex((l, k) => k > 0 && l.startsWith(`${m[1]} `));
        if (end < 0) return; // rest of the multi-line reply not here yet
      }
      const text = this.lines.splice(0, end + 1).join('\n');
      this.waiters.shift().resolve({ code: Number(m[1]), text });
    }
  }

  reply() {
    if (this.closed) return Promise.reject(this.lastError || new FtpError('FTP connection is closed'));
    return new Promise((resolve, reject) => { this.waiters.push({ resolve, reject }); this.drain(); });
  }

  async cmd(line, ok = [200, 250]) {
    if (this.closed) throw this.lastError || new FtpError('FTP connection is closed');
    this.sock.write(`${line}\r\n`);
    const r = await this.reply();
    if (ok && !ok.includes(r.code) && !(ok.includes('2xx') && r.code >= 200 && r.code < 300)) {
      const shown = /^PASS /.test(line) ? 'PASS ****' : line;
      throw new FtpError(`${shown} → ${r.text.split('\n').pop()}`, r.code);
    }
    return r;
  }

  async connect(user, password) {
    await new Promise((resolve, reject) => {
      const s = this.security === 'implicit' ? tls.connect(this.tlsOpts(), resolve) : net.connect({ host: this.host, port: this.port }, resolve);
      s.once('error', reject);
      this.attach(s);
    });
    const hello = await this.reply();
    if (hello.code !== 220) throw new FtpError(`Unexpected greeting: ${hello.text}`, hello.code);
    if (this.security === 'explicit') {
      await this.cmd('AUTH TLS', [234]);
      const plain = this.sock;
      plain.removeAllListeners('data'); plain.removeAllListeners('close'); plain.removeAllListeners('error'); plain.setTimeout(0);
      this.closed = false;
      await new Promise((resolve, reject) => {
        const s = tls.connect(this.tlsOpts(plain), resolve);
        s.once('error', reject);
        this.attach(s);
      });
    }
    if (this.security !== 'none') { await this.cmd('PBSZ 0', [200]); await this.cmd('PROT P', [200]); }
    const u = await this.cmd(`USER ${user}`, [230, 331]);
    if (u.code === 331) await this.cmd(`PASS ${password}`, [230, 202]);
    await this.cmd('TYPE I', [200]);
  }

  /** Passive data connection to the control host (the address in the reply is ignored on purpose). */
  async openData() {
    let port;
    try {
      const r = await this.cmd('EPSV', [229]);
      port = Number((/\(\|\|\|(\d+)\|\)/.exec(r.text) || [])[1]);
    } catch { /* fall back to PASV */ }
    if (!port) {
      const r = await this.cmd('PASV', [227]);
      const m = /(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/.exec(r.text);
      if (!m) throw new FtpError(`Cannot read the passive address: ${r.text}`);
      port = Number(m[5]) * 256 + Number(m[6]);
    }
    const raw = net.connect({ host: this.host, port });
    await new Promise((resolve, reject) => { raw.once('connect', resolve); raw.once('error', reject); });
    if (this.security === 'none') return { sock: raw, ready: Promise.resolve() };
    // TLS on the data channel, resuming the control session (many servers require that)
    const s = tls.connect({ ...this.tlsOpts(raw), session: this.sock.getSession?.() });
    const ready = new Promise((resolve, reject) => { s.once('secureConnect', resolve); s.once('error', reject); });
    ready.catch(() => {});
    return { sock: s, ready };
  }

  async upload(localFile, remotePath) {
    const { sock, ready } = await this.openData();
    try {
      await this.cmd(`STOR ${remotePath}`, [125, 150]);
      await ready;
      await new Promise((resolve, reject) => {
        const rs = fs.createReadStream(localFile);
        rs.on('error', reject);
        sock.on('error', reject);
        rs.pipe(sock);
        sock.on('finish', resolve);
      });
      await new Promise((resolve) => { sock.once('close', resolve); sock.end(); setTimeout(resolve, 5000); });
    } catch (e) { sock.destroy(); throw e; }
    const done = await this.reply();
    if (done.code !== 226 && done.code !== 250) throw new FtpError(`Upload of ${remotePath} failed: ${done.text}`, done.code);
  }

  async mkdirp(dir) {
    const parts = dir.split('/').filter(Boolean);
    let cur = dir.startsWith('/') ? '' : '.';
    for (const p of parts) {
      cur = `${cur}/${p}`;
      try { await this.cmd(`MKD ${cur}`, [257]); } catch (e) { if (e.ftpCode !== 550 && e.ftpCode !== 521) throw e; } // already exists
    }
  }

  async pwd() { const r = await this.cmd('PWD', [257]); return (/"(.*)"/.exec(r.text) || [])[1] || '/'; }

  async close() {
    if (!this.sock) return;
    try { if (!this.closed) { this.sock.write('QUIT\r\n'); await Promise.race([this.reply(), new Promise((r) => setTimeout(r, 1500))]); } } catch { /* ignore */ }
    this.closed = true;
    this.sock.destroy();
  }
}

/** Every file below dir (relative posix paths), skipping VCS folders. */
function walk(dir) {
  const out = [];
  const visit = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (['.git', '.svn', '.hg'].includes(e.name)) continue;
      const a = path.join(abs, e.name), r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) visit(a, r);
      else if (e.isFile()) out.push(r);
    }
  };
  visit(dir, '');
  return out;
}

/** Upload a folder (recursively) to remoteDir. signal aborts between files. */
async function uploadDir({ host, port, security, user, password, ca, localDir, remoteDir, log, signal }) {
  const files = walk(localDir);
  if (!files.length) throw new Error(`Nothing to upload: ${localDir} is empty`);
  const c = new FtpClient({ host, port, security, ca, log });
  const abort = () => c.sock?.destroy(new Error('Deployment stopped'));
  signal?.addEventListener('abort', abort, { once: true });
  try {
    log(`Connecting to ${host}:${c.port} (${security === 'none' ? 'plain FTP, unencrypted' : security === 'implicit' ? 'implicit FTPS' : 'FTPS with AUTH TLS'})…`);
    await c.connect(user, password);
    const base = remoteDir.startsWith('/') ? remoteDir.replace(/\/+$/, '') : `${(await c.pwd()).replace(/\/+$/, '')}/${remoteDir.replace(/\/+$/, '')}`;
    log(`Logged in. Uploading ${files.length} file(s) to ${base || '/'}`);
    const made = new Set();
    let n = 0;
    for (const rel of files) {
      if (signal?.aborted) throw new Error('Deployment stopped');
      const dir = path.posix.dirname(`${base}/${rel}`);
      if (!made.has(dir)) { await c.mkdirp(dir); made.add(dir); }
      await c.upload(path.join(localDir, ...rel.split('/')), `${base}/${rel}`);
      n++;
      if (files.length <= 50 || n % 25 === 0 || n === files.length) log(`↑ ${rel}${files.length > 50 ? ` (${n}/${files.length})` : ''}`);
    }
    return { files: n, remoteDir: base || '/' };
  } finally {
    signal?.removeEventListener('abort', abort);
    await c.close();
  }
}

/** Log in and print the current folder (the "Test connection" button). */
async function test({ host, port, security, user, password, ca }) {
  const c = new FtpClient({ host, port, security, ca });
  try { await c.connect(user, password); return `Logged in to ${host}; current folder ${await c.pwd()}`; } finally { await c.close(); }
}

module.exports = { FtpClient, uploadDir, test, walk };
