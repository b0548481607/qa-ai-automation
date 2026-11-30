/**
 * Users and sessions.
 * The first user (created on the setup screen) is the admin and can add more users.
 * A session keeps the user's unwrapped data key in memory only, so the vault can be decrypted while logged in.
 */
const store = require('./store');
const c = require('./crypto');

const SESSION_IDLE_MS = 30 * 24 * 60 * 60 * 1000; // signed in for 30 days without use
const sessions = new Map(); // sid -> { userId, dataKey, seen }
// Kept on disk too (only a hash of the id, never the vault key), so a restart of the server does not sign anyone out.
const nodeCrypto = require('crypto');
const sidHash = (sid) => nodeCrypto.createHash('sha256').update(String(sid)).digest('hex');
function keepSession(sid, userId) {
  store.update('sessions', [], (all) => [...all.filter((x) => Date.now() - x.seen < SESSION_IDLE_MS && x.h !== sidHash(sid)), { h: sidHash(sid), userId, seen: Date.now() }]);
}
function dropSession(sid) {
  store.update('sessions', [], (all) => all.filter((x) => x.h !== sidHash(sid)));
}
const failures = new Map(); // username -> [timestamps]
const MAX_FAILS = 5;
const FAIL_WINDOW_MS = 10 * 60 * 1000;

class AuthError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const users = () => store.read('users', []);
const publicUser = (u) => ({ id: u.id, username: u.username, role: u.role, lang: u.lang || 'he', createdAt: u.createdAt });
const normName = (s) => String(s || '').trim().toLowerCase();

function checkNewPassword(p) {
  if (String(p || '').length < 8) throw new AuthError('PASSWORD_SHORT');
}

async function createUser(username, password, role) {
  const name = normName(username);
  if (!/^[a-z0-9._@-]{3,60}$/.test(name)) throw new AuthError('USERNAME_INVALID');
  checkNewPassword(password);
  if (users().some((u) => u.username === name)) throw new AuthError('USERNAME_TAKEN');
  const { dataKey, wrap } = await c.newKeyWrap(password);
  const user = { id: c.id(), username: name, role, pass: await c.hashPassword(password), wrap, lang: 'he', createdAt: new Date().toISOString() };
  store.update('users', [], (all) => void all.push(user));
  return { user, dataKey };
}

const needsSetup = () => users().length === 0;

async function setup(username, password) {
  if (!needsSetup()) throw new AuthError('ALREADY_SET_UP', 403);
  const { user, dataKey } = await createUser(username, password, 'admin');
  return startSession(user, dataKey);
}

async function login(username, password) {
  const name = normName(username);
  const recent = (failures.get(name) || []).filter((t) => Date.now() - t < FAIL_WINDOW_MS);
  if (recent.length >= MAX_FAILS) throw new AuthError('TOO_MANY_ATTEMPTS', 429);
  const user = users().find((u) => u.username === name);
  // The hash is computed even for an unknown user, so the response time does not reveal which usernames exist.
  const ok = await c.verifyPassword(password, user?.pass || { salt: 'AAAAAAAAAAAAAAAAAAAAAA==', hash: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' });
  if (!user || !ok) {
    failures.set(name, [...recent, Date.now()]);
    throw new AuthError('BAD_LOGIN', 401);
  }
  failures.delete(name);
  return startSession(user, await c.unwrapKey(password, user.wrap));
}

function startSession(user, dataKey) {
  const sid = c.token();
  sessions.set(sid, { userId: user.id, dataKey, seen: Date.now() });
  keepSession(sid, user.id);
  return { sid, user: publicUser(user) };
}

function session(sid) {
  let s = sid && sessions.get(sid);
  // After a restart: a session kept on disk is taken back (without the vault key).
  if (!s && sid) {
    const kept = store.read('sessions', []).find((x) => x.h === sidHash(sid) && Date.now() - x.seen < SESSION_IDLE_MS);
    if (kept) { s = { userId: kept.userId, dataKey: null, seen: kept.seen }; sessions.set(sid, s); }
  }
  if (!s) return null;
  if (Date.now() - s.seen > SESSION_IDLE_MS) {
    sessions.delete(sid);
    return null;
  }
  const user = users().find((u) => u.id === s.userId);
  if (!user) return null;
  // the time it was last used, on disk at most once an hour
  if (Date.now() - s.seen > 60 * 60 * 1000) keepSession(sid, s.userId);
  s.seen = Date.now();
  return { ...s, user };
}

/**
 * A user who signed in through the shared cloud list: the cloud already checked the password, so here the local
 * copy (that owns this user's projects and vault) is found by email or made, its role follows the cloud, and a
 * session starts. If the password was changed in the cloud, the vault key cannot be opened with the new one, so a
 * new vault key is made (saved site passwords are entered again), the same as an admin's password reset.
 */
async function cloudSession(email, password, role) {
  const name = normName(email);
  let user = users().find((u) => u.username === name);
  if (!user) {
    const made = await createUserTrusted(name, password, role);
    return startSession(made.user, made.dataKey);
  }
  let dataKey = null;
  try { dataKey = await c.unwrapKey(password, user.wrap); } catch { dataKey = null; }
  const fix = {};
  if (!dataKey) {
    const fresh = await c.newKeyWrap(password);
    dataKey = fresh.dataKey;
    Object.assign(fix, { pass: await c.hashPassword(password), wrap: fresh.wrap });
    store.update('vault', [], (all) => all.filter((v) => v.owner !== user.id));
  } else if (!(await c.verifyPassword(password, user.pass))) fix.pass = await c.hashPassword(password);
  if (user.role !== role) fix.role = role;
  if (!user.cloud) fix.cloud = true; // from now on her password lives in the cloud list
  if (Object.keys(fix).length) store.update('users', [], (all) => void Object.assign(all.find((x) => x.id === user.id), fix));
  user = users().find((u) => u.id === user.id);
  return startSession(user, dataKey);
}
// The local copy of a cloud user: any email is a valid name (the cloud checked it).
async function createUserTrusted(name, password, role) {
  const { dataKey, wrap } = await c.newKeyWrap(password);
  const user = { id: c.id(), username: name, role, pass: await c.hashPassword(password), wrap, lang: 'he', createdAt: new Date().toISOString(), cloud: true };
  store.update('users', [], (all) => void all.push(user));
  return { user, dataKey };
}
/** The local copy follows a role change made in the cloud list; a user deleted or not approved there loses the local sessions. */
function cloudRoleChanged(email, role) {
  const u = users().find((x) => x.username === normName(email));
  if (!u) return;
  if (role !== 'admin' && role !== 'user') {
    endSessionsOf(u.id);
    store.update('sessions', [], (all) => all.filter((x) => x.userId !== u.id)); // the kept ones too, or a restart brings them back
    return;
  }
  store.update('users', [], (all) => void (all.find((x) => x.id === u.id).role = role));
}

const logout = (sid) => { sessions.delete(sid); dropSession(sid); };

async function changePassword(sess, current, next) {
  if (!(await c.verifyPassword(current, sess.user.pass))) throw new AuthError('BAD_PASSWORD', 401);
  checkNewPassword(next);
  // The data key stays the same (so the vault does not need re-encrypting); only its wrapping changes.
  const pass = await c.hashPassword(next);
  const wrap = await c.wrapKey(next, sess.dataKey);
  store.update('users', [], (all) => {
    const u = all.find((x) => x.id === sess.user.id);
    u.pass = pass;
    u.wrap = wrap;
  });
}

function setLang(sess, lang) {
  if (!['he', 'en'].includes(lang)) throw new AuthError('BAD_LANG');
  store.update('users', [], (all) => void (all.find((x) => x.id === sess.user.id).lang = lang));
}

function requireAdmin(sess) {
  if (sess.user.role !== 'admin') throw new AuthError('FORBIDDEN', 403);
}

/* ---------- user management (admin) ---------- */
const findUser = (id) => {
  const u = users().find((x) => x.id === id);
  if (!u) throw new AuthError('NOT_FOUND', 404);
  return u;
};
const endSessionsOf = (id) => {
  for (const [sid, s] of sessions) if (s.userId === id) sessions.delete(sid);
};
// There is always at least one admin left.
const lastAdmin = (u) => u.role === 'admin' && users().filter((x) => x.role === 'admin').length === 1;

function setRole(sess, id, role) {
  requireAdmin(sess);
  if (!['admin', 'user'].includes(role)) throw new AuthError('BAD_ROLE');
  const u = findUser(id);
  if (role === 'user' && lastAdmin(u)) throw new AuthError('LAST_ADMIN');
  store.update('users', [], (all) => void (all.find((x) => x.id === id).role = role));
}

/**
 * A new password set by the admin (the user forgot theirs). The vault is encrypted with a key that only the old
 * password opens, so that user's saved site credentials are deleted and they enter them again.
 */
async function resetPassword(sess, id, password) {
  requireAdmin(sess);
  findUser(id);
  checkNewPassword(password);
  const pass = await c.hashPassword(password);
  const { wrap } = await c.newKeyWrap(password);
  store.update('users', [], (all) => {
    const u = all.find((x) => x.id === id);
    u.pass = pass;
    u.wrap = wrap;
  });
  store.update('vault', [], (all) => all.filter((v) => v.owner !== id));
  endSessionsOf(id);
}

function deleteUser(sess, id) {
  requireAdmin(sess);
  const u = findUser(id);
  if (id === sess.user.id) throw new AuthError('CANNOT_DELETE_SELF');
  if (lastAdmin(u)) throw new AuthError('LAST_ADMIN');
  store.update('users', [], (all) => all.filter((x) => x.id !== id));
  store.update('vault', [], (all) => all.filter((v) => v.owner !== id));
  endSessionsOf(id);
}

module.exports = { AuthError, needsSetup, setup, login, logout, session, createUser, changePassword, setLang, requireAdmin, publicUser, users, setRole, resetPassword, deleteUser, cloudSession, cloudRoleChanged };
