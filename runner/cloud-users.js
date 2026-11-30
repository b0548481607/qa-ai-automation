/**
 * The shared users list in the cloud (Supabase), so every computer that runs the platform signs in against one list.
 * Turned on by runner/cloud.json { url, key } (the project address and its PUBLIC key: safe to ship, the table rules
 * in cloud/users-setup.sql decide who sees what). Without that file the platform keeps its users on this computer only.
 *
 * - Sign-up and sign-in are Supabase Auth: the password is checked there and stored there only as a hash.
 * - profiles.role: pending (waits for an admin) / user / admin. The first one to sign up is the admin.
 * - The cloud tokens of a signed-in user are kept in memory only (never on disk); an admin needs them to manage the
 *   list, so after a restart of the server the admin signs in again before managing users.
 */
const fs = require('fs');
const path = require('path');

const CFG_FILE = path.join(__dirname, 'cloud.json');
const cfg = (() => {
  try {
    const c = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
    return c.url && c.key ? { url: String(c.url).replace(/\/+$/, ''), key: String(c.key) } : null;
  } catch { return null; }
})();
const enabled = () => !!cfg;

class CloudError extends Error {
  constructor(code, status = 400) { super(code); this.code = code; this.status = status; }
}

async function call(pathname, { method = 'GET', token, body, prefer } = {}) {
  let r;
  try {
    r = await fetch(cfg.url + pathname, {
      method,
      headers: { apikey: cfg.key, 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(prefer ? { Prefer: prefer } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch { throw new CloudError('CLOUD_DOWN', 503); }
  const text = await r.text();
  let j = null;
  try { j = text ? JSON.parse(text) : null; } catch { j = null; }
  if (!r.ok) {
    const msg = String(j?.msg || j?.message || j?.error_description || j?.error || text || '');
    if (/LAST_ADMIN/.test(msg)) throw new CloudError('LAST_ADMIN');
    if (/CANNOT_DELETE_SELF/.test(msg)) throw new CloudError('CANNOT_DELETE_SELF');
    if (/FORBIDDEN/.test(msg)) throw new CloudError('FORBIDDEN', 403);
    if (/already (been )?registered|already exists/i.test(msg)) throw new CloudError('EMAIL_TAKEN');
    if (/invalid login|invalid_credentials|invalid grant/i.test(msg) || j?.error_code === 'invalid_credentials') throw new CloudError('BAD_LOGIN', 401);
    if (/email not confirmed/i.test(msg)) throw new CloudError('EMAIL_NOT_CONFIRMED', 401);
    if (/password/i.test(msg) && /(short|weak|least|characters)/i.test(msg)) throw new CloudError('PASSWORD_SHORT');
    if (/valid email|invalid.*email|email.*invalid/i.test(msg)) throw new CloudError('EMAIL_INVALID');
    if (r.status === 429) throw new CloudError('TOO_MANY_ATTEMPTS', 429);
    console.error('cloud users:', r.status, msg.slice(0, 300));
    throw new CloudError('CLOUD_ERROR', 502);
  }
  return j;
}

const tokens = new Map(); // local session id -> { access, refresh, until }
const keep = (sid, t) => tokens.set(sid, { access: t.access_token, refresh: t.refresh_token, until: Date.now() + (Number(t.expires_in) || 3600) * 1000 - 60000 });
const forget = (sid) => tokens.delete(sid);

/** A fresh access token of this session (refreshed when old), or an error asking to sign in again. */
async function accessOf(sid) {
  const t = tokens.get(sid);
  if (!t) throw new CloudError('SIGN_IN_AGAIN', 401);
  if (Date.now() < t.until) return t.access;
  const n = await call('/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: t.refresh } }).catch(() => null);
  if (!n?.access_token) { tokens.delete(sid); throw new CloudError('SIGN_IN_AGAIN', 401); }
  keep(sid, n);
  return n.access_token;
}

const profileOf = async (access, id) => (await call(`/rest/v1/profiles?id=eq.${encodeURIComponent(id)}&select=*`, { token: access }))?.[0] || null;

/** Checks the email and password in the cloud. Returns { email, role, tokens } of an approved user. */
async function signIn(email, password) {
  const t = await call('/auth/v1/token?grant_type=password', { method: 'POST', body: { email: String(email || '').trim().toLowerCase(), password: String(password || '') } });
  const p = await profileOf(t.access_token, t.user.id);
  if (!p) throw new CloudError('BAD_LOGIN', 401); // deleted from the list
  if (p.role === 'pending') throw new CloudError('PENDING', 403);
  await call('/rest/v1/rpc/touch_login', { method: 'POST', token: t.access_token, body: {} }).catch(() => {});
  return { email: p.email, role: p.role, tokens: t };
}

/** A new sign-up. The first one in the list becomes the admin and is signed in; the rest wait for approval. */
async function signUp(email, password) {
  const e = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new CloudError('EMAIL_INVALID');
  if (String(password || '').length < 8) throw new CloudError('PASSWORD_SHORT');
  const t = await call('/auth/v1/signup', { method: 'POST', body: { email: e, password: String(password) } });
  // With "confirm email" on, there is no session yet: the user confirms by email first.
  if (!t?.access_token) throw new CloudError('CONFIRM_EMAIL', 202);
  // Supabase answers an existing email with a fake user and no identities (so emails cannot be fished).
  if (Array.isArray(t.user?.identities) && !t.user.identities.length) throw new CloudError('EMAIL_TAKEN');
  const p = await profileOf(t.access_token, t.user.id);
  if (!p || p.role === 'pending') throw new CloudError('SIGNED_UP_PENDING', 202);
  await call('/rest/v1/rpc/touch_login', { method: 'POST', token: t.access_token, body: {} }).catch(() => {}); // signing up signs in too
  return { email: p.email, role: p.role, tokens: t };
}

/* ---------- the admin's list ---------- */
const row = (p) => ({ id: p.id, username: p.email, role: p.role, createdAt: p.created_at, lastLogin: p.last_login, logins: p.logins || 0 });
async function list(sid) {
  return ((await call('/rest/v1/profiles?select=*&order=created_at.asc', { token: await accessOf(sid) })) || []).map(row);
}
async function setRole(sid, id, role) {
  if (!['pending', 'user', 'admin'].includes(role)) throw new CloudError('BAD_ROLE');
  const r = await call(`/rest/v1/profiles?id=eq.${encodeURIComponent(id)}`, { method: 'PATCH', token: await accessOf(sid), body: { role }, prefer: 'return=representation' });
  if (!r?.length) throw new CloudError('FORBIDDEN', 403);
  return row(r[0]);
}
async function remove(sid, id) {
  const access = await accessOf(sid);
  const p = await profileOf(access, id);
  await call('/rest/v1/rpc/delete_user', { method: 'POST', token: access, body: { uid: id } });
  return p ? row(p) : null;
}
/** An admin adds a user: signed up with the password she chose, then given the role she chose. */
async function add(sid, email, password, role) {
  const e = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new CloudError('EMAIL_INVALID');
  if (String(password || '').length < 8) throw new CloudError('PASSWORD_SHORT');
  const t = await call('/auth/v1/signup', { method: 'POST', body: { email: e, password: String(password) } });
  const id = t?.user?.id;
  if (!id || (Array.isArray(t.user.identities) && !t.user.identities.length)) throw new CloudError('EMAIL_TAKEN');
  if (role && role !== 'pending') await setRole(sid, id, role);
}
/** The signed-in user changes her own password (the current one is checked first). */
async function changePassword(sid, email, current, next) {
  if (String(next || '').length < 8) throw new CloudError('PASSWORD_SHORT');
  await call('/auth/v1/token?grant_type=password', { method: 'POST', body: { email, password: String(current || '') } }).catch((e) => {
    throw e.code === 'BAD_LOGIN' ? new CloudError('BAD_PASSWORD', 401) : e;
  });
  await call('/auth/v1/user', { method: 'PUT', token: await accessOf(sid), body: { password: String(next) } });
}

module.exports = { enabled, CloudError, signIn, signUp, keep, forget, list, setRole, remove, add, changePassword };
