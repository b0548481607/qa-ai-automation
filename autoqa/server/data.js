/**
 * Projects (sites, environments, pages), the credentials vault and run history – all per user.
 * Vault usernames and passwords are encrypted with the user's data key; the API never returns a password.
 */
const store = require('./store');
const c = require('./crypto');
const { AuthError } = require('./auth');

const str = (v, max = 300) => String(v ?? '').trim().slice(0, max);

function cleanUrl(v) {
  const s = str(v, 2000);
  if (!s) return '';
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new AuthError('URL_INVALID');
  }
  if (!['http:', 'https:'].includes(u.protocol)) throw new AuthError('URL_INVALID');
  return u.toString();
}

/* ---------- vault ---------- */
function vaultList(sess) {
  return store
    .read('vault', [])
    .filter((v) => v.owner === sess.user.id)
    .map((v) => ({ id: v.id, label: v.label, username: c.decrypt(sess.dataKey, v.username), updatedAt: v.updatedAt }));
}

function vaultSave(sess, b) {
  const label = str(b.label, 80);
  if (!label) throw new AuthError('LABEL_REQUIRED');
  const now = new Date().toISOString();
  let saved;
  store.update('vault', [], (all) => {
    let v = b.id && all.find((x) => x.id === b.id && x.owner === sess.user.id);
    if (!v) {
      if (!b.password) throw new AuthError('PASSWORD_REQUIRED');
      v = { id: c.id(), owner: sess.user.id, createdAt: now };
      all.push(v);
    }
    v.label = label;
    v.username = c.encrypt(sess.dataKey, str(b.username, 200));
    // An empty password on edit keeps the saved one.
    if (b.password) v.password = c.encrypt(sess.dataKey, String(b.password).slice(0, 500));
    v.updatedAt = now;
    saved = v.id;
  });
  return { id: saved };
}

function vaultDelete(sess, id) {
  const used = projects(sess).some((p) => p.envs.some((e) => e.auth?.credentialId === id));
  if (used) throw new AuthError('CREDENTIAL_IN_USE');
  store.update('vault', [], (all) => all.filter((v) => !(v.id === id && v.owner === sess.user.id)));
}

/** Decrypted credential, for the runner only (kept in memory, never written or logged). */
function credential(sess, id) {
  const v = store.read('vault', []).find((x) => x.id === id && x.owner === sess.user.id);
  if (!v) return null;
  return { username: c.decrypt(sess.dataKey, v.username), password: c.decrypt(sess.dataKey, v.password) };
}

/* ---------- projects ---------- */
const projects = (sess) => store.read('projects', []).filter((p) => p.owner === sess.user.id);
const project = (sess, id) => projects(sess).find((p) => p.id === id);

function cleanProject(b) {
  const name = str(b.name, 80);
  if (!name) throw new AuthError('NAME_REQUIRED');
  const envs = (Array.isArray(b.envs) ? b.envs : []).slice(0, 10).map((e) => {
    const mode = e.auth?.mode === 'form' ? 'form' : 'none';
    return {
      id: str(e.id, 20) || c.id(),
      name: str(e.name, 40) || 'ENV',
      baseUrl: cleanUrl(e.baseUrl),
      auth: {
        mode,
        loginUrl: mode === 'form' ? cleanUrl(e.auth.loginUrl) : '',
        credentialId: mode === 'form' ? str(e.auth.credentialId, 20) : '',
        userSelector: str(e.auth?.userSelector, 200),
        passSelector: str(e.auth?.passSelector, 200),
        submitSelector: str(e.auth?.submitSelector, 200),
        successText: str(e.auth?.successText, 200),
      },
    };
  });
  if (!envs.length || envs.some((e) => !e.baseUrl)) throw new AuthError('ENV_URL_REQUIRED');
  if (envs.some((e) => e.auth.mode === 'form' && !e.auth.credentialId)) throw new AuthError('CREDENTIAL_REQUIRED');
  const pages = (Array.isArray(b.pages) ? b.pages : []).slice(0, 100).map((p) => {
    let path = str(p.path, 500) || '/';
    if (!path.startsWith('/')) path = '/' + path;
    return {
      id: str(p.id, 20) || c.id(),
      name: str(p.name, 80) || path,
      path,
      expectText: (Array.isArray(p.expectText) ? p.expectText : []).map((t) => str(t, 200)).filter(Boolean).slice(0, 20),
      absentText: (Array.isArray(p.absentText) ? p.absentText : []).map((t) => str(t, 200)).filter(Boolean).slice(0, 20),
    };
  });
  if (!pages.length) pages.push({ id: c.id(), name: 'Home', path: '/', expectText: [], absentText: [] });
  const o = b.options || {};
  // Run UI settings of the project (kept as they are when a save does not send them).
  const extra = {};
  if (b.dashboard !== undefined) extra.dashboard = { dev: b.dashboard?.dev ? cleanUrl(b.dashboard.dev) : '', prod: b.dashboard?.prod ? cleanUrl(b.dashboard.prod) : '' };
  if (b.api !== undefined) extra.api = { dev: b.api?.dev ? cleanUrl(b.api.dev) : '', prod: b.api?.prod ? cleanUrl(b.api.prod) : '' };
  // The site needs no saved sign-in (its tests sign in by themselves, or it has no sign-in).
  // The languages the site has (language codes), for runs per language.
  if (b.langs !== undefined) extra.langs = (Array.isArray(b.langs) ? b.langs : []).map((l) => str(l, 5).toLowerCase()).filter((l) => /^[a-z]{2}$/.test(l)).slice(0, 20);
  if (b.noLogin !== undefined) extra.noLogin = !!b.noLogin;
  if (b.testsDir !== undefined) {
    const d = str(b.testsDir, 120).replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, '');
    if (d && !/^tests(\/[\w-]+)+$/.test(d)) throw new AuthError('TESTS_DIR_INVALID');
    extra.testsDir = d;
  }
  if (b.azure !== undefined) extra.azure = b.azure?.org && b.azure?.project ? { org: str(b.azure.org, 100), project: str(b.azure.project, 100) } : null;
  return {
    ...extra,
    name,
    description: str(b.description, 500),
    envs,
    pages,
    options: {
      brokenLinks: o.brokenLinks !== false,
      jsErrors: o.jsErrors !== false,
      failedRequests: o.failedRequests !== false,
      maxLoadSec: Math.min(120, Math.max(1, Number(o.maxLoadSec) || 10)),
      viewport: ['desktop', 'mobile'].includes(o.viewport) ? o.viewport : 'desktop',
    },
  };
}

function projectSave(sess, b) {
  const clean = cleanProject(b);
  const now = new Date().toISOString();
  let id;
  store.update('projects', [], (all) => {
    let p = b.id && all.find((x) => x.id === b.id && x.owner === sess.user.id);
    if (!p) {
      p = { id: c.id(), owner: sess.user.id, createdAt: now };
      all.push(p);
    }
    Object.assign(p, clean, { updatedAt: now });
    id = p.id;
  });
  return { id };
}

function projectDelete(sess, id) {
  store.update('projects', [], (all) => all.filter((p) => !(p.id === id && p.owner === sess.user.id)));
}

/* ---------- runs ---------- */
const runs = (sess) => store.read('runs', []).filter((r) => r.owner === sess.user.id);
function runSave(entry) {
  store.update('runs', [], (all) => {
    all.push(entry);
    return all.slice(-2000);
  });
}

module.exports = { vaultList, vaultSave, vaultDelete, credential, projects, project, projectSave, projectDelete, runs, runSave };
