// Encryption at rest for secrets (ticket-system credentials, webhook tokens).
//
// Every secret is stored in settings.json as "enc:v1:<iv>:<tag>:<ciphertext>" (AES-256-GCM, random 96-bit IV,
// authenticated with a fixed AAD). The 256-bit master key is never stored in plaintext when the OS can protect it:
//   - Windows: protected with DPAPI for the current Windows user (data/master.key = "dpapi:<blob>").
//              Another user, or a copy of the file on another machine, cannot decrypt it.
//   - macOS:   kept in the login Keychain (service "claude-centralized").
//   - Linux / fallback: data/master.key with owner-only permissions (warned at startup).
//   - CC_MASTER_KEY env var (base64, 32 bytes) overrides all of the above, e.g. for a secrets manager.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const DATA_DIR = path.join(__dirname, '..', 'data');
const KEY_FILE = path.join(DATA_DIR, 'master.key');
const PREFIX = 'enc:v1:';
const AAD = Buffer.from('claude-centralized:secrets:v1');
const ENTROPY = 'claude-centralized'; // extra DPAPI entropy: other apps of the same user can't unprotect the key blindly

let masterKey = null;
let keySource = '';
const warnings = [];

// ---------- OS key protection ----------
function powershell(script, input) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { input, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  if (r.status !== 0) throw new Error((r.stderr || r.error?.message || 'powershell failed').trim().split('\n')[0]);
  return r.stdout.trim();
}
const DPAPI = (fn) => `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security;
$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());
$e=[Text.Encoding]::UTF8.GetBytes('${ENTROPY}');
[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${fn}($b,$e,'CurrentUser'))`;
const dpapiProtect = (key) => powershell(DPAPI('Protect'), key.toString('base64'));
const dpapiUnprotect = (blob) => Buffer.from(powershell(DPAPI('Unprotect'), blob), 'base64');

function keychain(args) {
  const r = spawnSync('security', args, { encoding: 'utf8', timeout: 15000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

function writeKeyFile(content) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${KEY_FILE}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, KEY_FILE);
}

function loadMasterKey() {
  if (masterKey) return masterKey;
  if (process.env.CC_MASTER_KEY) {
    const k = Buffer.from(process.env.CC_MASTER_KEY, 'base64');
    if (k.length !== 32) throw new Error('CC_MASTER_KEY must be 32 bytes, base64-encoded (e.g. `node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"`)');
    keySource = 'environment variable CC_MASTER_KEY';
    return (masterKey = k);
  }
  let existing = fs.existsSync(KEY_FILE) ? fs.readFileSync(KEY_FILE, 'utf8').trim() : '';
  if (existing.startsWith('dpapi:')) {
    try { masterKey = dpapiUnprotect(existing.slice(6)); } catch (e) {
      // The server folder was copied from another Windows user or machine: DPAPI keys only open for the user/machine that
      // made them. Keep the old key file (the original user can still recover it) and start with a new key; secrets that
      // were encrypted with the old one read as empty (webhook tokens are renewed, credentials must be entered again).
      const backup = `${KEY_FILE}.unreadable-${Date.now()}.bak`;
      fs.renameSync(KEY_FILE, backup);
      const msg = `data/master.key belongs to another Windows user or machine (${e.message.trim()}). It was moved to ${path.basename(backup)} and a new key was created: enter saved credentials again.`;
      console.warn(msg);
      warnings.push(msg);
      existing = '';
      masterKey = null;
    }
    if (masterKey) keySource = 'Windows DPAPI (current user)';
  }
  if (masterKey) { /* unlocked above */ } else if (existing === 'keychain') {
    const v = keychain(['find-generic-password', '-s', 'claude-centralized', '-a', 'master-key', '-w']);
    if (!v) throw new Error('The master key is missing from the macOS Keychain (service "claude-centralized")');
    masterKey = Buffer.from(v, 'base64');
    keySource = 'macOS Keychain';
  } else if (existing.startsWith('raw:')) {
    masterKey = Buffer.from(existing.slice(4), 'base64');
    keySource = 'key file (owner-only permissions)';
    warnings.push('The master key is protected only by file permissions. Set CC_MASTER_KEY from a secrets manager for stronger protection.');
  } else {
    masterKey = crypto.randomBytes(32);
    if (process.platform === 'win32') {
      try { writeKeyFile(`dpapi:${dpapiProtect(masterKey)}`); keySource = 'Windows DPAPI (current user)'; }
      catch (e) { writeKeyFile(`raw:${masterKey.toString('base64')}`); keySource = 'key file'; warnings.push(`DPAPI unavailable (${e.message}): the master key is protected only by file permissions.`); }
    } else if (process.platform === 'darwin' && keychain(['add-generic-password', '-U', '-s', 'claude-centralized', '-a', 'master-key', '-w', masterKey.toString('base64')]) !== null) {
      writeKeyFile('keychain'); keySource = 'macOS Keychain';
    } else {
      writeKeyFile(`raw:${masterKey.toString('base64')}`); keySource = 'key file (owner-only permissions)';
      warnings.push('The master key is protected only by file permissions. Set CC_MASTER_KEY from a secrets manager for stronger protection.');
    }
  }
  if (masterKey.length !== 32) throw new Error('The master key is corrupt');
  return masterKey;
}

// ---------- encrypt / decrypt ----------
const isEncrypted = (v) => typeof v === 'string' && v.startsWith(PREFIX);

function encrypt(plain) {
  if (plain === undefined || plain === null || plain === '') return '';
  if (isEncrypted(plain)) return plain;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', loadMasterKey(), iv);
  c.setAAD(AAD);
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return `${PREFIX}${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${ct.toString('base64')}`;
}

/** Returns the plaintext; '' (with a warning) if the value cannot be decrypted, e.g. the master key changed. */
function decrypt(value, label = 'a secret') {
  if (!isEncrypted(value)) return value || '';
  try {
    const [iv, tag, ct] = value.slice(PREFIX.length).split(':').map((x) => Buffer.from(x, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', loadMasterKey(), iv);
    d.setAAD(AAD);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
  } catch {
    warnings.push(`Could not decrypt ${label} (the master key changed or the value was tampered with). Enter it again.`);
    return '';
  }
}

// ---------- files ----------
/** Write atomically (temp file + rename) so a crash never leaves a half-written settings file. */
function writeFileAtomic(file, content) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Windows ignores Unix modes: limit the data folder to the current user (and SYSTEM) with icacls.
 * Best effort: a failure is reported, never fatal.
 */
function restrictDir(dir = DATA_DIR) {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform !== 'win32') { try { fs.chmodSync(dir, 0o700); } catch { /* ignore */ } return; }
  const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME;
  if (!user) return;
  // Folder only, no /T: existing files keep their *inherited* entries, which Windows recomputes from the new folder ACL
  // (current user + SYSTEM). /T would strip inheritance from each file without granting anything, locking them.
  const r = spawnSync('icacls', [dir, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`, '/grant:r', '*S-1-5-18:(OI)(CI)F', '/C', '/Q'],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  if (r.status !== 0) warnings.push(`Could not restrict the permissions of ${path.basename(dir)}/: ${(r.stderr || r.stdout || '').trim().split('\n')[0]}`);
}

/** Constant-time string comparison. */
function safeEqual(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

const status = () => ({ encryption: 'AES-256-GCM', keySource: (loadMasterKey(), keySource), warnings: [...new Set(warnings)] });

const restrictDataDir = () => restrictDir(DATA_DIR);

module.exports = { encrypt, decrypt, isEncrypted, writeFileAtomic, restrictDataDir, restrictDir, safeEqual, status, loadMasterKey, DATA_DIR };
