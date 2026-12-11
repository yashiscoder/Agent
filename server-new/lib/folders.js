// Folder browsing for "use Claude in any folder". Lists directories only (never file contents), for the local UI.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const MAX_ENTRIES = 400;
const SKIP = new Set(['node_modules', '$recycle.bin', 'system volume information', '$windows.~bt', '$windows.~ws', 'config.msi', 'recovery']);

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

/** Places to start from: drives (Windows) or /, plus the usual user folders. */
function roots() {
  const home = os.homedir();
  const drives = process.platform === 'win32'
    ? 'CDEFGHIJKLMNOPQRSTUVWXYZAB'.split('').map((l) => `${l}:\\`).filter(isDir)
    : ['/'];
  const places = [['Home', home], ['Desktop', path.join(home, 'Desktop')], ['Documents', path.join(home, 'Documents')],
    ['Downloads', path.join(home, 'Downloads')], ['Source', path.join(home, 'source', 'repos')]]
    .filter(([, p]) => isDir(p)).map(([name, p]) => ({ name, path: p }));
  return { drives, places, home, sep: path.sep };
}

/** Sub-folders of `dir`, git repos flagged. Hidden/system folders are left out unless `hidden` is set. */
function list(dir, { hidden = false } = {}) {
  const abs = path.resolve(String(dir));
  if (!path.isAbsolute(String(dir))) throw Object.assign(new Error('Use a full path, e.g. C:\\projects\\my-app'), { status: 400 });
  let entries;
  try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch (e) {
    throw Object.assign(new Error(e.code === 'ENOENT' ? `Folder not found: ${abs}` : e.code === 'EPERM' || e.code === 'EACCES' ? `No permission to open ${abs}` : e.message), { status: 400 });
  }
  const dirs = [];
  let more = false;
  for (const e of entries) {
    if (!e.isDirectory() && !(e.isSymbolicLink() && isDir(path.join(abs, e.name)))) continue;
    if (!hidden && (e.name.startsWith('.') || e.name.startsWith('$') || SKIP.has(e.name.toLowerCase()))) continue;
    if (dirs.length >= MAX_ENTRIES) { more = true; break; }
    const p = path.join(abs, e.name);
    dirs.push({ name: e.name, path: p, git: fs.existsSync(path.join(p, '.git')) });
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
  const parent = path.dirname(abs);
  return { path: abs, parent: parent === abs ? null : parent, git: fs.existsSync(path.join(abs, '.git')), dirs, more };
}

/** Folders Claude must not be pointed at with write access: drive roots and the OS folders. */
function unsafeReason(dir) {
  const abs = path.resolve(dir);
  if (path.parse(abs).root === abs) return 'a whole drive';
  const norm = abs.toLowerCase();
  const sys = [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData, '/bin', '/etc', '/usr', '/System']
    .filter(Boolean).map((p) => path.resolve(p).toLowerCase());
  if (sys.some((s) => norm === s || norm.startsWith(s + path.sep))) return 'a system folder';
  if (norm === path.resolve(os.homedir()).toLowerCase()) return 'your whole user folder';
  return '';
}

module.exports = { roots, list, unsafeReason };
