// HTTP routes for git per project. server.js calls:
//   if (await gitRoutes.handle(req, res, parts, { send, readBody, runs, settings })) return;
// parts = URL path split on '/', e.g. ['api', 'projects', ':id', 'git', 'status'].

const gitops = require('./gitops');

const httpError = (status, message) => Object.assign(new Error(message), { status });

async function handle(req, res, parts, { send, readBody, runs, settings }) {
  if (parts[0] !== 'api' || parts[3] !== 'git' || !parts[2]) return false;
  const m = req.method;
  const sub = parts[4] || '';
  if (parts.length > 5) return false;
  try {
    if (parts[1] === 'projects') {
      const project = settings.getProject(parts[2]);
      const known = (m === 'GET' && ['status', 'branches'].includes(sub)) || (m === 'PUT' && !sub) || (m === 'POST' && ['test', 'clone'].includes(sub));
      if (!known) return false;
      if (!project) throw httpError(404, 'Project not found');

      if (sub === 'status') return done(send(res, 200, await gitops.status(project.repoPath, project.git)));
      if (sub === 'branches') return done(send(res, 200, await gitops.branches(project.repoPath, project.git)));

      const body = await readBody(req);
      const draft = body && Object.prototype.hasOwnProperty.call(body, 'git') ? body.git : undefined;
      if (m === 'PUT') {
        const cfg = await gitops.validateConfig(draft !== undefined ? draft : body); // includes git check-ref-format
        settings.updateProject(project.id, { git: cfg });
        const saved = settings.getProject(project.id);
        const warning = cfg?.remoteUrl ? gitops.validateRemoteUrl(cfg.remoteUrl).warning : undefined;
        return done(send(res, 200, { git: gitops.publicConfig(saved.git), warnings: warning ? [warning] : [], status: await gitops.status(saved.repoPath, saved.git) }));
      }
      if (sub === 'test') return done(send(res, 200, await gitops.test(project, draft)));
      if (sub === 'clone') {
        const cfg = draft !== undefined ? await gitops.validateConfig(draft) : project.git;
        const result = await gitops.clone(project, cfg);
        if (draft !== undefined) settings.updateProject(project.id, { git: cfg }); // remember the URL that was cloned
        const saved = settings.getProject(project.id);
        return done(send(res, 200, { ...result, git: gitops.publicConfig(saved.git), status: await gitops.status(saved.repoPath, saved.git) }));
      }
    }

    if (parts[1] === 'runs') {
      const known = (m === 'GET' && !sub) || (m === 'POST' && ['commit', 'push'].includes(sub));
      if (!known) return false;
      const run = runs.runs.get(parts[2]);
      if (!run) throw httpError(404, 'Run not found');
      const project = run.projectId ? settings.getProject(run.projectId) : settings.projectForRepo?.(run.repoPath) || null;
      if (m === 'GET') return done(send(res, 200, await gitops.runInfo(run, project)));
      const body = await readBody(req);
      const allowBase = body.allowBase === true;
      const result = sub === 'commit'
        ? await gitops.commit(run, project, { message: body.message, paths: body.paths, allowBase })
        : await gitops.push(run, project, { allowBase });
      if (typeof runs.saveMeta === 'function') { try { runs.saveMeta(run); } catch { /* best effort */ } }
      return done(send(res, 200, { ...result, info: await gitops.runInfo(run, project) }));
    }
    return false;
  } catch (err) {
    if (!err.status) console.error(err);
    if (!res.headersSent) send(res, err.status || 500, { error: err.message, ...(err.code ? { code: err.code } : {}), ...(err.branch ? { branch: err.branch } : {}) });
    return true;
  }
}
const done = () => true;

module.exports = { handle };
