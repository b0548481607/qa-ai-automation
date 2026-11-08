/**
 * AutoQA local server: http://localhost:4100
 * Listens on this computer only. All API calls need a logged-in session (except setup/login).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const auth = require('./auth');
const data = require('./data');
const store = require('./store');
const { runProject } = require('./runner');
const c = require('./crypto');

const PORT = Number(process.env.AUTOQA_PORT) || 4100;
const PUBLIC = path.join(__dirname, '..', 'public');
const COOKIE = 'aq_sid';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  // Same origin only: the run UI shows AutoQA inside its own page.
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'",
};

const clients = new Set(); // { res, userId }
const active = new Map(); // userId -> { stop, info }

function emitTo(userId, event, payload) {
  for (const cl of clients) if (cl.userId === userId) cl.res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
}

const cookies = (req) => Object.fromEntries((req.headers.cookie || '').split(';').map((s) => s.trim().split('=')).filter((p) => p[0]));
const setCookie = (res, sid) =>
  res.setHeader('Set-Cookie', `${COOKIE}=${sid}; HttpOnly; SameSite=Strict; Path=/${sid ? '' : '; Max-Age=0'}`);

function body(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (d) => {
      size += d.length;
      if (size > 1_000_000) {
        reject(new auth.AuthError('TOO_LARGE', 413));
        req.destroy();
      } else chunks.push(d);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf-8')) : {});
      } catch {
        reject(new auth.AuthError('BAD_JSON'));
      }
    });
  });
}

function serveStatic(res, file) {
  const ext = path.extname(file);
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...SECURITY_HEADERS });
    res.end(buf);
  });
}

async function startRun(sess, b) {
  const userId = sess.user.id;
  if (active.has(userId)) throw new auth.AuthError('RUN_ACTIVE', 409);
  const project = data.project(sess, b.projectId);
  if (!project) throw new auth.AuthError('NOT_FOUND', 404);
  const env = project.envs.find((e) => e.id === b.envId);
  if (!env) throw new auth.AuthError('NOT_FOUND', 404);
  // The credential is decrypted now, while the session (and its key) is known, and lives only in this run's memory.
  const cred = env.auth.mode === 'form' ? data.credential(sess, env.auth.credentialId) : null;
  const runId = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '-' + c.id().slice(0, 6);
  const pageIds = Array.isArray(b.pageIds) ? b.pageIds.map(String) : [];
  const state = {
    stop: false,
    info: { runId, project: project.name, env: env.name, pages: pageIds.length || project.pages.length, started: Date.now(), done: 0, total: 0, failed: 0 },
  };
  active.set(userId, state);
  emitTo(userId, 'status', { running: true, info: state.info });
  runProject({
    runId,
    project,
    env,
    pageIds,
    cred,
    headed: !!b.headed,
    shouldStop: () => state.stop,
    emit: (e) => {
      if (e.type === 'progress') Object.assign(state.info, { done: e.done, total: e.total, failed: e.failed });
      emitTo(userId, e.type, e.type === 'progress' ? state.info : e.text);
    },
  })
    .then((r) => {
      data.runSave({ id: runId, owner: userId, projectId: project.id, projectName: project.name, envName: env.name, at: state.info.started, duration: Date.now() - state.info.started, passed: r.passed, failed: r.failed, skipped: r.skipped, stopped: r.stopped });
      emitTo(userId, 'status', { running: false, runId });
    })
    .catch((e) => {
      emitTo(userId, 'log', '✖ ' + e.message.split('\n')[0]);
      emitTo(userId, 'status', { running: false, error: e.message.split('\n')[0] });
    })
    .finally(() => active.delete(userId));
  return { runId };
}

async function api(req, res, url, sess) {
  const json = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
    res.end(JSON.stringify(obj));
  };
  const p = url.pathname;
  const post = req.method === 'POST';

  if (p === '/api/state') return json(200, { setup: auth.needsSetup(), user: sess ? auth.publicUser(sess.user) : null });
  if (p === '/api/setup' && post) {
    const b = await body(req);
    const r = await auth.setup(b.username, b.password);
    setCookie(res, r.sid);
    return json(200, { user: r.user });
  }
  if (p === '/api/login' && post) {
    const b = await body(req);
    const r = await auth.login(b.username, b.password);
    setCookie(res, r.sid);
    return json(200, { user: r.user });
  }
  if (!sess) throw new auth.AuthError('NOT_LOGGED_IN', 401);

  if (p === '/api/logout' && post) {
    auth.logout(cookies(req)[COOKIE]);
    setCookie(res, '');
    return json(200, { ok: true });
  }
  if (p === '/api/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const cl = { res, userId: sess.user.id };
    clients.add(cl);
    const a = active.get(sess.user.id);
    res.write(`event: status\ndata: ${JSON.stringify({ running: !!a, info: a?.info })}\n\n`);
    req.on('close', () => clients.delete(cl));
    return;
  }
  if (p === '/api/me/password' && post) {
    const b = await body(req);
    await auth.changePassword(sess, b.current, b.next);
    return json(200, { ok: true });
  }
  if (p === '/api/me/lang' && post) {
    auth.setLang(sess, (await body(req)).lang);
    return json(200, { ok: true });
  }
  if (p === '/api/users') {
    auth.requireAdmin(sess);
    if (post) {
      const b = await body(req);
      await auth.createUser(b.username, b.password, b.role === 'admin' ? 'admin' : 'user');
    }
    return json(200, auth.users().map(auth.publicUser));
  }
  if (p === '/api/users/role' && post) {
    const b = await body(req);
    auth.setRole(sess, b.id, b.role);
    return json(200, { ok: true });
  }
  if (p === '/api/users/reset' && post) {
    const b = await body(req);
    await auth.resetPassword(sess, b.id, b.password);
    return json(200, { ok: true });
  }
  if (p === '/api/users/delete' && post) {
    auth.deleteUser(sess, (await body(req)).id);
    return json(200, { ok: true });
  }
  if (p === '/api/vault') return json(200, post ? data.vaultSave(sess, await body(req)) : data.vaultList(sess));
  if (p === '/api/vault/delete' && post) {
    data.vaultDelete(sess, (await body(req)).id);
    return json(200, { ok: true });
  }
  if (p === '/api/projects') return json(200, post ? data.projectSave(sess, await body(req)) : data.projects(sess));
  if (p === '/api/projects/delete' && post) {
    data.projectDelete(sess, (await body(req)).id);
    return json(200, { ok: true });
  }
  if (p === '/api/run' && post) return json(200, await startRun(sess, await body(req)));
  if (p === '/api/stop' && post) {
    const a = active.get(sess.user.id);
    if (a) a.stop = true;
    return json(200, { ok: !!a });
  }
  if (p === '/api/runs') return json(200, data.runs(sess).slice(-200).reverse());
  if (p === '/api/run-result') {
    const id = url.searchParams.get('id') || '';
    if (!data.runs(sess).some((r) => r.id === id)) throw new auth.AuthError('NOT_FOUND', 404);
    return json(200, JSON.parse(fs.readFileSync(path.join(store.runDir(id), 'result.json'), 'utf-8')));
  }
  if (p === '/api/shot') {
    const id = url.searchParams.get('run') || '';
    const f = path.basename(url.searchParams.get('f') || '');
    if (!/\.png$/.test(f) || !data.runs(sess).some((r) => r.id === id)) throw new auth.AuthError('NOT_FOUND', 404);
    return serveStatic(res, path.join(store.runDir(id), f));
  }
  throw new auth.AuthError('NOT_FOUND', 404);
}

/**
 * Handles one request. `base` is where AutoQA is mounted: '' when it runs on its own, '/aq' inside the run UI
 * (runner/server.js), which shares the same users and sessions.
 */
async function handle(req, res, base = '') {
  const url = new URL(req.url, `http://${req.headers.host}`);
  // Only this computer's own addresses (protects against DNS-rebinding pages in the browser).
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '')) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  if (base) {
    if (url.pathname === base) {
      res.writeHead(302, { Location: base + '/' });
      return res.end();
    }
    url.pathname = url.pathname.slice(base.length);
  }
  if (url.pathname.startsWith('/api/')) {
    // Every change must come from the AutoQA page itself (a custom header cannot be sent by another site).
    if (req.method === 'POST' && req.headers['x-autoqa'] !== '1') {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    const sess = auth.session(cookies(req)[COOKIE]);
    try {
      return await api(req, res, url, sess);
    } catch (e) {
      const status = e instanceof auth.AuthError ? e.status : 500;
      if (status === 500) console.error(e);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
      return res.end(JSON.stringify({ error: e instanceof auth.AuthError ? e.code : 'SERVER_ERROR' }));
    }
  }
  const file = path.normalize(path.join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname));
  if (!file.startsWith(PUBLIC)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  serveStatic(res, file);
}

module.exports = { handle, COOKIE, cookies };

if (require.main === module) {
  http.createServer((req, res) => handle(req, res)).listen(PORT, '127.0.0.1', () => console.log(`\n  AutoQA →  http://localhost:${PORT}\n`));
}
