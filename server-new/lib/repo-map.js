// Repo map: facts about a repository that the server collects WITHOUT Claude (plain file reads, under a second),
// handed to the /ai-context-update run so Claude does not spend turns discovering the layout.
// Only structure and declared dependencies: never file contents of config/env files (they may hold secrets).

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { isAiPath } = require('./setup-flow');

// Folders never worth reading for project context (dependencies, build output, caches, AI tooling).
const SKIP_DIRS = new Set(['node_modules', '.git', 'bin', 'obj', 'dist', 'build', 'out', 'target', 'coverage', '.next', '.nuxt',
  '.angular', '.cache', '.vs', '.idea', '.vscode', '__pycache__', '.venv', 'venv', 'env', '.tox', '.gradle', 'packages', 'vendor',
  '.terraform', '.ai-backup', 'ai-instructions', '.claude', '.agents', '.telemetry', '.token-usage', '.plan', '.ba-artifact',
  '.tech-design', '.manual-test', '.code-review', '.ui-prototype', 'TestResults', 'logs', 'tmp', 'temp']);
/** Read-deny rules for the context run (Claude Code permission syntax), from the folders above that hold no source. */
const DENY_READ = ['node_modules', 'bin', 'obj', 'dist', 'build', 'out', 'target', 'coverage', '.next', '.angular', '.cache',
  '.vs', '__pycache__', '.venv', 'venv', 'packages', 'vendor', '.terraform', '.ai-backup', 'TestResults'].map((d) => `Read(./**/${d}/**)`);

const MANIFESTS = /^(package\.json|.*\.csproj|.*\.fsproj|.*\.vbproj|.*\.sln|pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|requirements.*\.txt|pyproject\.toml|setup\.py|Pipfile|go\.mod|Cargo\.toml|composer\.json|Gemfile|angular\.json|tsconfig\.json|nx\.json|turbo\.json|pnpm-workspace\.yaml|lerna\.json|global\.json|Directory\.Build\.props|Directory\.Packages\.props|pubspec\.yaml|mix\.exs|CMakeLists\.txt|Makefile)$/i;
const INFRA = /^(Dockerfile.*|docker-compose.*\.ya?ml|compose\.ya?ml|\.gitlab-ci\.yml|azure-pipelines.*\.ya?ml|Jenkinsfile|bitbucket-pipelines\.yml|.*\.tf|serverless\.ya?ml|Procfile|vercel\.json|netlify\.toml|app\.yaml|web\.config|nginx.*\.conf)$/i;
const CONFIG = /^(appsettings.*\.json|\.env.*|.*\.config|application.*\.(ya?ml|properties)|config\.(js|ts|json|ya?ml)|environment.*\.ts|settings\.py|launchSettings\.json)$/i;
const DOCS = /^(README.*|CONTRIBUTING.*|ARCHITECTURE.*|CHANGELOG.*|OVERVIEW.*)$/i;
const CODE_EXT = /\.(js|jsx|ts|tsx|mjs|cjs|cs|java|kt|py|go|rs|rb|php|swift|scala|vue|svelte|html|scss|css|sql|ps1|sh|dart|c|cpp|h|hpp)$/i;

const MAX_FILES = 20000;
const MAX_TREE_LINES = 120;

function scan(repo) {
  const found = { manifests: [], infra: [], config: [], docs: [], ci: [], dirs: new Map(), files: 0, ext: new Map(), truncated: false };
  const walk = (abs, rel, depth) => {
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (found.files >= MAX_FILES) { found.truncated = true; return; }
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || (e.name.startsWith('.') && e.name !== '.github') || isAiPath(`${r}/`)) continue;
        walk(path.join(abs, e.name), r, depth + 1);
        continue;
      }
      if (!e.isFile() || isAiPath(r)) continue;
      found.files++;
      const dir = rel || '.';
      const d = found.dirs.get(dir) || { files: 0, code: 0 };
      d.files++;
      if (CODE_EXT.test(e.name)) d.code++;
      found.dirs.set(dir, d);
      const ext = path.extname(e.name).toLowerCase() || '(none)';
      found.ext.set(ext, (found.ext.get(ext) || 0) + 1);
      if (rel.startsWith('.github/workflows')) found.ci.push(r);
      else if (MANIFESTS.test(e.name)) found.manifests.push(r);
      else if (INFRA.test(e.name)) found.infra.push(r);
      else if (CONFIG.test(e.name)) found.config.push(r);
      else if (DOCS.test(e.name) && depth <= 2) found.docs.push(r);
    }
  };
  walk(repo, '', 0);
  return found;
}

/** Folder tree with file counts, folders with the most code first within each level, capped. */
function treeLines(dirs) {
  const totals = new Map(); // folder → files in it and below
  for (const [dir, d] of dirs) {
    const parts = dir === '.' ? [] : dir.split('/');
    for (let i = 0; i <= parts.length; i++) {
      const key = i ? parts.slice(0, i).join('/') : '.';
      const t = totals.get(key) || { files: 0, code: 0 };
      t.files += d.files; t.code += d.code;
      totals.set(key, t);
    }
  }
  const keys = [...totals.keys()].filter((k) => k !== '.' && k.split('/').length <= 3)
    .sort((a, b) => a.localeCompare(b));
  const lines = keys.slice(0, MAX_TREE_LINES).map((k) => {
    const t = totals.get(k);
    return `${'  '.repeat(k.split('/').length - 1)}${k.split('/').pop()}/  (${t.files} files${t.code ? `, ${t.code} code` : ''})`;
  });
  if (keys.length > MAX_TREE_LINES) lines.push(`… ${keys.length - MAX_TREE_LINES} more folders`);
  return lines;
}

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)} …` : s);

/** Declared dependencies and scripts of the main manifests (names and versions only). */
function manifestFacts(repo, manifests) {
  const out = [];
  for (const rel of manifests.slice(0, 12)) {
    const abs = path.join(repo, rel);
    const name = path.basename(rel).toLowerCase();
    if (name === 'package.json') {
      const j = readJson(abs);
      if (!j) continue;
      const deps = Object.entries({ ...(j.dependencies || {}) }).map(([k, v]) => `${k}@${v}`);
      const dev = Object.keys(j.devDependencies || {});
      const scripts = Object.entries(j.scripts || {}).map(([k, v]) => `${k}: ${clip(String(v), 80)}`);
      out.push(`- ${rel}${j.name ? ` (${j.name}${j.version ? ` ${j.version}` : ''})` : ''}${j.engines?.node ? `, node ${j.engines.node}` : ''}`,
        deps.length ? `  dependencies: ${clip(deps.join(', '), 900)}` : '',
        dev.length ? `  devDependencies: ${clip(dev.join(', '), 500)}` : '',
        scripts.length ? `  scripts: ${clip(scripts.join(' | '), 700)}` : '');
    } else if (/\.(cs|fs|vb)proj$/.test(name)) {
      let t = '';
      try { t = fs.readFileSync(abs, 'utf8'); } catch { continue; }
      const tf = (t.match(/<TargetFrameworks?>([^<]+)</) || [])[1] || '';
      const sdk = (t.match(/<Project\s+Sdk="([^"]+)"/) || [])[1] || '';
      const pkgs = [...t.matchAll(/<PackageReference\s+Include="([^"]+)"(?:\s+Version="([^"]+)")?/g)].map((m) => `${m[1]}${m[2] ? `@${m[2]}` : ''}`);
      const refs = [...t.matchAll(/<ProjectReference\s+Include="([^"]+)"/g)].map((m) => path.basename(m[1]));
      out.push(`- ${rel}${sdk ? ` (${sdk})` : ''}${tf ? `, ${tf}` : ''}`,
        pkgs.length ? `  packages: ${clip(pkgs.join(', '), 700)}` : '', refs.length ? `  references: ${refs.join(', ')}` : '');
    } else if (/^requirements.*\.txt$/.test(name)) {
      let t = '';
      try { t = fs.readFileSync(abs, 'utf8'); } catch { continue; }
      const pk = t.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !l.startsWith('-'));
      out.push(`- ${rel}: ${clip(pk.join(', '), 700)}`);
    } else {
      out.push(`- ${rel}`);
    }
  }
  return out.filter(Boolean);
}

function gitFacts(repo) {
  const git = (args) => {
    try { return execFileSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
  };
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch) return [];
  const log = git(['log', '-12', '--pretty=format:%h %ad %s', '--date=short', '--', '.']);
  const hot = git(['log', '-200', '--name-only', '--relative', '--pretty=format:', '--', '.']);
  const counts = new Map();
  for (const f of hot.split(/\r?\n/).filter(Boolean)) if (!SKIP_DIRS.has(f.split('/')[0])) counts.set(f, (counts.get(f) || 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([f, n]) => `${f} (${n})`);
  return [`Branch: ${branch}`, log ? `Recent commits:\n${log.split('\n').map((l) => `  ${clip(l, 110)}`).join('\n')}` : '',
    top.length ? `Most-changed files (last 200 commits): ${top.join(', ')}` : ''].filter(Boolean);
}

/** The repo map as markdown (about 2-8 KB). */
function build(repo) {
  const t0 = Date.now();
  const f = scan(repo);
  const ext = [...f.ext.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([e, n]) => `${e} ${n}`).join(', ');
  const parts = [
    `## Repo map (collected by the server without Claude in ${Date.now() - t0} ms: a starting point, verify claims in the code)`,
    `Files: ${f.files}${f.truncated ? '+ (scan capped)' : ''} (dependency, build-output and AI-tooling folders skipped). By extension: ${ext}`,
    '', '### Folders', ...treeLines(f.dirs),
    '', '### Manifests and dependencies', ...(manifestFacts(repo, f.manifests).length ? manifestFacts(repo, f.manifests) : ['(none found)']),
    f.manifests.length > 12 ? `- … and ${f.manifests.length - 12} more: ${clip(f.manifests.slice(12).join(', '), 600)}` : '',
    f.ci.length || f.infra.length ? `\n### CI/CD and infrastructure\n${[...f.ci, ...f.infra].slice(0, 30).join(', ')}` : '',
    f.config.length ? `\n### Configuration files (names only; open them for keys, never copy secret values)\n${f.config.slice(0, 40).join(', ')}` : '',
    f.docs.length ? `\n### Docs\n${f.docs.slice(0, 20).join(', ')}` : '',
  ];
  const g = gitFacts(repo);
  if (g.length) parts.push('', '### Git', ...g);
  return parts.filter((x) => x !== '').join('\n');
}

module.exports = { build, DENY_READ, SKIP_DIRS };
