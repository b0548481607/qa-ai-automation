/**
 * Automatic check of a work item's page, after the user confirmed what to check.
 * Opens the page in the chosen environment with the saved login (.auth/<env>.json), optionally through
 * the menu link, and runs the confirmed checks. Read-only: it never fills forms or saves anything.
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('@playwright/test');
const { applyBypass } = require('./vercel');

const ROOT = path.join(__dirname, '..');
const CHECKS_DIR = path.join(ROOT, 'reports', 'checks');
const CHANNEL = process.env.PW_CHANNEL === 'chromium' ? undefined : process.env.PW_CHANNEL || 'chrome';
// Query parameters that do not filter the data.
const NEUTRAL_PARAMS = ['page', 'take', 'limit', 'per_page', 'sort', 'sort_by', 'order', 'lang', 'locale', 'tab'];
const HEBREW = /[֐-׿]{2,}[֐-׿\s"'\-.,]*/g;

class CheckError extends Error {}

// Short network drops (the local filtering proxy at 127.0.0.1:3128 sometimes does not answer).
const TRANSIENT = /ERR_PROXY_CONNECTION_FAILED|ERR_NETWORK_CHANGED|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_TUNNEL_CONNECTION_FAILED|ERR_INTERNET_DISCONNECTED/;

async function goto(page, url) {
  for (let i = 1; ; i++) {
    try {
      return await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    } catch (e) {
      const transient = TRANSIENT.test(e.message);
      if (transient && i < 3) {
        await page.waitForTimeout(3000 * i);
        continue;
      }
      if (transient) throw new CheckError('בעיית רשת: תוכנת הסינון במחשב (Proxy בכתובת 127.0.0.1:3128) לא ענתה, גם אחרי 3 ניסיונות. נסי שוב בעוד רגע.');
      if (/Timeout/i.test(e.message)) throw new CheckError(`הדף לא נטען תוך דקה: ${url}`);
      throw e;
    }
  }
}

async function settle(page) {
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
  await page.waitForTimeout(1500);
  const gotIt = page.getByRole('button', { name: 'Got it' });
  if (await gotIt.isVisible().catch(() => false)) await gotIt.click().catch(() => {});
}

function assertLoggedIn(page, envLabel) {
  const u = new URL(page.url());
  if (u.host === 'vercel.com' || /(^|\.)accounts\./.test(u.host) || /login|signin/i.test(u.pathname)) {
    throw new CheckError(`ההתחברות ל-${envLabel} פגה. בלשונית "בדיקות אוטומטיות" לוחצים "התחברות לסביבה", ואז מנסים שוב.`);
  }
}

const filterParams = (u) => [...u.searchParams.keys()].filter((k) => !NEUTRAL_PARAMS.includes(k.toLowerCase()));

async function autoCheck(o) {
  const envLabel = o.env === 'prod' ? 'ייצור' : 'DEV';
  const state = path.join(ROOT, '.auth', `${o.env}.json`);
  if (!fs.existsSync(state)) throw new CheckError(`לא מחוברת ל-${envLabel}. בלשונית "בדיקות אוטומטיות" לוחצים "התחברות לסביבה".`);
  let target;
  try {
    target = new URL(o.url);
  } catch {
    throw new CheckError('כתובת הדף לא תקינה');
  }

  const browser = await chromium.launch({ channel: CHANNEL, headless: !o.headed });
  try {
    const ctx = await browser.newContext({ storageState: state, viewport: { width: 1440, height: 900 }, locale: 'en-GB' });
    await applyBypass(ctx, o.env);
    const page = await ctx.newPage();
    const consoleErrors = [];
    const failed = [];
    page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text().slice(0, 200)));
    page.on('response', (r) => {
      if (r.status() >= 400 && ['xhr', 'fetch', 'document'].includes(r.request().resourceType())) failed.push(`${r.status()} ${r.url().slice(0, 140)}`);
    });
    const steps = [];
    let menuHref = null;

    if (o.viaMenu) {
      const start = o.startUrl || target.origin + '/';
      await goto(page, start);
      await settle(page);
      assertLoggedIn(page, envLabel);
      steps.push(`נכנסתי לעמוד הראשי: ${start}`);
      const link = page.locator(`a[href*="${target.pathname}"]`).first();
      if (await link.count()) {
        menuHref = await link.getAttribute('href');
        const text = ((await link.innerText().catch(() => '')) || '').trim() || target.pathname;
        await link.click({ force: true });
        await page.waitForURL((u) => u.pathname.startsWith(target.pathname), { timeout: 20_000 }).catch(() => {});
        steps.push(`לחצתי בתפריט על "${text}" (הקישור: ${menuHref})`);
      } else {
        steps.push(`לא מצאתי בתפריט קישור לדף ${target.pathname}, ולכן נכנסתי ישירות לכתובת`);
        await goto(page, target.href);
      }
    } else {
      await goto(page, target.href);
      steps.push(`נכנסתי ישירות לכתובת: ${target.href}`);
    }
    await settle(page);
    assertLoggedIn(page, envLabel);

    const finalUrl = new URL(page.url());
    const body = await page.locator('body').innerText().catch(() => '');
    const checks = [];
    const onPage = finalUrl.pathname.startsWith(target.pathname);
    checks.push({
      name: 'הדף נטען',
      ok: onPage && body.trim().length > 30 && !/something went wrong|application error|page not found/i.test(body),
      detail: onPage ? `הכתובת אחרי הטעינה: ${finalUrl.href}` : `הגעתי לדף אחר: ${finalUrl.href}`,
    });
    checks.push({
      name: 'אין בקשות שנכשלו',
      ok: failed.length === 0,
      soft: true,
      detail: failed.length ? failed.slice(0, 5).join(' · ') : 'כל הבקשות של הדף הצליחו',
    });
    if (o.noFilter) {
      const params = filterParams(finalUrl);
      const hrefParams = menuHref ? filterParams(new URL(menuHref, finalUrl)) : [];
      const found = [...new Set([...params, ...hrefParams])];
      checks.push({
        name: 'נפתח בלי סינון (לפי הכתובת)',
        ok: found.length === 0,
        detail: found.length
          ? `נמצאו פרמטרים של סינון: ${found.map((k) => `${k}=${finalUrl.searchParams.get(k) ?? new URL(menuHref, finalUrl).searchParams.get(k) ?? ''}`).join(', ')}`
          : `אין פרמטרים של סינון בכתובת${menuHref ? ' ובקישור שבתפריט' : ''}`,
      });
      checks.push({ name: 'אין מסנן מסומן במסך', manual: true, detail: 'את זה המערכת לא יודעת לזהות בוודאות. כדאי להסתכל בצילום המסך' });
    }
    if (o.noHebrew) {
      const hits = [...new Set((body.match(HEBREW) || []).map((h) => h.trim()))].slice(0, 6);
      checks.push({ name: 'אין עברית בדף', ok: hits.length === 0, detail: hits.length ? `נמצא: ${hits.join(' | ')}` : 'לא נמצאה עברית' });
    }
    const lower = body.toLowerCase();
    for (const t of o.expectText || []) checks.push({ name: `הטקסט "${t}" מופיע`, ok: lower.includes(t.toLowerCase()) });
    for (const t of o.absentText || []) checks.push({ name: `הטקסט "${t}" לא מופיע`, ok: !lower.includes(t.toLowerCase()) });
    for (const t of o.manual || []) checks.push({ name: t, manual: true, detail: 'לא נבדק אוטומטית. צריך לבדוק בעין' });

    fs.mkdirSync(CHECKS_DIR, { recursive: true });
    const shot = path.join(CHECKS_DIR, `${o.id || 'check'}-${o.env}-${Date.now()}.png`);
    await page.screenshot({ path: shot, fullPage: true });

    const hard = checks.filter((c) => !c.soft && !c.manual);
    const verdict = hard.some((c) => !c.ok) ? 'fail' : checks.some((c) => c.manual || !c.ok) ? 'review' : 'pass';
    return { verdict, checks, steps, finalUrl: finalUrl.href, menuHref, consoleErrors: consoleErrors.slice(0, 10), shot };
  } finally {
    await browser.close();
  }
}

module.exports = { autoCheck, CheckError };
