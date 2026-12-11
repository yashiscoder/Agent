// HTTPS for ticket systems that trusts the same certificate authorities as this computer.
//
// Node's built-in fetch only trusts Mozilla's CA list. Company servers (Jira / Azure DevOps on-prem) and
// TLS-inspecting proxies (Zscaler, Netskope, …) use a company CA that is installed in the Windows certificate
// store, so browsers accept the site while Node fails with "unable to get local issuer certificate".
// Here every request trusts: Node's CA list + the Windows store (Root and intermediate CA, user and machine)
// + NODE_EXTRA_CA_CERTS + an optional CA pasted on the connection. Certificate checking is never switched off.

const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const MAX_BODY = 20 * 1024 * 1024;
const PEM_RE = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+?-----END CERTIFICATE-----/g;

let systemCas = [];
let systemLoad = null;
let loaded = false;

/** PEM certificates from the Windows store (fixed PowerShell script, no user input). Empty elsewhere. */
function loadSystemCas() {
  if (process.platform !== 'win32' || process.env.CC_NO_SYSTEM_CA === '1') return Promise.resolve([]);
  const script = "$ErrorActionPreference='SilentlyContinue'; Get-ChildItem Cert:\\CurrentUser\\Root,Cert:\\LocalMachine\\Root,Cert:\\CurrentUser\\CA,Cert:\\LocalMachine\\CA | Where-Object { $_.NotAfter -gt (Get-Date) } | ForEach-Object { [Convert]::ToBase64String($_.RawData) }";
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 20000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
      const seen = new Set();
      const pems = [];
      for (const b64 of String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
        if (!/^[A-Za-z0-9+/=]+$/.test(b64) || seen.has(b64)) continue;
        seen.add(b64);
        pems.push(`-----BEGIN CERTIFICATE-----\n${b64.match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`);
      }
      if (err && !pems.length) console.warn(`Could not read the Windows certificate store (${err.message}); using Node's CA list only.`);
      resolve(pems);
    });
  });
}

/** Load once (started at server start); later calls reuse it. refresh() re-reads after you install a certificate. */
function ensureSystemCas(refresh = false) {
  if (!systemLoad || refresh) { loaded = false; systemLoad = loadSystemCas().then((p) => { systemCas = p; loaded = true; return p; }); }
  return systemLoad;
}

function envExtraCas() {
  const f = process.env.NODE_EXTRA_CA_CERTS;
  if (!f) return [];
  try { return fs.readFileSync(f, 'utf8').match(PEM_RE) || []; } catch { return []; }
}

/**
 * Validate a pasted CA (one or more PEM certificates). Returns the cleaned PEM text and a short description
 * of each certificate. Throws a message for anything that is not a certificate (e.g. a private key).
 */
function parseCaPem(text) {
  const raw = String(text || '').trim();
  if (!raw) return { pem: '', certs: [] };
  if (raw.length > 256 * 1024) throw new Error('The CA certificate text is too long (max 256 KB)');
  if (/PRIVATE KEY/.test(raw)) throw new Error('That is a private key: paste only the CA certificate (-----BEGIN CERTIFICATE-----)');
  const blocks = raw.match(PEM_RE) || [];
  if (!blocks.length) throw new Error('Paste the CA certificate in PEM format (-----BEGIN CERTIFICATE----- … -----END CERTIFICATE-----)');
  const certs = blocks.map((b) => {
    let x;
    try { x = new crypto.X509Certificate(b); } catch { throw new Error('One of the pasted certificates could not be read'); }
    return { subject: x.subject.replace(/\n/g, ', '), issuer: x.issuer.replace(/\n/g, ', '), validTo: x.validTo, ca: x.ca, fingerprint256: x.fingerprint256 };
  });
  return { pem: blocks.join('\n') + '\n', certs };
}

function caBundle(extraPem) {
  return [...tls.rootCertificates, ...systemCas, ...envExtraCas(), ...(String(extraPem || '').match(PEM_RE) || [])];
}

const TLS_HELP = {
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'its certificate is issued by a certificate authority this computer does not trust',
  UNABLE_TO_GET_ISSUER_CERT: 'its certificate is issued by a certificate authority this computer does not trust',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'its certificate chain is incomplete or issued by an untrusted certificate authority',
  SELF_SIGNED_CERT_IN_CHAIN: 'its certificate chain ends in a company / self-signed root that this computer does not trust',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'it uses a self-signed certificate',
  CERT_HAS_EXPIRED: 'its certificate has expired',
  CERT_NOT_YET_VALID: 'its certificate is not valid yet (check this computer\'s clock)',
  ERR_TLS_CERT_ALTNAME_INVALID: 'its certificate does not match the host name in the base URL',
};

/** Human explanation for network / certificate errors, with what to do next. */
function explain(e, what) {
  const code = e.code || e.cause?.code;
  if (TLS_HELP[code]) {
    const fix = code === 'CERT_HAS_EXPIRED' || code === 'CERT_NOT_YET_VALID' || code === 'ERR_TLS_CERT_ALTNAME_INVALID'
      ? 'Ask the server admin to fix the certificate, or check the base URL.'
      : 'Fix: export your company\'s root CA (in the browser: padlock → certificate → the top "root" certificate → export as Base-64 .cer) and paste it in Settings → Ticket connections → this connection → "Custom CA certificate", or install it in Windows "Trusted Root Certification Authorities" and click "Reload Windows certificates". Certificate checking stays on.';
    return `Could not reach ${what}: ${code} (${TLS_HELP[code]}). ${fix}`;
  }
  if (code === 'ENOTFOUND') return `Could not reach ${what}: host not found (check the base URL or VPN)`;
  if (code === 'ECONNREFUSED') return `Could not reach ${what}: connection refused`;
  if (code === 'ETIMEDOUT' || e.name === 'TimeoutError') return `Could not reach ${what}: timed out (VPN / proxy?)`;
  return `Could not reach ${what}: ${e.message}`;
}

/**
 * Minimal fetch-like request. opts: { method, headers, body (string | URLSearchParams), timeoutMs, ca (extra PEM) }.
 * Redirects are refused (like fetch redirect:'error'), so credentials never follow a redirect to another host.
 */
async function request(url, opts = {}) {
  const u = url instanceof URL ? url : new URL(url);
  await ensureSystemCas();
  const isHttps = u.protocol === 'https:';
  const body = opts.body === undefined || opts.body === null ? null : Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(String(opts.body));
  const headers = { ...(opts.headers || {}) };
  if (opts.body instanceof URLSearchParams && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  if (body) headers['Content-Length'] = body.length;
  const timeoutMs = opts.timeoutMs || 20000;
  return new Promise((resolve, reject) => {
    const req = (isHttps ? https : http).request(u, {
      method: opts.method || 'GET', headers,
      ...(isHttps ? { ca: caBundle(opts.ca), ...(require('node:net').isIP(u.hostname.replace(/^\[|\]$/g, '')) ? {} : { servername: u.hostname }) } : {}),
      agent: false,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400) {
        res.resume();
        return reject(Object.assign(new Error(`redirected (${res.statusCode}) to ${res.headers.location || 'another URL'}: use the final URL as the base URL`), { code: 'REDIRECT' }));
      }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => { size += c.length; if (size > MAX_BODY) { req.destroy(new Error('response too large')); return; } chunks.push(c); });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300,
          headers: { get: (k) => { const v = res.headers[String(k).toLowerCase()]; return Array.isArray(v) ? v.join(', ') : v ?? null; } },
          text: async () => text,
          json: async () => JSON.parse(text),
        });
      });
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.end(body || undefined);
  });
}

const status = () => ({ platform: process.platform, loading: !loaded, systemCas: systemCas.length, nodeCas: tls.rootCertificates.length, extraFile: Boolean(process.env.NODE_EXTRA_CA_CERTS) });

module.exports = { request, explain, parseCaPem, ensureSystemCas, status, caBundle };
