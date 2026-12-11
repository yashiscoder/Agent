// Finds the Claude Code CLI when "claude" is not on PATH and CLAUDE_BIN is not set, so a copied server works on a PC
// where Claude Code was installed only as the VS Code / Cursor extension (it ships its own claude.exe) or by the native
// installer. Must be required before the modules that read process.env.CLAUDE_BIN (runs, claude-once, prompt-optimizer).

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function onPath() {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  return r.status === 0 && r.stdout.trim() !== '';
}

/** Newest claude(.exe) bundled with an editor extension (anthropic.claude-code-<version>-<platform>). */
function fromExtensions(home) {
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const found = [];
  for (const dir of ['.vscode', '.vscode-insiders', '.cursor', '.windsurf'].map((d) => path.join(home, d, 'extensions'))) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names.filter((x) => x.startsWith('anthropic.claude-code-'))) {
      const bin = path.join(dir, n, 'resources', 'native-binary', exe);
      if (fs.existsSync(bin)) found.push({ bin, ver: (n.match(/claude-code-(\d+)\.(\d+)\.(\d+)/) || []).slice(1).map(Number) });
    }
  }
  found.sort((a, b) => { for (let i = 0; i < 3; i++) if ((a.ver[i] || 0) !== (b.ver[i] || 0)) return (b.ver[i] || 0) - (a.ver[i] || 0); return 0; });
  return found[0]?.bin || '';
}

function detect() {
  if (process.env.CLAUDE_BIN || onPath()) return;
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const fixed = process.platform === 'win32'
    ? [path.join(home, '.local', 'bin', 'claude.exe'), path.join(process.env.APPDATA || '', 'npm', 'claude.cmd')]
    : [path.join(home, '.local', 'bin', 'claude'), path.join(home, '.claude', 'local', 'claude')];
  const bin = fixed.find((p) => fs.existsSync(p)) || fromExtensions(home);
  if (!bin) return;
  // Runs are spawned with shell:true on Windows: quote a path with spaces.
  process.env.CLAUDE_BIN = /\s/.test(bin) ? `"${bin}"` : bin;
  console.log(`  Claude Code CLI: "claude" is not on PATH, using ${bin}`);
}

detect();
module.exports = { detect };
