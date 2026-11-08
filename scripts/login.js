/**
 * One-time login per environment.
 * Opens a real browser window – you log in yourself (Vercel on DEV, then the site, including an email code if asked).
 * The session is saved to .auth/<env>.json (ignored by git) and reused by all tests.
 *
 *   npm run login:dev
 *   npm run login:prod
 */
const { chromium } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const envName = (process.env.TEST_ENV || 'dev').toLowerCase();
const ENV = {
  // The same addresses as config/environments.ts (SITE_URL_* / DASHBOARD_URL_*).
  dev: { dashboard: process.env.DASHBOARD_URL_DEV || 'https://dashboard.example.dev', site: process.env.SITE_URL_DEV || 'https://site.example.dev', file: process.env.QA_STORAGE_DEV || '.auth/dev.json' },
  prod: { dashboard: process.env.DASHBOARD_URL_PROD || 'https://dashboard.example.com', site: process.env.SITE_URL_PROD || 'https://site.example.com', file: process.env.QA_STORAGE_PROD || '.auth/prod.json' },
}[envName];
const WAIT_MINUTES = 15;
// The saved email + password of this environment (settings tab), filled in by the window itself.
const creds = require('../runner/secrets').read(process.env[`QA_CREDS_${envName.toUpperCase()}`] || envName);
const filled = new WeakSet();

// The site login page: email, password, Remember me, Login. Filled once per page; an email code (if sent) stays for you.
async function autoFill(page) {
  if (!creds || filled.has(page)) return;
  const email = page.locator('input[name=email], input[type=email]').first();
  if (!(await email.isVisible().catch(() => false))) return;
  filled.add(page);
  await email.fill(creds.user);
  await page.locator('input[type=password]').first().fill(creds.password);
  const remember = page.getByRole('checkbox').first();
  if ((await remember.count()) && (await remember.getAttribute('aria-checked')) !== 'true' && !(await remember.isChecked().catch(() => false))) await remember.click().catch(() => {});
  await page.locator('button[type=submit]').click();
  console.log('  ✔ המייל והסיסמה מולאו לבד. אם נשלח קוד למייל, מקלידים אותו בחלון.');
}

// Logged in = the dashboard itself is shown, with no password field. The URL alone is not enough: Vercel's protection
// page and the first load of the dashboard (before the redirect to the login page) are on the same address.
// Set LOGGED_IN_SELECTOR to an element only a signed-in user sees (default: a navigation menu).
async function isLoggedIn(page, host) {
  const u = new URL(page.url());
  if (u.host !== host || /login|signin|verify|otp|two-factor|password|sso/i.test(u.pathname)) return false;
  if (await page.locator('input[type=password]').first().isVisible().catch(() => false)) return false;
  return (await page.locator(process.env.LOGGED_IN_SELECTOR || 'nav, [role=navigation]').count().catch(() => 0)) > 0;
}

(async () => {
  if (!ENV) throw new Error('TEST_ENV must be dev or prod');
  // Installed Google Chrome: the corporate network blocks downloading Playwright's own Chromium.
  const channel = process.env.PW_CHANNEL === 'chromium' ? undefined : process.env.PW_CHANNEL || 'chrome';
  const browser = await chromium.launch({ headless: false, channel });
  // Starts from the saved login: when it is still valid the dashboard opens right away, it is saved again and the window closes.
  const saved = fs.existsSync(ENV.file) ? ENV.file : undefined;
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, storageState: saved });
  // With the Vercel bypass secret (set in the runner's settings) DEV opens without a Vercel login.
  if (await require('../runner/vercel').applyBypass(context, envName)) console.log('  ✔ מפתח Vercel מוגדר – אין צורך להתחבר ל-Vercel');
  const page = await context.newPage();
  await page.goto(ENV.dashboard).catch(() => {});

  console.log(`\n  התחברי בחלון שנפתח (כולל קוד מהמייל אם נשלח). יש לך ${WAIT_MINUTES} דקות.`);
  console.log('  חשוב: לסמן Remember me, כדי שההתחברות תישמר לזמן ארוך.');
  console.log('  כשהדשבורד ייטען עם התפריט – ההתחברות תישמר והחלון ייסגר לבד.\n');
  const host = new URL(ENV.dashboard).host;
  const deadline = Date.now() + WAIT_MINUTES * 60_000;
  let closed = false;
  browser.on('disconnected', () => (closed = true));
  for (;;) {
    if (closed) throw new Error('חלון הדפדפן נסגר לפני שההתחברות הסתיימה. לא נשמר כלום – אפשר ללחוץ שוב "התחברות".');
    if (Date.now() > deadline) throw new Error(`עברו ${WAIT_MINUTES} דקות בלי שהדשבורד נטען. לא נשמר כלום – אפשר ללחוץ שוב "התחברות".`);
    // The login may continue in another tab (for example a link from the email).
    const pages = context.pages();
    for (const p of pages) await autoFill(p).catch(() => {});
    const results = await Promise.all(pages.map((p) => isLoggedIn(p, host).catch(() => false)));
    if (results.some(Boolean)) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  await page.waitForLoadState('networkidle').catch(() => {});

  // Visit the site too, so its cookies (and Vercel protection on DEV) are stored.
  await page.goto(ENV.site).catch(() => {});
  await page.waitForLoadState('networkidle').catch(() => {});

  fs.mkdirSync(path.dirname(ENV.file), { recursive: true });
  const state = await context.storageState({ path: ENV.file });
  console.log(`  ✔ ההתחברות נשמרה ב-${ENV.file}`);
  if (!state.cookies.some((c) => /^remember_web/.test(c.name))) {
    console.log('  ⚠ לא סומן Remember me – ההתחברות תחזיק רק כשעתיים. בפעם הבאה כדאי לסמן אותו.');
  }
  console.log('');
  await browser.close();
})().catch(async (e) => {
  console.error('  ✖ ' + e.message);
  process.exit(1);
});
