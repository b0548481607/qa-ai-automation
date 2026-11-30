/**
 * Records a manual check: opens Chrome with the saved login of the environment, and Playwright's recorder
 * writes every click / typing as test code. A screenshot is taken after every click and page change, and failed
 * requests and console errors are kept, so the recording can become an automatic test or a bug.
 * Saved in reports/recordings/<id>/ (recording.json, test.ts, shot-N.png).
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('@playwright/test');
const { applyBypass } = require('./vercel');

// No Playwright Inspector window next to the recording: the code is written to the file anyway.
process.env.PW_CODEGEN_NO_INSPECTOR = '1';

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'reports', 'recordings');
const CHANNEL = process.env.PW_CHANNEL === 'chromium' ? undefined : process.env.PW_CHANNEL || 'chrome';
const MAX_SHOTS = 30;
const KEEP = 30;

let current = null; // the recording in progress

const metaFile = (id) => path.join(DIR, id, 'recording.json');
const readMeta = (id) => {
  try {
    return JSON.parse(fs.readFileSync(metaFile(id), 'utf-8'));
  } catch {
    return null;
  }
};
const writeMeta = (m) => fs.writeFileSync(metaFile(m.id), JSON.stringify(m, null, 2), 'utf-8');

/** The recorded code, as Playwright wrote it so far. */
function code(id) {
  try {
    return fs.readFileSync(path.join(DIR, id, 'test.ts'), 'utf-8');
  } catch {
    return '';
  }
}

function view(m) {
  return m && { ...m, code: code(m.id), recording: current?.id === m.id };
}

async function start({ env = 'dev', url, notes = '', project = null, storage = null }, onChange = () => {}) {
  if (current) throw new Error('כבר יש הקלטה פתוחה. מסיימים אותה קודם (סוגרים את חלון הדפדפן או לוחצים "סיום הקלטה").');
  // The saved site login of the project (when there is one); a site without login is recorded as it is.
  const saved = path.join(ROOT, storage || path.join('.auth', `${env}.json`));
  const state = fs.existsSync(saved) ? saved : undefined;
  if (!url) throw new Error('לא הוגדרה כתובת לאתר בסביבה הזו. מגדירים אותה בהגדרות הפרויקט.');
  const id = `${Date.now()}-${env}`;
  const dir = path.join(DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const meta = { id, project, env, url, notes, startedAt: new Date().toISOString(), endedAt: null, lastUrl: url, shots: [], failed: [], consoleErrors: [] };
  writeMeta(meta);

  const browser = await chromium.launch({ channel: CHANNEL, headless: false });
  const context = await browser.newContext({ storageState: state, viewport: null });
  await applyBypass(context, env);
  current = { id, browser, meta };

  let shooting = false;
  const shot = async (page, why) => {
    if (shooting || meta.shots.length >= MAX_SHOTS || page.isClosed()) return;
    // One click / page change can report twice (redirects, nested elements): keep one screenshot of it.
    const last = meta.shots[meta.shots.length - 1];
    if (last && (last.why === why || (why.startsWith('מעבר') && last.url === page.url())) && Date.now() - Date.parse(last.at) < 4000) return;
    shooting = true;
    try {
      await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
      const file = path.join(dir, `shot-${meta.shots.length + 1}.png`);
      await page.screenshot({ path: file, style: '#__qaStop { display: none !important; }' });
      meta.shots.push({ file, why, url: page.url(), at: new Date().toISOString() });
      meta.lastUrl = page.url();
      writeMeta(meta);
      onChange(view(meta));
    } catch {
      /* the page closed meanwhile */
    } finally {
      shooting = false;
    }
  };
  // A click in the page asks for a screenshot a moment later, when the page has reacted.
  await context.exposeBinding('__qaShot', ({ page }, why) => setTimeout(() => shot(page, why), 900));
  // The red button in the recording window ends the recording (same as closing the window).
  await context.exposeBinding('__qaStop', () => { stop().catch(() => {}); });
  await context.addInitScript(() => {
    if (window.top === window) {
      const addStop = () => {
        if (!document.body || document.getElementById('__qaStop')) return;
        const b = document.createElement('div');
        b.id = '__qaStop';
        b.textContent = '⏹ סיום הקלטה';
        b.title = 'לחיצה כאן מסיימת את ההקלטה. הלחיצה עצמה לא נכנסת לבדיקה.';
        b.style.cssText = 'position:fixed;bottom:18px;left:18px;z-index:2147483647;background:#c62828;color:#fff;font:600 16px Arial,sans-serif;padding:12px 20px;border-radius:999px;box-shadow:0 4px 16px rgba(0,0,0,.35);cursor:pointer;direction:rtl;user-select:none';
        document.body.appendChild(b);
      };
      ['pointerdown', 'pointerup', 'pointermove', 'mousedown', 'mouseup', 'mousemove', 'click', 'auxclick', 'dblclick', 'contextmenu'].forEach((t) =>
        window.addEventListener(t, (e) => {
          if (e.target?.id !== '__qaStop') return;
          e.stopImmediatePropagation();
          e.preventDefault();
          if (t === 'click') { e.target.textContent = '⏳ מסיים…'; window.__qaStop?.(); }
        }, true));
      setInterval(addStop, 800);
      document.addEventListener('DOMContentLoaded', addStop);
    }
    // Playwright's recorder draws its tools (tool bar, pink highlight, locator label) in an <x-pw-glass> element.
    // Removing it makes the recorder miss actions, so it stays, but transparent and moved off the screen (else the
    // invisible tool bar would still catch clicks at the top of the page).
    const hide = () => document.querySelectorAll('x-pw-glass').forEach((g) => {
      if (g.style.getPropertyValue('opacity') !== '0') g.style.setProperty('opacity', '0', 'important');
      if (!g.style.getPropertyValue('transform')) g.style.setProperty('transform', 'translate(-200vw, -200vh)', 'important');
    });
    new MutationObserver(hide).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });
    hide();
    document.addEventListener('click', (e) => {
      const t = (e.target.closest('button, a, [role=button], [role=tab], [role=option], label') || e.target).innerText || '';
      window.__qaShot?.(`לחיצה: ${t.trim().slice(0, 60)}`);
    }, true);
  });
  context.on('page', (page) => {
    page.on('framenavigated', (f) => f === page.mainFrame() && setTimeout(() => shot(page, `מעבר לדף: ${f.url()}`), 1500));
    page.on('console', (m) => m.type() === 'error' && meta.consoleErrors.length < 20 && meta.consoleErrors.push(m.text().slice(0, 200)));
    page.on('response', (r) => {
      if (r.status() >= 400 && ['xhr', 'fetch', 'document'].includes(r.request().resourceType()) && meta.failed.length < 30) meta.failed.push(`${r.status()} ${r.url().slice(0, 160)}`);
    });
    // Closing the last window ends the recording.
    page.on('close', () => !context.pages().length && stop());
  });
  await context._enableRecorder({ language: 'playwright-test', mode: 'recording', codegenMode: 'actions', outputFile: path.join(dir, 'test.ts'), handleSIGINT: false });
  browser.on('disconnected', () => {
    meta.endedAt = new Date().toISOString();
    writeMeta(meta);
    if (current?.id === id) current = null;
    prune();
    onChange(view(meta));
  });
  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
  onChange(view(meta));
  return view(meta);
}

async function stop() {
  const c = current;
  if (!c) return null;
  // The last screen, before the window closes.
  const page = c.browser.contexts()[0]?.pages().slice(-1)[0];
  if (page && !page.isClosed() && c.meta.shots.length < MAX_SHOTS) {
    const file = path.join(DIR, c.id, `shot-${c.meta.shots.length + 1}.png`);
    if (await page.screenshot({ path: file, style: '#__qaStop { display: none !important; }' }).then(() => true, () => false)) c.meta.shots.push({ file, why: 'המסך בסיום ההקלטה', url: page.url(), at: new Date().toISOString() });
    c.meta.lastUrl = page.url();
  }
  writeMeta(c.meta);
  await c.browser.close().catch(() => {});
  return view(readMeta(c.id));
}

function prune() {
  const old = fs.readdirSync(DIR).sort().slice(0, -KEEP);
  for (const d of old) fs.rmSync(path.join(DIR, d), { recursive: true, force: true });
}

function list() {
  if (!fs.existsSync(DIR)) return [];
  return fs
    .readdirSync(DIR)
    .sort()
    .reverse()
    .map(readMeta)
    .filter(Boolean)
    .map((m) => ({ id: m.id, project: m.project || null, env: m.env, url: m.url, notes: m.notes, startedAt: m.startedAt, endedAt: m.endedAt, shots: m.shots.length, test: m.test || null, bug: m.bug || null }));
}

const get = (id) => (/^[\w-]+$/.test(String(id)) ? view(readMeta(id)) : null);

/** Saves what was made from the recording (the test file, the bug), shown next to it in the list. */
function mark(id, fields) {
  const m = readMeta(id);
  if (m) writeMeta({ ...m, ...fields });
}

module.exports = { start, stop, list, get, mark, isRecording: () => !!current, currentId: () => current?.id || null };
