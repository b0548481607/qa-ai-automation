/**
 * Users and sessions.
 * The first user (created on the setup screen) is the admin and can add more users.
 * A session keeps the user's unwrapped data key in memory only, so the vault can be decrypted while logged in.
 */
const store = require('./store');
const c = require('./crypto');

const SESSION_IDLE_MS = 12 * 60 * 60 * 1000;
const sessions = new Map(); // sid -> { userId, dataKey, seen }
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
  return { sid, user: publicUser(user) };
}

function session(sid) {
  const s = sid && sessions.get(sid);
  if (!s) return null;
  if (Date.now() - s.seen > SESSION_IDLE_MS) {
    sessions.delete(sid);
    return null;
  }
  const user = users().find((u) => u.id === s.userId);
  if (!user) return null;
  s.seen = Date.now();
  return { ...s, user };
}

const logout = (sid) => sessions.delete(sid);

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

module.exports = { AuthError, needsSetup, setup, login, logout, session, createUser, changePassword, setLang, requireAdmin, publicUser, users };
