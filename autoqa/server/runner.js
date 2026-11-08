/**
 * Generic checks for any website, read-only: it opens pages and looks, it never submits forms other than the login.
 *
 * Each page becomes one test with a checks table: { k, expected, actual, ok }.
 * k is a check code translated by the UI; expected/actual are plain values, or "@word" tokens the UI translates.
 * ok=null means "not checked" (recorded without failing).
 */
const fs = require('fs');
const path = require('path');
const { chromium, devices } = require('playwright-core');
const store = require('./store');

const CHANNEL = process.env.AUTOQA_BROWSER || 'chrome';
const RISKY_LINK = /logout|log-out|signout|sign-out|delete|remove|unsubscribe|destroy/i;
const MAX_LINKS = 20;
const TRANSIENT = /ERR_PROXY_CONNECTION_FAILED|ERR_NETWORK_CHANGED|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_TUNNEL_CONNECTION_FAILED|ERR_INTERNET_DISCONNECTED/;

async function goto(page, url, timeout) {
  for (let i = 1; ; i++) {
    try {
      return await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
    } catch (e) {
      if (TRANSIENT.test(e.message) && i < 3) {
        await page.waitForTimeout(2000 * i);
        continue;
      }
      throw e;
    }
  }
}

const firstVisible = async (page, selectors) => {
  for (const s of selectors) {
    const l = page.locator(s).first();
    if (await l.isVisible().catch(() => false)) return l;
  }
  return null;
};

const USER_FIELDS = ['input[autocomplete=username]', 'input[type=email]', 'input[name*=user i]', 'input[name*=email i]', 'input[name*=login i]', 'input[id*=user i]', 'input[id*=email i]', 'input[type=text]'];
const SUBMIT = ['button[type=submit]', 'input[type=submit]', 'button:has-text("Log in")', 'button:has-text("Login")', 'button:has-text("Sign in")', 'button:has-text("Continue")', 'button:has-text("התחבר")', 'button:has-text("כניסה")', 'button:has-text("המשך")'];

async function submit(page, selector) {
  const btn = selector ? page.locator(selector).first() : await firstVisible(page, SUBMIT);
  if (btn) await btn.click();
  else await page.keyboard.press('Enter');
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
}

/** Fills a login form. Supports a two-step form (username first, then password). */
async function autoLogin(page, env, cred, timeout) {
  const a = env.auth;
  const checks = [];
  await goto(page, a.loginUrl || env.baseUrl, timeout);
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
  const user = a.userSelector ? page.locator(a.userSelector).first() : await firstVisible(page, USER_FIELDS);
  let pass = a.passSelector ? page.locator(a.passSelector).first() : await firstVisible(page, ['input[type=password]']);
  checks.push({ k: 'loginForm', expected: '@found', actual: user || pass ? '@found' : '@missing', ok: !!(user || pass) });
  if (!user && !pass) return { ok: false, checks };
  if (user && cred.username) await user.fill(cred.username);
  if (!pass || !(await pass.isVisible().catch(() => false))) {
    await submit(page, a.submitSelector);
    pass = a.passSelector ? page.locator(a.passSelector).first() : await firstVisible(page, ['input[type=password]']);
  }
  if (!pass) {
    checks.push({ k: 'passwordField', expected: '@found', actual: '@missing', ok: false });
    return { ok: false, checks };
  }
  await pass.fill(cred.password);
  await submit(page, a.submitSelector);
  await page.waitForTimeout(1500);
  let ok;
  if (a.successText) {
    ok = (await page.locator('body').innerText().catch(() => '')).toLowerCase().includes(a.successText.toLowerCase());
    checks.push({ k: 'loginSuccessText', expected: a.successText, actual: ok ? '@found' : '@missing', ok });
  } else {
    const stillForm = await page.locator('input[type=password]:visible').count().catch(() => 0);
    ok = stillForm === 0;
    checks.push({ k: 'loginSuccess', expected: '@loggedIn', actual: ok ? '@loggedIn' : '@stillLoginForm', ok });
  }
  return { ok, checks };
}

async function checkLinks(context, page, origin) {
  const hrefs = await page.$$eval('a[href]', (as) => as.map((a) => a.href)).catch(() => []);
  const links = [...new Set(hrefs)]
    .filter((h) => {
      try {
        const u = new URL(h);
        return u.origin === origin && !RISKY_LINK.test(u.pathname + u.search);
      } catch {
        return false;
      }
    })
    .map((h) => h.split('#')[0])
    .filter((h, i, all) => all.indexOf(h) === i)
    .slice(0, MAX_LINKS);
  const broken = [];
  await Promise.all(
    links.map(async (l) => {
      try {
        let r = await context.request.head(l, { timeout: 15_000, maxRedirects: 5 });
        if (r.status() === 405 || r.status() === 501) r = await context.request.get(l, { timeout: 15_000, maxRedirects: 5 });
        if (r.status() >= 400) broken.push(`${r.status()} ${l}`);
      } catch (e) {
        broken.push(`ERR ${l}`);
      }
    }),
  );
  return { checked: links.length, broken };
}

/**
 * Runs the project's pages on one environment.
 * cred: decrypted { username, password } or null. emit(event) receives log/progress events.
 */
async function runProject({ runId, project, env, pageIds, cred, headed, emit, shouldStop }) {
  const dir = store.runDir(runId);
  fs.mkdirSync(dir, { recursive: true });
  const opt = project.options;
  const timeout = Math.max(30, opt.maxLoadSec * 3) * 1000;
  const pages = project.pages.filter((p) => !pageIds?.length || pageIds.includes(p.id));
  const total = pages.length + (env.auth.mode === 'form' ? 1 : 0);
  const tests = [];
  let done = 0;
  let failed = 0;
  const secret = cred?.password;
  const mask = (s) => (secret ? String(s).split(secret).join('••••') : String(s));
  const log = (text) => emit({ type: 'log', text: mask(text) });
  const progress = () => emit({ type: 'progress', done, total, failed });
  const finish = (t) => {
    t.status = t.checks.some((c) => c.ok === false) || t.error ? 'failed' : t.skipped ? 'skipped' : 'passed';
    if (t.status === 'failed') failed++;
    done++;
    tests.push(t);
    log(`${t.status === 'passed' ? '✓' : t.status === 'skipped' ? '-' : '✘'} ${t.title}`);
    progress();
  };

  log(`▶ ${project.name} · ${env.name} · ${pages.length}`);
  progress();
  const browser = await chromium.launch({ channel: CHANNEL === 'chromium' ? undefined : CHANNEL, headless: !headed });
  try {
    const ctxOpts = opt.viewport === 'mobile' ? { ...devices['iPhone 13'] } : { viewport: { width: 1440, height: 900 } };
    const context = await browser.newContext({ ...ctxOpts, ignoreHTTPSErrors: false });
    const page = await context.newPage();
    let loggedIn = env.auth.mode !== 'form';

    if (env.auth.mode === 'form') {
      const t = { key: 'login', title: '@login', kind: 'login', path: env.auth.loginUrl || env.baseUrl, checks: [], started: Date.now() };
      try {
        if (!cred) {
          t.checks.push({ k: 'credential', expected: '@found', actual: '@missing', ok: false });
        } else {
          const r = await autoLogin(page, env, cred, timeout);
          t.checks.push(...r.checks);
          loggedIn = r.ok;
        }
      } catch (e) {
        t.error = mask(e.message).slice(0, 1500);
      }
      t.shot = 'login.png';
      await page.screenshot({ path: path.join(dir, t.shot) }).catch(() => (t.shot = null));
      t.duration = Date.now() - t.started;
      finish(t);
    }

    const origin = new URL(env.baseUrl).origin;
    for (const [i, p] of pages.entries()) {
      if (shouldStop()) break;
      const url = new URL(p.path, env.baseUrl.endsWith('/') ? env.baseUrl : env.baseUrl + '/').toString();
      const t = { key: 'p:' + p.id, title: p.name, kind: 'page', path: p.path, url, checks: [], started: Date.now() };
      if (!loggedIn) {
        t.skipped = true;
        t.checks.push({ k: 'skippedNoLogin', expected: '@loggedIn', actual: '@notLoggedIn', ok: null });
        t.duration = 0;
        finish(t);
        continue;
      }
      const jsErrors = [];
      const failedReq = [];
      const onErr = (e) => jsErrors.push(e.message.slice(0, 200));
      const onRes = (r) => {
        if (r.status() >= 400 && ['xhr', 'fetch', 'document'].includes(r.request().resourceType())) failedReq.push(`${r.status()} ${r.url().slice(0, 160)}`);
      };
      page.on('pageerror', onErr);
      page.on('response', onRes);
      try {
        const t0 = Date.now();
        const res = await goto(page, url, timeout);
        await page.waitForLoadState('load', { timeout }).catch(() => {});
        const loadSec = (Date.now() - t0) / 1000;
        await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
        const status = res?.status() ?? 0;
        t.checks.push({ k: 'loaded', expected: '< 400', actual: status ? `HTTP ${status}` : '@noResponse', ok: status > 0 && status < 400 });
        t.checks.push({ k: 'loadTime', expected: `≤ ${opt.maxLoadSec}s`, actual: `${loadSec.toFixed(1)}s`, ok: loadSec <= opt.maxLoadSec });
        const finalUrl = page.url();
        if (env.auth.mode === 'form') {
          const toLogin = (await page.locator('input[type=password]:visible').count().catch(() => 0)) > 0 && new URL(finalUrl).pathname !== new URL(url).pathname;
          t.checks.push({ k: 'stayedLoggedIn', expected: '@stayed', actual: toLogin ? finalUrl : '@stayed', ok: !toLogin });
        }
        const body = (await page.locator('body').innerText().catch(() => '')).toLowerCase();
        for (const txt of p.expectText) t.checks.push({ k: 'expectText', p: txt, expected: txt, actual: body.includes(txt.toLowerCase()) ? '@found' : '@missing', ok: body.includes(txt.toLowerCase()) });
        for (const txt of p.absentText) t.checks.push({ k: 'absentText', p: txt, expected: '@absent', actual: body.includes(txt.toLowerCase()) ? '@present' : '@absent', ok: !body.includes(txt.toLowerCase()) });
        if (opt.jsErrors) t.checks.push({ k: 'jsErrors', expected: '0', actual: jsErrors.length ? jsErrors.slice(0, 3).join(' | ') : '0', ok: jsErrors.length === 0 });
        if (opt.failedRequests) t.checks.push({ k: 'failedRequests', expected: '0', actual: failedReq.length ? failedReq.slice(0, 3).join(' | ') : '0', ok: failedReq.length === 0 });
        if (opt.brokenLinks) {
          log(`  … ${p.name}: links`);
          const l = await checkLinks(context, page, origin);
          t.checks.push({ k: 'brokenLinks', expected: '0', actual: l.broken.length ? l.broken.slice(0, 5).join(' | ') : `0 / ${l.checked}`, ok: l.broken.length === 0 });
        }
        t.url = finalUrl;
      } catch (e) {
        t.error = mask(e.message).slice(0, 1500);
      } finally {
        page.off('pageerror', onErr);
        page.off('response', onRes);
      }
      t.shot = `page-${i + 1}.png`;
      await page.screenshot({ path: path.join(dir, t.shot), fullPage: true }).catch(() => (t.shot = null));
      t.duration = Date.now() - t.started;
      finish(t);
    }
  } finally {
    await browser.close().catch(() => {});
  }
  const result = {
    runId,
    project: { id: project.id, name: project.name },
    env: { id: env.id, name: env.name, baseUrl: env.baseUrl },
    stopped: shouldStop(),
    tests,
    passed: tests.filter((t) => t.status === 'passed').length,
    failed: tests.filter((t) => t.status === 'failed').length,
    skipped: tests.filter((t) => t.status === 'skipped').length,
  };
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 2));
  return result;
}

module.exports = { runProject };
