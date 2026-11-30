/**
 * Sign-in to the run UI, with the same users and sessions as AutoQA (autoqa/server/auth.js), so one sign-in opens
 * both: the run UI and AutoQA in its "בדיקת אתרים" tab (mounted at /aq).
 * - The first visit shows a setup screen: the first user is created there and becomes the admin.
 * - Passwords are kept only as a scrypt hash; 5 wrong attempts in 10 minutes lock the username for a while.
 * - The session is an HttpOnly + SameSite=Strict cookie, kept in memory only (it holds the key that opens the
 *   user's encrypted vault), so after a server restart everyone signs in again.
 * - Admins manage users: add, change role, set a new password, delete. There is always one admin left.
 */
const auth = require('../autoqa/server/auth');
const { COOKIE, cookies } = require('../autoqa/server/index');
const cloud = require('./cloud-users');

const HE = {
  PASSWORD_SHORT: 'הסיסמה צריכה להיות 8 תווים לפחות',
  USERNAME_INVALID: 'שם המשתמש צריך להיות 3 תווים לפחות, באותיות אנגליות, ספרות או . _ - @',
  USERNAME_TAKEN: 'שם המשתמש הזה כבר קיים',
  ALREADY_SET_UP: 'כבר יש משתמשים',
  TOO_MANY_ATTEMPTS: 'יותר מדי ניסיונות. נסי שוב בעוד 10 דקות',
  BAD_LOGIN: 'שם משתמש או סיסמה לא נכונים',
  BAD_PASSWORD: 'הסיסמה הנוכחית לא נכונה',
  FORBIDDEN: 'רק מנהל יכול לנהל משתמשים',
  NOT_FOUND: 'המשתמש לא נמצא',
  LAST_ADMIN: 'חייב להישאר לפחות מנהל אחד',
  CANNOT_DELETE_SELF: 'אי אפשר למחוק את המשתמש שאיתו נכנסת',
  BAD_ROLE: 'הרשאה לא מוכרת',
  NOT_LOGGED_IN: 'צריך להיכנס קודם',
  // the shared cloud list
  PENDING: 'המשתמש עוד מחכה לאישור של מנהלת המערכת. אחרי האישור אפשר להיכנס',
  SIGNED_UP_PENDING: 'נרשמת בהצלחה! מנהלת המערכת צריכה לאשר אותך, ואחרי זה אפשר להיכנס',
  CONFIRM_EMAIL: 'נרשמת. נשלח אלייך מייל: לוחצים על הקישור שבו, ואחרי שמנהלת המערכת תאשר אפשר להיכנס',
  EMAIL_NOT_CONFIRMED: 'עוד לא אישרת את המייל. לוחצים על הקישור שנשלח אלייך במייל',
  EMAIL_TAKEN: 'המייל הזה כבר רשום. אפשר להיכנס איתו',
  EMAIL_INVALID: 'צריך לכתוב כתובת מייל תקינה',
  CLOUD_DOWN: 'אין חיבור לרשימת המשתמשים בענן. בודקים את האינטרנט ומנסים שוב',
  CLOUD_ERROR: 'רשימת המשתמשים בענן לא ענתה כמו שצריך. מנסים שוב בעוד רגע',
  SIGN_IN_AGAIN: 'כדי לנהל משתמשים צריך לצאת ולהיכנס שוב (המערכת הופעלה מחדש)',
};

const sessionOf = (req) => auth.session(cookies(req)[COOKIE]);

/** The signed-in user of this request, or null. */
const current = (req) => sessionOf(req)?.user || null;

const cookie = (sid) => `${COOKIE}=${sid || ''}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sid ? 30 * 24 * 60 * 60 : 0}`;
const userRow = (u) => ({ ...auth.publicUser(u), cloud: !!u.cloud });

/**
 * The /api/me/* routes. Returns true when the request was handled.
 *   GET  /api/me                 → { setup, user }
 *   POST /api/me/setup | login   { username, password }
 *   POST /api/me/logout
 *   POST /api/me/password        { current, next }
 *   GET/POST /api/me/users       (admin) list / add { username, password, role }
 *   POST /api/me/users/role      { id, role }
 *   POST /api/me/users/reset     { id, password }
 *   POST /api/me/users/delete    { id }
 */
async function route(req, res, pathname, body, json) {
  if (pathname !== '/api/me' && !pathname.startsWith('/api/me/')) return false;
  const post = req.method === 'POST';
  try {
    const sess = sessionOf(req);
    const sid = cookies(req)[COOKIE];
    if (pathname === '/api/me') return json(200, { cloud: cloud.enabled(), setup: cloud.enabled() ? false : auth.needsSetup(), user: sess ? userRow(sess.user) : null }), true;
    // The shared cloud list: the cloud checks the email and password, then the local copy of the user signs in.
    if (cloud.enabled() && (pathname === '/api/me/login' || pathname === '/api/me/signup') && post) {
      const b = await body(req);
      let c;
      try { c = pathname.endsWith('signup') ? await cloud.signUp(b.username, b.password) : await cloud.signIn(b.username, b.password); }
      catch (e) {
        // No internet: someone who already signed in on this computer can still enter (checked against the local copy).
        if (e.code !== 'CLOUD_DOWN' || pathname.endsWith('signup')) throw e;
        const r = await auth.login(b.username, b.password);
        res.setHeader('Set-Cookie', cookie(r.sid));
        return json(200, { ok: true, offline: true }), true;
      }
      const r = await auth.cloudSession(c.email, b.password, c.role);
      cloud.keep(r.sid, c.tokens);
      res.setHeader('Set-Cookie', cookie(r.sid));
      return json(200, { ok: true }), true;
    }
    if ((pathname === '/api/me/setup' || pathname === '/api/me/login') && post) {
      const b = await body(req);
      const r = pathname.endsWith('setup') ? await auth.setup(b.username, b.password) : await auth.login(b.username, b.password);
      res.setHeader('Set-Cookie', cookie(r.sid));
      return json(200, { ok: true }), true;
    }
    if (!sess) throw new auth.AuthError('NOT_LOGGED_IN', 401);
    if (pathname === '/api/me/logout' && post) {
      auth.logout(sid);
      cloud.forget(sid);
      res.setHeader('Set-Cookie', cookie(''));
      return json(200, { ok: true }), true;
    }
    if (pathname === '/api/me/password' && post) {
      const b = await body(req);
      if (cloud.enabled() && sess.user.cloud) await cloud.changePassword(sid, sess.user.username, b.current, b.next);
      await auth.changePassword(sess, b.current, b.next);
      return json(200, { ok: true }), true;
    }
    if (cloud.enabled() && (pathname === '/api/me/users' || pathname.startsWith('/api/me/users/'))) {
      auth.requireAdmin(sess);
      const b = post ? await body(req) : {};
      const what = pathname.slice('/api/me/users'.length).replace(/^\//, '');
      if (what === '' && post) await cloud.add(sid, b.username, b.password, ['admin', 'user', 'pending'].includes(b.role) ? b.role : 'user');
      else if (what === 'role') { const r = await cloud.setRole(sid, b.id, b.role); auth.cloudRoleChanged(r.username, r.role); }
      else if (what === 'delete') { const r = await cloud.remove(sid, b.id); if (r) auth.cloudRoleChanged(r.username, null); }
      else if (what) return json(404, { error: 'Not found' }), true;
      if (what) return json(200, { ok: true }), true;
      return json(200, await cloud.list(sid)), true;
    }
    if (pathname === '/api/me/users') {
      auth.requireAdmin(sess);
      if (post) {
        const b = await body(req);
        await auth.createUser(b.username, b.password, b.role === 'admin' ? 'admin' : 'user');
      }
      return json(200, auth.users().map(userRow)), true;
    }
    if (post && pathname.startsWith('/api/me/users/')) {
      const b = await body(req);
      const what = pathname.slice('/api/me/users/'.length);
      if (what === 'role') auth.setRole(sess, b.id, b.role);
      else if (what === 'reset') await auth.resetPassword(sess, b.id, b.password);
      else if (what === 'delete') auth.deleteUser(sess, b.id);
      else return json(404, { error: 'Not found' }), true;
      return json(200, { ok: true }), true;
    }
    return json(404, { error: 'Not found' }), true;
  } catch (e) {
    const known = e instanceof auth.AuthError || e instanceof cloud.CloudError;
    if (!known) console.error(e);
    json(known ? e.status : 500, { error: known ? HE[e.code] || e.code : 'שגיאה בשרת', code: known ? e.code : undefined, login: e.code === 'NOT_LOGGED_IN' });
    return true;
  }
}

module.exports = { current, route };
