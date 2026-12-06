/**
 * QA AI Runner – a small local web UI for running the Playwright suites,
 * opening / checking bugs in Azure DevOps and building daily / monthly reports.
 *   npm run ui   →   http://localhost:4000
 * No extra dependencies: plain Node http.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const azure = require('./azure');
const { autoCheck } = require('./autocheck');
const ai = require('./ai');
const recorder = require('./recorder');
const secrets = require('./secrets');
const vercel = require('./vercel');
const users = require('./users');
const projects = require('./projects');
const autoqa = require('../autoqa/server/index');
const autoqaData = require('../autoqa/server/data');

// A new project's tests folder starts with one smoke test, so the project can run right away.
function starterTests(P) {
  if (!P.testsDir) return;
  const dir = path.join(ROOT, P.testsDir);
  if (fs.existsSync(dir)) return;
  fs.mkdirSync(dir, { recursive: true });
  const up = '../'.repeat(P.testsDir.split('/').length);
  fs.writeFileSync(path.join(dir, 'smoke.spec.ts'), `import { test } from '${up}fixtures/test';

/** A first check of the site: it opens, has a title, and shows no JavaScript errors. Add more tests next to it. */
test.describe('Smoke @smoke', () => {
  test('the home page opens without errors', async ({ page, env, goal, check }) => {
    goal('דף הבית נפתח, יש לו כותרת, ואין בו שגיאות JavaScript');
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const res = await page.goto(env.siteUrl);
    const status = res?.status() ?? 0;
    check('הדף נטען', 'סטטוס 200–399', String(status), status > 0 && status < 400, { hard: true });
    const title = (await page.title()).trim();
    check('כותרת הדף', 'לא ריקה', title || '(ריקה)', !!title);
    check('שגיאות JavaScript', 'אין', errors.length ? errors.slice(0, 3).join(' | ') : 'אין', errors.length === 0);
  });
});
`, 'utf-8');
  testIndexReset();
}

// A project's own Azure DevOps place (organization + project), added to the places list and chosen.
function useProjectAzure(P) {
  if (!P?.azure) return;
  azure.addWorkspace({ key: `p-${P.id}`, label: P.name, org: P.azure.org, project: P.azure.project });
  azure.setWorkspace(`p-${P.id}`);
}

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(__dirname, 'public');
const DATA = path.join(ROOT, 'data', 'test-data.json');
const REPORTS = path.join(ROOT, 'reports');
const REPORT_DIR = path.join(REPORTS, 'html');
const RESULTS = path.join(REPORTS, 'results.json');
// A saved copy of the HTML report of every run (one per environment + language), kept for the history.
const RUNS = path.join(REPORTS, 'runs');
const KEEP_RUNS = 60;
const HISTORY = path.join(ROOT, 'history', 'runs.json');
// Texts planned with "a check in my own words", with what was chosen for them (newest first, the last 50).
const PLANS = path.join(ROOT, 'history', 'plans.json');
const BOARD = path.join(ROOT, 'history', 'board.json');
const TEST_BUGS = path.join(ROOT, 'history', 'test-bugs.json');
const GROUPS = ['prod', 'dev', 'devOk', 'stale', 'other'];
const PORT = process.env.PORT || 4000;
// Run scopes = the @tags found in the test titles (tests/**/*.spec.ts), read again whenever the list is asked for.
const SCOPES = {};
function refreshScopes(dir = 'tests') {
  const found = new Set();
  const walk = (dir) => {
    for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.name.endsWith('.spec.ts'))
        for (const m of fs.readFileSync(f, 'utf-8').matchAll(/(?:^|[\s'"`(])@([a-z][\w-]*)(?![\w.-]*[\/@])/gm)) if (!/^(playwright|types)$/.test(m[1])) found.add(m[1]);
    }
  };
  walk(path.join(ROOT, dir || 'tests'));
  for (const k of Object.keys(SCOPES)) if (!found.has(k)) delete SCOPES[k];
  for (const k of found) SCOPES[k] = '@' + k;
  return Object.keys(SCOPES).sort();
}
refreshScopes();
// Names and descriptions of the areas (tags), from areas.json files in the tests folder:
// { "<tag>": { "he": "שם", "en": "Name", "desc": "תיאור", "descEn": "Description" } }
function readAreas(dir = 'tests') {
  const out = {};
  const walk = (d) => {
    for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.name === 'areas.json') try { Object.assign(out, JSON.parse(fs.readFileSync(f, 'utf-8'))); } catch {}
    }
  };
  walk(path.join(ROOT, dir || 'tests'));
  return out;
}
// Languages the site can be checked in (each one is a separate run with its own report).
const LANGS = ['it', 'en', 'es', 'fr', 'ru', 'ar', 'he'];
// Currencies the site can be switched to for a run (none = the site's default).
const CURRENCIES = ['GBP', 'USD', 'EUR', 'ILS'];

let current = null; // running child process
let runInfo = null; // what is running now (environment, chosen areas, progress), shown in the UI
let log = [];
const clients = new Set();
// Runs waiting their turn; each one keeps its own test data, so later choices never change a waiting run.
let queue = [];
// The run going on now (with its test data), kept with the queue in history/queue.json: when the server is closed in the
// middle (the window closed, a restart), it starts again from the run that was cut, and then the ones that waited.
let runningItem = null;
// Agents wait for the runs they started: batch → the functions to call when the whole batch ended.
const batchWaiters = new Map();
const QUEUE_FILE = path.join(ROOT, 'history', 'queue.json');
function saveQueue() {
  try {
    fs.mkdirSync(path.dirname(QUEUE_FILE), { recursive: true });
    fs.writeFileSync(QUEUE_FILE, JSON.stringify({ current: runningItem, pid: runningItem && current ? current.pid : null, queue }, null, 2));
  } catch {
    /* the queue still works, it is only not kept */
  }
}

function broadcast(event, payload) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) res.write(msg);
}

function push(line) {
  log.push(line);
  if (log.length > 2000) log = log.slice(-2000);
  broadcast('log', line);
}

function readPlans() {
  try {
    return JSON.parse(fs.readFileSync(PLANS, 'utf-8'));
  } catch {
    return [];
  }
}
function writePlans(list) {
  fs.mkdirSync(path.dirname(PLANS), { recursive: true });
  fs.writeFileSync(PLANS, JSON.stringify(list.slice(0, 50), null, 2), 'utf-8');
}
// The same text planned again replaces its older copy, so the list stays one row per text.
function savePlan(text, plan) {
  const t = String(text || '').trim();
  if (!t) return;
  const { via, warning, ...choices } = plan;
  writePlans([{ id: `${Date.now()}`, at: new Date().toISOString(), text: t, plan: choices, via }, ...readPlans().filter((p) => p.text !== t)]);
}

function readHistory() {
  try {
    return JSON.parse(fs.readFileSync(HISTORY, 'utf-8'));
  } catch {
    return [];
  }
}
function record(entry) {
  fs.mkdirSync(path.dirname(HISTORY), { recursive: true });
  fs.writeFileSync(HISTORY, JSON.stringify([...readHistory(), entry].slice(-500), null, 2));
}

// Optional: a "who am I" API of the site under test, to check that the saved login still works on the server.
// Set SITE_AUTH_API_DEV / SITE_AUTH_API_PROD (an address that answers 200 when signed in, 401 when not).
const verified = {};
const authFile = (e, P) => path.join(ROOT, P ? P.storage(e) : path.join('.auth', `${e}.json`));
async function verifyLogin(e, P) {
  const api = process.env[`SITE_AUTH_API_${e.toUpperCase()}`];
  const f = authFile(e, P);
  if (!api || !fs.existsSync(f)) return null;
  const mtime = fs.statSync(f).mtimeMs;
  const c = verified[f];
  if (c && c.mtime === mtime && Date.now() - c.at < 5 * 60_000) return c.ok;
  let ok = null;
  try {
    const host = new URL(api).host;
    const cookies = (JSON.parse(fs.readFileSync(f, 'utf-8')).cookies || []).filter((k) => host.endsWith(k.domain.replace(/^\./, '')));
    const r = await fetch(api, { headers: { cookie: cookies.map((k) => `${k.name}=${k.value}`).join('; '), accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
    ok = r.status === 200 ? true : r.status === 401 || r.status === 419 ? false : null;
  } catch {}
  verified[f] = { ok, mtime, at: Date.now() };
  return ok;
}
async function authFull(e, P) {
  const s = authStatus(e, P);
  if (!s) return s;
  const v = await verifyLogin(e, P);
  return { ...s, verified: v, ok: s.ok && v !== false };
}

// Saved site login: is the site session cookie still valid (DEV sessions last about an hour without "Remember me")?
function authStatus(e, P) {
  const f = authFile(e, P);
  if (!fs.existsSync(f)) return null;
  try {
    const now = Date.now() / 1000;
    const live = (c) => c.expires === -1 || c.expires > now;
    const cookies = JSON.parse(fs.readFileSync(f, 'utf-8')).cookies || [];
    const session = cookies.filter((c) => live(c) && /session|remember|auth|token/i.test(c.name));
    const until = Math.max(0, ...session.map((c) => (c.expires === -1 ? 0 : c.expires)));
    return { at: fs.statSync(f).mtime, ok: session.length > 0, until: until ? new Date(until * 1000) : null };
  } catch {
    return { at: fs.statSync(f).mtime, ok: false, until: null };
  }
}

// The user's own organising of "My tasks": moved items and manually added ones.
function readBoard() {
  try {
    return { overrides: {}, manual: [], ...JSON.parse(fs.readFileSync(BOARD, 'utf-8')) };
  } catch {
    return { overrides: {}, manual: [] };
  }
}
function writeBoard(b) {
  fs.mkdirSync(path.dirname(BOARD), { recursive: true });
  fs.writeFileSync(BOARD, JSON.stringify(b, null, 2));
}

// Which Azure bug each automated test belongs to, and why (test key = project + title without tags).
function readTestBugs() {
  try {
    return JSON.parse(fs.readFileSync(TEST_BUGS, 'utf-8'));
  } catch {
    return {};
  }
}
function linkTestBug(key, bug) {
  const all = readTestBugs();
  const id = Number(String(bug.id || '').replace(/\D/g, ''));
  if (!key || !id) throw new Error('חסרים בדיקה או מספר באג');
  if (!String(bug.reason || '').trim()) throw new Error('צריך לכתוב למה הבדיקה שייכת לבאג');
  all[key] = (all[key] || []).filter((b) => b.id !== id);
  all[key].push({ id, title: String(bug.title || ''), reason: String(bug.reason).trim(), at: new Date().toISOString() });
  fs.mkdirSync(path.dirname(TEST_BUGS), { recursive: true });
  fs.writeFileSync(TEST_BUGS, JSON.stringify(all, null, 2));
}
function unlinkTestBug(key, id) {
  const all = readTestBugs();
  all[key] = (all[key] || []).filter((b) => b.id !== Number(id));
  if (!all[key].length) delete all[key];
  fs.writeFileSync(TEST_BUGS, JSON.stringify(all, null, 2));
}

async function boardRoute(p, b) {
  const board = readBoard();
  const group = GROUPS.includes(b.group) ? b.group : null;
  const id = String(b.id ?? '');
  if (p === 'move') {
    if (!group || !id) throw new Error('חסרה משימה או טאב');
    board.overrides[id] = group;
  } else if (p === 'reset') {
    delete board.overrides[id];
  } else if (p === 'remove') {
    board.manual = board.manual.filter((m) => String(m.azureId ?? m.key) !== id);
    delete board.overrides[id];
  } else if (p === 'add') {
    if (!group) throw new Error('צריך לבחור טאב');
    const azureId = Number(String(b.azureId || '').replace(/\D/g, ''));
    if (azureId) {
      await azure.getItem(azureId); // throws if it does not exist
      if (!board.manual.some((m) => m.azureId === azureId)) board.manual.push({ azureId, group, at: new Date().toISOString() });
      board.overrides[azureId] = group;
    } else if (String(b.title || '').trim()) {
      board.manual.push({ key: 'm' + Date.now(), title: String(b.title).trim(), group, at: new Date().toISOString() });
    } else throw new Error('צריך מספר משימה או תיאור');
  } else throw new Error('Unknown action');
  writeBoard(board);
  return { ok: true };
}

// Counts finished tests from the list reporter lines ("Running 7 tests…", "✓  3 [site] › …").
function progress(line) {
  if (!runInfo) return;
  let m;
  if ((m = line.match(/^Running (\d+) tests? using/))) runInfo.total = Number(m[1]);
  else if ((m = line.match(/^\s*(ok|x|✓|✘|-)\s+\d+\s+\[\w+\]\s+›/))) {
    runInfo.done = Math.min(runInfo.done + 1, runInfo.total || Infinity);
    if (m[1] === 'x' || m[1] === '✘') runInfo.failed++;
  } else return;
  broadcast('progress', runInfo);
}

function run(cmd, args, envName, meta, info = {}, extraEnv = {}) {
  if (current) return false;
  log = [];
  const started = Date.now();
  runInfo = { kind: meta ? 'tests' : 'login', ...info, env: envName, started, total: 0, done: 0, failed: 0 };
  broadcast('status', { running: true, started, info: runInfo });
  current = spawn(cmd, args, {
    cwd: ROOT,
    shell: true,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !['FORCE_COLOR', 'TEST_LANG', 'TEST_CURRENCY', 'TEST_DEVICE'].includes(k))),
      TEST_ENV: envName,
      NO_COLOR: '1',
      // The company network checks secure connections with its own certificate (needed by the Claude API inside tests).
      NODE_OPTIONS: [process.env.NODE_OPTIONS, '--use-system-ca'].filter(Boolean).join(' '),
      ...(meta?.lang ? { TEST_LANG: meta.lang } : {}),
      ...(meta?.currency ? { TEST_CURRENCY: meta.currency } : {}),
      ...(meta?.device ? { TEST_DEVICE: meta.device } : {}),
      // The open project: its addresses, saved login and tests folder.
      ...extraEnv,
    },
  });
  // The exact command first, so "what happens in the run" also says what was asked to run.
  push(`> ${cmd} ${args.join(' ')}${meta?.lang ? `  (שפה: ${meta.lang})` : ''}${meta?.currency ? `  (מטבע: ${meta.currency})` : ''}${meta?.device === 'mobile' ? '  (תצוגת נייד)' : ''}`);
  const onData = (d) => d.toString().split(/\r?\n/).filter(Boolean).forEach((l) => (push(l), progress(l)));
  current.stdout.on('data', onData);
  current.stderr.on('data', onData);
  current.on('close', (code) => {
    current = null;
    runInfo = null;
    const s = summary();
    // Only test runs that actually produced fresh results go into the history.
    const fresh = !!s && fs.existsSync(RESULTS) && fs.statSync(RESULTS).mtimeMs >= started;
    if (meta && fresh) {
      const { passed, failed, flaky, skipped, duration } = s;
      const report = saveReport(meta.id);
      record({ at: started, project: meta.project || null, env: envName, device: meta.device || null, suite: meta.suite, lang: meta.lang || null, currency: meta.currency || null, task: meta.task || null, taskUrl: meta.task ? `${meta.taskBase}/_workitems/edit/${meta.task}` : null, batch: meta.batch, id: meta.id, report, passed, failed, flaky, skipped, duration, code });
    }
    // A stopped run (code null) also drops the waiting runs, so "stop" really stops.
    if (code === null) queue = [];
    if (meta) runningItem = null;
    const batch = meta?.batch;
    const left = queue.filter((q) => q.batch === batch).length;
    if (batch && !left && batchWaiters.has(batch)) {
      const waiting = batchWaiters.get(batch);
      batchWaiters.delete(batch);
      waiting.forEach((f) => f({ summary: s, fresh, code }));
    }
    broadcast('status', {
      running: false, code, duration: Date.now() - started, summary: s, fresh, kind: meta ? 'tests' : 'login', env: envName,
      // A run that ended without results: its last output lines, to show why.
      tail: fresh ? null : log.slice(-12),
      lang: meta?.lang || null, batch, batchLeft: left, queued: queue.length, batchRuns: batch && !left ? readHistory().filter((h) => h.batch === batch) : null,
    });
    broadcastQueue();
    setImmediate(runNext);
  });
  return true;
}

// Copies the HTML report of the run that just ended to reports/runs/<id>/ and keeps only the latest ones.
function saveReport(id) {
  if (!id || !fs.existsSync(REPORT_DIR)) return null;
  try {
    const dir = path.join(RUNS, id);
    fs.cpSync(REPORT_DIR, dir, { recursive: true });
    if (fs.existsSync(RESULTS)) fs.copyFileSync(RESULTS, path.join(dir, 'results.json'));
    const old = fs.readdirSync(RUNS).sort().slice(0, -KEEP_RUNS);
    for (const d of old) fs.rmSync(path.join(RUNS, d), { recursive: true, force: true });
    return `/runs/${id}/`;
  } catch {
    return null;
  }
}

// What a queued run is, without its test data (shown in the UI).
const queueView = (q) => ({ id: q.id, batch: q.batch, project: q.project?.name || null, env: q.env, device: q.device || null, lang: q.lang, currency: q.currency, task: q.task, site: q.site, dashboard: q.dashboard, pages: q.pages });
function broadcastQueue() {
  saveQueue();
  broadcast('queue', { queue: queue.map(queueView), current: runInfo?.item || null });
}

// At start: the runs that were cut when the server closed. The tests that were still running are stopped first,
// so the same run never goes twice at once.
function resumeQueue() {
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf-8'));
  } catch {
    return 0;
  }
  if (saved.pid) spawnSync('taskkill', ['/PID', String(saved.pid), '/T', '/F'], { windowsHide: true });
  queue = [...(saved.current ? [saved.current] : []), ...(saved.queue || [])];
  saveQueue();
  return queue.length;
}

// Turns one request from the UI into runs: one per chosen language (or one run when no language is chosen).
function enqueue({ env = 'dev', headed = false, scopes = [], dashboard = false, dashPages = null, langs = [], currency = null, only = null, task = null, data = null, project = null, device = null }) {
  // Tests the user left ticked in the list (null = all the tests of the chosen tabs / pages; [] = none of that part).
  const pick = (l) => (Array.isArray(l) ? l.filter((t) => typeof t === 'string' && t.trim()).slice(0, 300) : null);
  const onlySite = only ? pick(only.site) || [] : null, onlyDash = only ? pick(only.dash) || [] : null;
  refreshScopes(project?.testsDir);
  const site = onlySite?.length === 0 ? [] : (Array.isArray(scopes) ? scopes : []).filter((s) => SCOPES[s]);
  dashboard = false;
  if (onlyDash?.length === 0) dashboard = false;
  // Dashboard pages are matched by their path in the test titles, e.g. "/admin/orders".
  const pages = Array.isArray(dashPages) ? dashPages.filter((p) => /^\/[a-z0-9/-]+$/.test(p)) : null;
  if (!site.length && !dashboard) return 0;
  // The project's own languages, or the default list.
  const known = project?.langs?.length ? project.langs : LANGS;
  const chosen = (Array.isArray(langs) ? langs : []).filter((l) => known.includes(l));
  const batch = `${Date.now()}`;
  const proj = project ? { id: project.id, name: project.name, vars: project.vars } : null;
  const base = { batch, project: proj, scopeCount: Object.keys(SCOPES).length, env: env === 'prod' ? 'prod' : 'dev', device: device === 'mobile' ? 'mobile' : null, headed: !!headed, data, task: /^\d{1,7}$/.test(String(task || '').replace(/^#/, '')) ? String(task).replace(/^#/, '') : null, taskBase: azure.workspaces().url };
  const cur = CURRENCIES.includes(currency) && site.length ? currency : null;
  const items = [];
  if (site.length && chosen.length) {
    for (const lang of chosen) items.push({ ...base, lang, currency: cur, site, dashboard: false, pages: null, only: onlySite });
    if (dashboard) items.push({ ...base, lang: null, currency: null, site: [], dashboard: true, pages, only: onlyDash });
  } else items.push({ ...base, lang: null, currency: cur, site, dashboard: !!dashboard, pages, only: only ? [...(site.length ? onlySite : []), ...(dashboard ? onlyDash : [])] : null });
  items.forEach((it, i) => (it.id = `${batch}-${i + 1}-${it.env}${it.device ? '-' + it.device : ''}${it.lang ? '-' + it.lang : ''}`));
  enqueue.lastBatch = batch;
  queue.push(...items);
  broadcastQueue();
  runNext();
  return items.length;
}

function runNext() {
  if (current || !queue.length) return;
  const item = queue.shift();
  runningItem = item;
  // The run uses the test data that was chosen for it (written just before it starts).
  if (item.data) fs.writeFileSync(DATA, JSON.stringify(item.data, null, 2) + '\n', 'utf-8');
  const parts = item.site.map((s) => '@' + s);
  const all = item.site.length === (item.scopeCount ?? Object.keys(SCOPES).length);
  const args = ['playwright', 'test'];
  // A hand-picked list runs by test name (the last part of "file › group › name"). Special characters become "."
  // (any character) instead of a backslash escape, which the Windows command line would change.
  const escRe = (t) => t.replace(/[.*+?^${}()|[\]\\"]/g, '.');
  const grep = item.only ? item.only.map((t) => escRe(t.split(/ [›�] /).pop().trim())).join('|') : parts.join('|');
  if (!all || item.only) args.push('--grep', JSON.stringify(grep));
  if (item.headed) args.push('--headed', '--workers=1');
  const suite = all ? 'all' : item.site.join(',');
  const left = queue.filter((q) => q.batch === item.batch).length;
  run('npx', args, item.env, { project: item.project?.id, suite, device: item.device, lang: item.lang, currency: item.currency, task: item.task, taskBase: item.taskBase, batch: item.batch, id: item.id }, { site: item.site, dashboard: item.dashboard, pages: item.pages, lang: item.lang, currency: item.currency, item: queueView(item), batchLeft: left, queued: queue.length }, item.project?.vars);
  broadcastQueue();
}

// Test titles per run scope, from `playwright test --list` (the json reporter on stdout writes no file).
// Test titles per project (key: its tests folder; '' = the default suites).
const testIndexes = new Map();
const testIndexReset = () => testIndexes.clear();
function loadTestIndex(P) {
  const key = P?.testsDir || '';
  if (testIndexes.has(key)) return testIndexes.get(key);
  const promise = new Promise((resolve) => {
    const p = spawn('npx', ['playwright', 'test', '--list', '--reporter=json'], { cwd: ROOT, shell: true, env: { ...process.env, ...(P?.vars || {}) } });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('close', () => {
      try {
        const r = JSON.parse(out.slice(out.indexOf('{')));
        refreshScopes(P?.testsDir);
        const index = Object.fromEntries(Object.keys(SCOPES).map((k) => [k, []]));
        const walk = (suite, prefix) => {
          for (const sp of suite.specs || []) {
            const full = [prefix, sp.title].filter(Boolean).join(' › ');
            for (const [k, tag] of Object.entries(SCOPES)) if (full.includes(tag)) index[k].push(full.replace(/\s*@\w+/g, ''));
          }
          for (const child of suite.suites || []) walk(child, [prefix, child.title].filter(Boolean).join(' › '));
        };
        for (const s of r.suites || []) walk(s, '');
        resolve(index);
      } catch {
        testIndexes.delete(key);
        resolve(null);
      }
    });
  });
  testIndexes.set(key, promise);
  return promise;
}

const stripAnsi = (s) => String(s || '').replace(/\u001b\[[0-9;]*m/g, '');

// Playwright error messages, explained in plain Hebrew (the original stays under "פרטים טכניים").
const ERROR_HE = [
  [/ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ERR_CONNECTION_RESET|ERR_INTERNET_DISCONNECTED/, () => 'בעיית רשת: תוכנת הסינון במחשב לא ענתה. זו לא תקלה באתר. כדאי להריץ שוב.'],
  [/ERR_CERT|SSL|certificate/i, () => 'בעיית אבטחת חיבור (תעודת SSL). כנראה הסינון במחשב. זו לא תקלה באתר.'],
  [/NO_RESULTS: ([^\n]*)/, (m) => m[1]],
  [/Test timeout of (\d+)ms exceeded/, (m) => `הבדיקה לא הסתיימה תוך ${Math.round(m[1] / 1000)} שניות. האתר איטי מאוד או שמשהו לא נטען.`],
  [/page\.goto: Timeout/, () => 'הדף לא נטען בזמן. האתר איטי או לא זמין.'],
  [/waiting for (?:locator|getBy\w+)\((.+?)\)/, (m) => `לא מצאתי במסך את הרכיב ${m[1].slice(0, 80)}. ייתכן שהמסך השתנה, או שהדף לא נטען עד הסוף.`],
  [/Target page, context or browser has been closed/, () => 'הדפדפן נסגר באמצע הבדיקה (למשל אם הריצה נעצרה).'],
  [/LOGIN_EXPIRED/, () => 'ההתחברות לאתר פגה: האתר העביר לדף ההתחברות. בלשונית ⚙️ הגדרות לוחצים "התחברות" לסביבה (עם Remember me), ואז מריצים שוב.'],
  [/vercel\.com|login|signin/i, () => 'נראה שההתחברות פגה. בלשונית ⚙️ הגדרות לוחצים "התחברות" לסביבה, ואז מריצים שוב.'],
];
function explainError(msg, checks) {
  if (!msg) return '';
  const failed = checks.filter((c) => c.ok === false);
  if (failed.length) return `${failed.length} מתוך ${checks.filter((c) => c.ok !== null).length} הבדיקות לא עברו. הפירוט בטבלה.`;
  for (const [re, f] of ERROR_HE) {
    const m = msg.match(re);
    if (m) return f(m);
  }
  return 'הבדיקה נעצרה בגלל שגיאה טכנית. הפירוט ב"פרטים טכניים".';
}

// The area of a test, for the results table filters: its first @tag (or its Playwright project).
function testArea(rawTitle, project) {
  const tag = rawTitle.match(/@([a-z][\w-]*)/);
  return tag ? tag[1] : project || 'כללי';
}

function summary(file = RESULTS) {
  try {
    const r = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const s = r.stats || {};
    const links = readTestBugs();
    const tests = [];
    const walk = (suite, prefix) => {
      for (const sp of suite.specs || []) {
        for (const t of sp.tests || []) {
          const res = t.results[t.results.length - 1] || {};
          const raw = [prefix, sp.title].filter(Boolean).join(' › ');
          const title = raw.replace(/\s*@[\w-]+/g, '');
          const annotations = t.annotations || [];
          const checks = annotations.filter((a) => a.type === 'בדיקה').map((a) => {
            try {
              return JSON.parse(a.description);
            } catch {
              return null;
            }
          }).filter(Boolean);
          const error = stripAnsi(res.errors?.[0]?.message || res.error?.message).slice(0, 2000);
          const key = `${t.projectName}::${title}`;
          tests.push({
            key,
            title,
            project: t.projectName,
            area: testArea(raw, t.projectName),
            status: t.status === 'expected' ? 'passed' : t.status === 'skipped' ? 'skipped' : t.status === 'flaky' ? 'flaky' : 'failed',
            duration: res.duration || 0,
            goal: annotations.find((a) => a.type === 'מטרה')?.description || '',
            checks,
            notes: annotations.filter((a) => !['בדיקה', 'מטרה'].includes(a.type)).map((a) => `${a.type}: ${a.description || ''}`),
            file: sp.file,
            line: sp.line,
            error,
            errorHe: t.status === 'expected' ? '' : explainError(error, checks),
            bugs: links[key] || [],
            shots: (res.attachments || []).filter((a) => a.path && (a.contentType || '').startsWith('image/') && !String(a.name || '').startsWith('📸')).map((a) => a.path),
            // what the test saw, screen by screen (fixtures/test.ts liveShots)
            live: (res.attachments || []).filter((a) => a.path && String(a.name || '').startsWith('📸')).map((a) => ({ p: a.path, name: String(a.name).replace(/^📸\s*\d+\s*/, '') })),
          });
        }
      }
      for (const child of suite.suites || []) walk(child, [prefix, child.title].filter(Boolean).join(' › '));
    };
    for (const s1 of r.suites || []) walk(s1, '');
    return {
      passed: s.expected || 0,
      failed: s.unexpected || 0,
      flaky: s.flaky || 0,
      skipped: s.skipped || 0,
      duration: s.duration || 0,
      env: r.config?.metadata?.environment,
      tests,
    };
  } catch {
    return null;
  }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.json': 'application/json', '.svg': 'image/svg+xml', '.webm': 'video/webm', '.zip': 'application/zip' };

/* ---------- the developer's handoff test, and agents ---------- */
// The automatic test from the developer's handoff of a task: saved as tests/site/tasks/task-<id>.spec.ts
// (the newest handoff replaces the file), checked that Playwright loads it, and its test names returned to run.
async function saveHandoffTest(id, item, P = agentProject) {
  const err = (status, message) => Object.assign(new Error(message), { status });
  const code = item?.handoff?.code || '';
  if (!code) throw err(404, 'אין במסירה של המפתחת בדיקה אוטומטית');
  if (!/fixtures\/test/.test(code) || !/@task-\d+/.test(code)) throw err(400, 'הבדיקה במסירה לא בנויה לפי התשתית (חסר הייבוא מ-fixtures/test או התגית @task). צריך לבקש מהמפתחת להריץ שוב את הפקודה.');
  const t = await saveSpec(`${P?.testsDir || 'tests/site'}/tasks/task-${id}.spec.ts`, code, `task-${id}.spec.ts`, 'הבדיקה מהמסירה לא נטענת', P);
  return { ...t, area: item.handoff.area, by: item.handoff.by };
}

// The test built from a bug ("אימות התיקון"), after the user approved it: <tests folder>/tasks/bug-<id>.spec.ts
// (the project's own tests folder, or tests/site; runs here go by the tag @bug-<id>).
const bugTestFile = (id, P) => `${P?.testsDir || 'tests/site'}/tasks/bug-${id}.spec.ts`;

// What a bug test does, in Hebrew (title, sources, steps, checks, what is left for the eye), kept next to its spec.
const planFile = (rel) => rel.replace(/.spec.ts$/, '.plan.json');
function readPlan(rel) {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, planFile(rel)), 'utf-8')); } catch { return null; }
}
function writePlan(rel, plan) {
  if (!plan || typeof plan !== 'object') return;
  const pick = (k) => (Array.isArray(plan[k]) ? plan[k].map(String).slice(0, 60) : []);
  fs.writeFileSync(path.join(ROOT, planFile(rel)), JSON.stringify({ title: String(plan.title || ''), basis: pick('basis'), steps: pick('steps'), checks: pick('checks'), manual: pick('manual') }, null, 2));
}
function savedBugTest(id, P) {
  const rel = bugTestFile(id, P);
  return fs.existsSync(path.join(ROOT, rel)) ? { area: 'site', file: rel, code: fs.readFileSync(path.join(ROOT, rel), 'utf-8'), plan: readPlan(rel) } : null;
}
async function saveBugTest(id, code, P) {
  const err = (status, message) => Object.assign(new Error(message), { status });
  if (!/fixtures\/test/.test(code) || !code.includes(`@bug-${id}`)) throw err(400, `הבדיקה לא בנויה לפי התשתית (חסר הייבוא מ-fixtures/test או התגית @bug-${id})`);
  const t = await saveSpec(bugTestFile(id, P), code, `bug-${id}.spec.ts`, 'הבדיקה שנבנתה מהבאג לא נטענת', P);
  return { ...t, area: 'site' };
}

/** Writes a spec, checks that Playwright loads it (else puts back the previous version) and returns its test names. */
async function saveSpec(rel, code, marker, failText, P) {
  const err = (status, message) => Object.assign(new Error(message), { status });
  const file = path.join(ROOT, rel);
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, code.replace(/\r?\n/g, '\n'), 'utf-8');
  const listed = await new Promise((resolve) => {
    const p = spawn('npx', ['playwright', 'test', '--list', '--reporter=list', JSON.stringify(rel)], { cwd: ROOT, shell: true, env: { ...process.env, ...(P?.vars || {}) } });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (c) => resolve({ ok: c === 0 && /Total: [1-9]/.test(out), out: stripAnsi(out) }));
  });
  if (!listed.ok) {
    // The previous version (if any) is kept, so a broken handoff never removes a working test.
    if (before === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, before, 'utf-8');
    throw err(400, `${failText}: ${listed.out.slice(-300)}`);
  }
  testIndexReset();
  const titles = listed.out.split('\n').filter((l) => l.includes(marker)).map((l) => l.split(' › ').pop().trim()).filter(Boolean);
  return { file: rel, titles };
}

// A test run an agent can wait for: queued like any run (so it waits its turn), resolved when its batch ended.
let agentProject = null; // the project of the agent that is working now (one agent at a time)
/**
 * Before every run: a valid sign-in to the run's environment. Returns what to tell the user, or null when it is fine.
 * A sign-in that cannot be checked right now (network) does not block; a missing or expired one does.
 */
async function loginProblem(env, P) {
  const e = env === 'prod' ? 'prod' : 'dev';
  if (P?.noLogin) return null; // the project's site needs no saved sign-in
  const label = e === 'prod' ? 'ייצור' : 'DEV';
  const s = await authFull(e, P).catch(() => null);
  if (s && s.ok) return null;
  return `${s ? `ההתחברות ל-${label} פגה` : `אין התחברות שמורה ל-${label}`}. קודם יש להתחבר ל-${label} (בכפתור "התחברות ל-${label}"), ורק אחר כך להריץ.`;
}
async function runTests(opts) {
  const why = await loginProblem(opts.env, agentProject);
  if (why) throw Object.assign(new Error(why), { code: 'LOGIN' });
  const n = enqueue({ project: agentProject, ...opts });
  if (!n) return Promise.reject(new Error('לא נמצאו בדיקות להריץ'));
  const batch = enqueue.lastBatch;
  return new Promise((resolve) => batchWaiters.set(batch, [...(batchWaiters.get(batch) || []), resolve]));
}

// Site / dashboard of a task, as the user set it in an agent's report (Azure does not say).
const PLACES = path.join(ROOT, 'history', 'task-places.json');
function readPlaces() {
  try {
    return JSON.parse(fs.readFileSync(PLACES, 'utf-8'));
  } catch {
    return {};
  }
}

// Computer / phone of a task, as the user set it in an agent's report.
const DEVICES = path.join(ROOT, 'history', 'task-devices.json');
function readDevices() {
  try { return JSON.parse(fs.readFileSync(DEVICES, 'utf-8')); } catch { return {}; }
}

// ---------- scheduled reports: the daily summary, the sprint status and the monthly report, made on their own ----------
const REPORT_SCHED_FILE = path.join(ROOT, 'history', 'report-schedules.json');
const REPORTS_DIR = path.join(ROOT, 'history', 'reports');
const REPORT_KINDS = { daily: 'סיכום יומי', team: 'מצב כל המשימות בספרינט', monthly: 'דוח חודשי' };
const SCHED_DEFAULT = { daily: { on: false, at: '17:00', days: [0, 1, 2, 3, 4] }, team: { on: false, at: '09:00', days: [0] }, monthly: { on: false, at: '09:00', day: 1 } };
function readReportSched() {
  let d = {};
  try { d = JSON.parse(fs.readFileSync(REPORT_SCHED_FILE, 'utf-8')); } catch {}
  const s = {};
  for (const k of Object.keys(SCHED_DEFAULT)) s[k] = { ...SCHED_DEFAULT[k], ...(d.sched?.[k] || {}) };
  return { sched: s, last: d.last || {}, made: Array.isArray(d.made) ? d.made : [] };
}
function writeReportSched(d) {
  fs.mkdirSync(path.dirname(REPORT_SCHED_FILE), { recursive: true });
  fs.writeFileSync(REPORT_SCHED_FILE, JSON.stringify(d, null, 2));
}
const prevMonth = (ymd) => { const [y, m] = ymd.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; };
async function makeReport(kind, today) {
  let data;
  if (kind === 'daily') { data = await azure.daily(today); data.runs = readHistory().filter((r) => azure.ilDate(r.at) === data.date); }
  else if (kind === 'team') data = await azure.teamStatus();
  else { data = await azure.monthly(prevMonth(today)); data.runs = readHistory().filter((r) => azure.ilDate(r.at).startsWith(data.month)); }
  const id = `${Date.now()}-${kind}`;
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  fs.writeFileSync(path.join(REPORTS_DIR, id + '.json'), JSON.stringify(data));
  return { id, kind, at: new Date().toISOString(), name: REPORT_KINDS[kind] };
}
let reportBusy = false;
setInterval(async () => {
  if (reportBusy) return;
  const now = new Date(), hhmm = now.toTimeString().slice(0, 5), today = now.toLocaleDateString('sv');
  const d = readReportSched();
  const due = Object.entries(d.sched).find(([k, s]) => s.on && d.last[k] !== today && hhmm >= s.at && (k === 'monthly' ? now.getDate() === Number(s.day) : (s.days || []).includes(now.getDay())));
  if (!due) return;
  const [kind] = due;
  reportBusy = true;
  d.last[kind] = today; writeReportSched(d);
  try {
    const r = await makeReport(kind, today);
    const cur = readReportSched();
    cur.made = [r, ...cur.made].slice(0, 40); writeReportSched(cur);
    broadcast('report', r);
  } catch (e) {
    broadcast('report', { kind, error: e.message, name: REPORT_KINDS[kind] });
  } finally { reportBusy = false; }
}, 60_000).unref();

const AGENTS_FILE = path.join(ROOT, 'history', 'agents.json');
const readAgents = () => {
  try {
    return JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf-8'));
  } catch {
    return {};
  }
};
const writeAgents = (d) => {
  fs.mkdirSync(path.dirname(AGENTS_FILE), { recursive: true });
  fs.writeFileSync(AGENTS_FILE, JSON.stringify(d, null, 2));
};
// The tasks agents the user set up (each: which tasks, DEV / production, site / dashboard, a daily time).
function cleanPreset(p = {}, i = 0) {
  return {
    id: /^[\w-]{1,30}$/.test(p.id || '') ? p.id : `p${Date.now()}${i}`,
    name: String(p.name || 'סוכן משימות').trim().slice(0, 60) || 'סוכן משימות',
    // Only my tasks: without any tag (untagged) and / or with one of these tags.
    tags: (Array.isArray(p.tags) ? p.tags : []).map((t) => String(t).trim().slice(0, 60)).filter(Boolean).slice(0, 15),
    untagged: !!p.untagged,
    // Every task of mine (any tag or none) except those already OK in DEV.
    anyTag: !!p.anyTag,
    extra: String(p.extra || '').replace(/[^\d, ]/g, '').slice(0, 400),
    env: p.env === 'prod' ? 'prod' : 'dev',
    where: ['all', 'site', 'dashboard'].includes(p.where) ? p.where : 'all',
    // The project it belongs to (its addresses, tests and Azure place).
    projectId: /^[\w-]{1,40}$/.test(p.projectId || '') ? p.projectId : null,
    // Days of the week it runs on (0 = Sunday … 6 = Saturday); by default Sunday to Thursday.
    daily: {
      on: !!p.daily?.on,
      at: /^\d{2}:\d{2}$/.test(p.daily?.at || '') ? p.daily.at : '17:00',
      days: Array.isArray(p.daily?.days) ? [...new Set(p.daily.days.map(Number).filter((d) => d >= 0 && d <= 6))].sort() : [0, 1, 2, 3, 4],
    },
  };
}
const DEFAULT_PRESETS = [
  { id: 'dev', name: 'בדיקה ב-DEV', anyTag: true, untagged: true, tags: [], env: 'dev', where: 'all' },
  { id: 'prod', name: 'בדיקה בייצור', untagged: false, tags: ['prod'], env: 'prod', where: 'all' },
];
const agentSettings = () => {
  const d = readAgents();
  return { presets: (d.presets || DEFAULT_PRESETS).map(cleanPreset) };
};

const agents = require('./agents').create({
  azure,
  readBoard,
  runTests,
  saveHandoffTest,
  summary: () => summary(),
  lastRun: () => readHistory().filter((h) => h.suite).slice(-1)[0] || {},
  readPlaces,
  readDevices,
  // The areas (tags) the tests have, so an agent picks only areas that exist.
  get scopes() {
    return Object.keys(SCOPES);
  },
});
let agentRun = null; // the agent working now: { id, name, title, started, log, status, result, error }
const agentView = () => ({ current: agentRun, recent: (readAgents().runs || []).slice(0, 15) });

function startAgent(name, input = {}, why = 'ידני') {
  const a = agents.AGENTS[name];
  if (!a) return { error: 'אין סוכן כזה' };
  if (agentRun?.status === 'running') return { error: `${agentRun.title} עדיין עובד. אפשר להפעיל סוכן נוסף כשהוא יסיים` };
  agentProject = projects.ctx(projects.get(input.project));
  if (agentProject) useProjectAzure(agentProject);
  const run = { id: `${Date.now()}`, name, title: input.title || a.name, icon: a.icon, input, why, started: Date.now(), log: [], status: 'running', result: null, error: null };
  agentRun = run;
  const log = (line) => {
    run.log.push({ at: Date.now(), line });
    broadcast('agent', run);
  };
  broadcast('agent', run);
  a.run(input, log)
    .then((result) => Object.assign(run, { status: 'done', result }))
    .catch((e) => Object.assign(run, { status: 'error', error: e.message, code: e.code }))
    .finally(() => {
      run.ended = Date.now();
      const d = readAgents();
      writeAgents({ ...d, runs: [run, ...(d.runs || [])].slice(0, 30) });
      broadcast('agent', run);
    });
  return { ok: true, id: run.id };
}

// The daily agent: at the chosen time, once a day, while the server is on.
// Every tasks agent with a daily time runs once a day at that time. Two at the same time wait for each other.
const dailyWaiting = [];
setInterval(() => {
  const now = new Date();
  const hhmm = now.toTimeString().slice(0, 5);
  const today = now.toLocaleDateString('sv'); // the local date (YYYY-MM-DD), not UTC
  const d = readAgents();
  const last = typeof d.lastDaily === 'object' && d.lastDaily ? d.lastDaily : {};
  // From its time on (not only at that minute): when the computer or the screen started later, it still runs that day.
  const due = agentSettings().presets.filter((p) => p.daily.on && p.daily.days.includes(now.getDay()) && hhmm >= p.daily.at && last[p.id] !== today);
  if (due.length) {
    due.forEach((p) => (last[p.id] = today));
    writeAgents({ ...d, lastDaily: last });
    dailyWaiting.push(...due);
  }
  if (dailyWaiting.length && agentRun?.status !== 'running') {
    const p = dailyWaiting.shift();
    startAgent('sweep', { ...p, title: p.name, preset: p.id, project: p.projectId }, 'יומי');
  }
}, 30_000).unref();

function serveFile(res, file) {
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404);
    return res.end('Not found');
  }
  // Pages are never kept by the browser: after an update it always gets the new version (no stale screens).
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', ...(ext === '.html' ? { 'Cache-Control': 'no-store' } : {}) });
  fs.createReadStream(file).pipe(res);
}

function body(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const b = Buffer.concat(chunks).toString('utf-8');
        resolve(b ? JSON.parse(b) : {});
      } catch (e) {
        reject(e);
      }
    });
  });
}

// A file inside reports/ only (screenshots of failed tests).
function reportFile(p) {
  const full = path.resolve(String(p || ''));
  return full.startsWith(REPORTS + path.sep) && fs.existsSync(full) ? full : null;
}

// Screenshots sent from the browser as data URLs, plus screenshots of failed tests.
function toFiles(files = [], artifacts = []) {
  const fromBrowser = files.map((f) => ({
    name: String(f.name || 'screenshot.png').replace(/[\\/:*?"<>|]/g, '-'),
    type: f.type || 'image/png',
    buf: Buffer.from(String(f.data || '').replace(/^data:[^,]*,/, ''), 'base64'),
  }));
  const fromReports = artifacts.map(reportFile).filter(Boolean).map((p) => ({ name: path.basename(p), type: 'image/png', buf: fs.readFileSync(p) }));
  return [...fromBrowser, ...fromReports];
}

async function azureRoute(req, res, p, q, json, P = null) {
  switch (p) {
    case 'status':
      try {
        return json(200, { connected: true, user: await azure.me() });
      } catch (e) {
        return json(200, { connected: false, reason: e.code === 'NO_TOKEN' ? '' : e.message });
      }
    case 'token': {
      const { pat } = await body(req);
      azure.saveToken(String(pat || '').trim());
      try {
        return json(200, { connected: true, user: await azure.me() });
      } catch (e) {
        azure.dropToken();
        throw e;
      }
    }
    case 'login':
      await azure.login();
      return json(200, { connected: true, user: await azure.me() });
    case 'logout':
      await azure.clearToken();
      return json(200, { ok: true });
    case 'meta':
      return json(200, { sprint: await azure.sprint(), team: await azure.team() });
    case 'tasks':
      return json(200, await azure.myTasks(readBoard()));
    case 'item':
      return json(200, await azure.getItem(q('id')));
    case 'bug': {
      const b = await body(req);
      b.files = toFiles(b.files, b.artifacts);
      const created = await azure.createBug(b);
      // A bug opened from a failed test is remembered next to that test.
      if (b.fromTest?.key) linkTestBug(b.fromTest.key, { id: created.id, title: b.title, reason: b.fromTest.reason || 'הבאג נפתח מהבדיקה שנכשלה' });
      return json(200, created);
    }
    case 'verify': {
      const v = await body(req);
      v.files = toFiles(v.files, v.artifacts);
      return json(200, await azure.verify(v.id, v));
    }
    case 'task':
      return json(200, await azure.createTask(await body(req)));
    case 'editmeta':
      return json(200, await azure.editMeta(q('type') || 'Bug'));
    case 'edit': {
      const c = await body(req);
      c.files = toFiles(c.files);
      return json(200, await azure.editItem(c.id, c));
    }
    case 'file': {
      const f = await azure.file(q('u'));
      res.writeHead(200, { 'Content-Type': f.type, 'Cache-Control': 'private, max-age=3600' });
      return res.end(f.buf);
    }
    case 'daily': {
      const d = await azure.daily(q('date'));
      d.runs = readHistory().filter((r) => azure.ilDate(r.at) === d.date && (!P || r.project === P.id));
      return json(200, d);
    }
    case 'activity':
      return json(200, await azure.activity());
    case 'team':
      return json(200, await azure.teamStatus());
    case 'monthly': {
      const m = await azure.monthly(q('month'));
      m.runs = readHistory().filter((r) => azure.ilDate(r.at).startsWith(m.month) && (!P || r.project === P.id));
      return json(200, m);
    }
  }
  return json(404, { error: 'Not found' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  // The language prefix of the address: /en/... is the same page in English (the page reads it). /en → /en/.
  const enPath = /^\/en(\/|$)/.test(url.pathname);
  if (url.pathname === '/en') { res.writeHead(302, { Location: '/en/' + url.search }); return res.end(); }
  if (enPath) url.pathname = url.pathname.slice(3) || '/';
  const json = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };

  // Only this computer's own addresses (protects against DNS-rebinding pages in the browser).
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '')) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  // Sign-in: everything except the login page and its own routes needs a signed-in user.
  if (await users.route(req, res, url.pathname, body, json)) return;
  if (!users.current(req)) {
    if (url.pathname.startsWith('/api/')) return json(401, { error: 'צריך להיכנס קודם', login: true });
    if (!['/login.html', '/i18n.js', '/favicon.ico'].includes(url.pathname)) {
      res.writeHead(302, { Location: (enPath ? '/en' : '') + '/login.html' });
      return res.end();
    }
  }
  // The open project (sent by the UI in X-Project): only the signed-in user's own.
  const me = users.current(req);
  const P = (() => {
    const p = projects.get(req.headers['x-project'] || url.searchParams.get('project'));
    return p && me && p.owner === me.id ? projects.ctx(p) : null;
  })();
  if (url.pathname === '/api/projects') {
    return json(200, autoqaData.projects({ user: me }).map((p) => ({ ...p, runs: readHistory().filter((h) => h.project === p.id).slice(-1)[0] || null })));
  }
  if (url.pathname === '/api/project/open' && req.method === 'POST') {
    if (!P) return json(404, { error: 'הפרויקט לא נמצא' });
    if (P.azure) useProjectAzure(P);
    starterTests(P);
    return json(200, { ok: true, azure: azure.workspaces() });
  }
  // AutoQA (site checks, vault, projects) inside the run UI, with the same users and sign-in.
  if (url.pathname === '/aq' || url.pathname.startsWith('/aq/')) return autoqa.handle(req, res, '/aq');

  // Which Azure place (organization + project) the tasks and bugs come from.
  if (url.pathname === '/api/azure-workspace' && req.method === 'POST') {
    const { key } = await body(req);
    return json(200, azure.setWorkspace(key));
  }
  if (url.pathname.startsWith('/api/azure/')) {
    try {
      return await azureRoute(req, res, url.pathname.slice('/api/azure/'.length), (k) => url.searchParams.get(k), json, P);
    } catch (e) {
      const code = { NO_TOKEN: 401, AUTH: 401, FORBIDDEN: 403 }[e.code] || 500;
      return json(code, { error: e.message, code: e.code || 'ERROR' });
    }
  }
  if (url.pathname === '/api/test-bugs' && req.method === 'POST') {
    try {
      const b = await body(req);
      if (b.remove) unlinkTestBug(b.key, b.id);
      else linkTestBug(b.key, b);
      return json(200, { ok: true, bugs: readTestBugs()[b.key] || [] });
    } catch (e) {
      return json(400, { error: e.message });
    }
  }
  if (url.pathname.startsWith('/api/board/') && req.method === 'POST') {
    try {
      return json(200, await boardRoute(url.pathname.slice('/api/board/'.length), await body(req)));
    } catch (e) {
      return json(400, { error: e.message });
    }
  }
  if (url.pathname === '/api/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    clients.add(res);
    res.write(`event: status\ndata: ${JSON.stringify({ running: !!current, started: runInfo?.started, info: runInfo, summary: summary() })}\n\n`);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (url.pathname === '/api/config') {
    const { envs, areas, tags, manager, assignedIdentities } = azure.CFG;
    return json(200, { envs: P ? { dev: { label: 'DEV', site: P.site.dev, dashboard: P.dash.dev }, prod: { label: 'ייצור', site: P.site.prod, dashboard: P.dash.prod } } : envs, areas, tags, manager, assignTo: assignedIdentities[0], azure: azure.workspaces(), scopes: refreshScopes(P?.testsDir), testAreas: readAreas(P?.testsDir), langs: P ? P.langs || [] : LANGS, currencies: CURRENCIES });
  }
  if (url.pathname === '/api/data' && req.method === 'GET') return json(200, JSON.parse(fs.readFileSync(DATA, 'utf-8')));
  if (url.pathname === '/api/data' && req.method === 'POST') {
    const data = await body(req);
    fs.writeFileSync(DATA, JSON.stringify(data, null, 2) + '\n', 'utf-8');
    return json(200, { ok: true });
  }
  // A page of the site under test, opened in the system's own browser window with the saved sign-in.
  if (url.pathname === '/api/open-page' && req.method === 'POST') {
    const u = String((await body(req)).url || '');
    const hostOf = (x) => { try { return new URL(x).host; } catch { return ''; } };
    const e = !P ? null : [P.site.dev, P.dash.dev].filter(Boolean).map(hostOf).includes(hostOf(u)) ? 'dev' : [P.site.prod, P.dash.prod].filter(Boolean).map(hostOf).includes(hostOf(u)) ? 'prod' : null;
    const state = e ? P.storage(e) : '';
    if (!e || !/^https?:\/\//.test(u)) return json(200, { opened: false });
    const child = spawn(process.execPath, ['scripts/open-page.js'], {
      cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: false,
      env: { ...process.env, OPEN_URL: u, OPEN_STATE: state, OPEN_ENV: e, NODE_OPTIONS: [process.env.NODE_OPTIONS, '--use-system-ca'].filter(Boolean).join(' ') },
    });
    child.unref();
    return json(200, { opened: true, env: e });
  }
  // The live pictures of the run going on now (fixtures/test.ts liveShots), newest last.
  if (url.pathname === '/api/live') {
    const since = Number(url.searchParams.get('since')) || Date.now() - 60 * 60 * 1000;
    const out = [];
    const walk = (dir, depth) => {
      if (depth > 4) return;
      let list = [];
      try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const d of list) {
        const full = path.join(dir, d.name);
        if (d.isDirectory()) walk(full, depth + 1);
        else if (/^live-\d+\.png$/.test(d.name)) {
          const at = fs.statSync(full).mtimeMs;
          if (at < since) continue;
          let name = '';
          try { name = fs.readFileSync(full.replace(/\.png$/, '.txt'), 'utf8'); } catch {}
          out.push({ p: full, name, at });
        }
      }
    };
    walk(path.join(REPORTS, 'artifacts'), 0);
    out.sort((a, b) => a.at - b.at);
    return json(200, out.slice(-60));
  }
  if (url.pathname === '/api/login-check') {
    const e = url.searchParams.get('env') === 'prod' ? 'prod' : 'dev';
    return json(200, { env: e, problem: await loginProblem(e, P) });
  }
  if (url.pathname === '/api/auth') {
    const [dev, prod] = await Promise.all([authFull('dev', P), authFull('prod', P)]);
    return json(200, { dev, prod, vercelBypass: !!vercel.bypassSecret() });
  }
  if (url.pathname === '/api/vercel' && req.method === 'POST') {
    vercel.saveBypass(String((await body(req)).secret || '').trim());
    return json(200, { set: !!vercel.bypassSecret() });
  }
  if (url.pathname === '/api/run' && req.method === 'POST') {
    const b = await body(req);
    const why = await loginProblem(b.env, P);
    if (why) return json(400, { error: why, code: 'LOGIN', env: b.env === 'prod' ? 'prod' : 'dev' });
    const n = enqueue({ ...b, project: P });
    return n ? json(200, { ok: true, added: n, queued: queue.length, running: !!current }) : json(400, { error: 'No tests selected' });
  }
  // One test of the last run, again: same environment, language and currency as that run, current test data.
  if (url.pathname === '/api/rerun' && req.method === 'POST') {
    const { title, project } = await body(req);
    if (!title) return json(400, { error: 'לא נבחרה בדיקה' });
    const last = readHistory().filter((h) => h.suite && (!P || h.project === P.id)).slice(-1)[0] || {};
    const whyRe = await loginProblem(last.env || 'dev', P);
    if (whyRe) return json(400, { error: whyRe, code: 'LOGIN', env: last.env || 'dev' });
    refreshScopes(P?.testsDir);
    const n = enqueue({
      project: P,
      env: last.env || 'dev', device: last.device || null, scopes: Object.keys(SCOPES), langs: last.lang ? [last.lang] : [], currency: last.currency || null,
      only: { site: [title], dash: [] },
    });
    return n ? json(200, { ok: true, queued: queue.length, running: !!current }) : json(400, { error: 'לא הצלחתי להריץ את הבדיקה' });
  }
  // What one saved run checked: every test with its goal, search data, steps and checks.
  if (url.pathname === '/api/run-details') {
    const id = String(url.searchParams.get('id') || '');
    const file = path.join(RUNS, id, 'results.json');
    const s = /^[\w-]+$/.test(id) && fs.existsSync(file) ? summary(file) : null;
    return s ? json(200, s) : json(404, { error: 'הפרטים של הריצה הזו לא נשמרו' });
  }
  if (url.pathname === '/api/plans') return json(200, readPlans());
  if (url.pathname === '/api/plans/remove' && req.method === 'POST') {
    const { id } = await body(req);
    writePlans(readPlans().filter((p) => p.id !== id));
    return json(200, { ok: true });
  }
  if (url.pathname === '/api/log') return json(200, log.slice(-200));
  if (url.pathname === '/api/queue') return json(200, { queue: queue.map(queueView), current: runInfo?.item || null });
  if (url.pathname === '/api/queue/remove' && req.method === 'POST') {
    const { id } = await body(req);
    queue = queue.filter((q) => q.id !== id);
    broadcastQueue();
    return json(200, { ok: true });
  }
  // The login of each environment for the login window to fill in (the password is encrypted by Windows, never sent back).
  const credKey = (e) => (P ? P.creds(e) : e === 'prod' ? 'prod' : 'dev');
  if (url.pathname === '/api/creds' && req.method === 'GET') return json(200, { dev: secrets.info(credKey('dev')), prod: secrets.info(credKey('prod')) });
  if (url.pathname === '/api/creds' && req.method === 'POST') {
    const { env: e, user, password, remove } = await body(req);
    try {
      if (remove) secrets.remove(credKey(e));
      else secrets.save(credKey(e), user, password);
      return json(200, { dev: secrets.info(credKey('dev')), prod: secrets.info(credKey('prod')) });
    } catch (err) {
      return json(400, { error: err.message });
    }
  }
  if (url.pathname === '/api/login' && req.method === 'POST') {
    const { env = 'dev' } = await body(req);
    return run('node', ['scripts/login.js'], env, null, {}, P?.vars) ? json(200, { ok: true }) : json(409, { error: 'busy' });
  }
  if (url.pathname === '/api/stop' && req.method === 'POST') {
    queue = [];
    broadcastQueue();
    // On Windows kill() stops only the shell, not Playwright under it, so the whole process tree is killed.
    if (current) { if (process.platform === 'win32' && current.pid) spawnSync('taskkill', ['/PID', String(current.pid), '/T', '/F'], { windowsHide: true }); else current.kill(); }
    return json(200, { ok: true });
  }
  if (url.pathname === '/api/summary') return json(200, summary() || {});
  if (url.pathname === '/api/tests') return json(200, (await loadTestIndex(P)) || {});
  if (url.pathname === '/api/check' && req.method === 'POST') {
    try {
      return json(200, await autoCheck(await body(req)));
    } catch (e) {
      return json(400, { error: e.message });
    }
  }
  // Claude turns a few words (and screenshots) into a full bug, or into a run plan. Nothing is sent or run from here.
  // How the helpers work now (API key / Claude Code on this computer / word rules), and saving the API key.
  if (url.pathname === '/api/ai/status') return json(200, ai.status());
  if (url.pathname === '/api/ai/key' && req.method === 'POST') {
    const { key = '' } = await body(req);
    if (key && !/^sk-ant-[\w-]{20,}$/.test(String(key).trim())) return json(400, { error: 'זה לא נראה כמו מפתח של קלוד (מתחיל ב-sk-ant-)' });
    ai.saveKey(key);
    return json(200, ai.status());
  }
  if ((url.pathname === '/api/ai/bug' || url.pathname === '/api/ai/plan') && req.method === 'POST') {
    try {
      const b = await body(req);
      if (!url.pathname.endsWith('/bug')) {
        const plan = await ai.runPlan(b);
        savePlan(b.text, plan);
        return json(200, plan);
      }
      // A bug from a recording: its steps and its last screenshots go to Claude (paths only from the recording itself).
      const recording = b.recordingId ? recorder.get(b.recordingId) : null;
      const paths = recording ? recording.shots.slice(-4).map((s) => s.file) : [];
      return json(200, await ai.bugDraft({ ...b, recording, paths, areas: azure.CFG.areas, urls: azure.CFG.envs[b.env] || {} }));
    } catch (e) {
      return json(400, { error: e instanceof ai.AiError ? e.message : `משהו השתבש: ${e.message}` });
    }
  }
  // Recording a manual check, and what is made from it (an automatic test, or a bug draft).
  if (url.pathname === '/api/record' && req.method === 'GET') return json(200, { current: recorder.currentId(), list: recorder.list().filter((r) => (P ? r.project === P.id : true)) });
  if (url.pathname === '/api/record/get') {
    const r = recorder.get(url.searchParams.get('id'));
    return r ? json(200, r) : json(404, { error: 'ההקלטה לא נמצאה' });
  }
  if (url.pathname === '/api/record/start' && req.method === 'POST') {
    try {
      const b = await body(req);
      const e = b.env === 'prod' ? 'prod' : 'dev';
      const home = P ? P.site[e] : azure.CFG.envs[e]?.site;
      // Any page of the project's own site; otherwise its home page.
      const start = /^https?:\/\//.test(b.url || '') && home && new URL(b.url).host === new URL(home).host ? b.url : home;
      return json(200, await recorder.start({ env: e, url: start, notes: b.notes || '', project: P?.id || null, storage: P ? P.storage(e) : null }, (r) => broadcast('record', r)));
    } catch (e) {
      return json(400, { error: e.message });
    }
  }
  if (url.pathname === '/api/record/stop' && req.method === 'POST') return json(200, (await recorder.stop()) || {});
  // The automatic test from the developer's handoff of a task (see saveHandoffTest).
  // A full test from a bug's "how to verify the fix": a draft by Claude (nothing is saved), saved only after approval.
  if (url.pathname === '/api/bug/test' && req.method === 'GET') {
    const id = String(url.searchParams.get('id') || '');
    if (!/^\d{1,7}$/.test(id)) return json(400, { error: 'צריך מספר באג' });
    return json(200, { saved: savedBugTest(id, P) });
  }
  if (url.pathname === '/api/bug/test-draft' && req.method === 'POST') {
    try {
      const { id } = await body(req);
      if (!/^\d{1,7}$/.test(String(id))) return json(400, { error: 'צריך מספר באג' });
      const item = await azure.getItem(id);
      const plain = (h) =>
        String(h || '')
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<\/(p|div|li|tr|h\d)>/gi, '\n')
          .replace(/<[^>]+>/g, ' ')
          .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
          .replace(/[ \t]+/g, ' ')
          .replace(/\n\s*\n+/g, '\n')
          .trim();
      const text = [plain(item.html), item.accept ? `אימות / קריטריונים:\n${plain(item.accept)}` : ''].filter(Boolean).join('\n');
      // Comments come newest first; Claude gets them in order, so updates come last.
      const comments = (item.comments || []).slice().reverse().map((c) => ({ by: c.by, text: plain(c.html).slice(0, 1200) })).filter((c) => c.text);
      const rel = bugTestFile(id, P);
      const exampleFile = path.join(ROOT, 'tests', 'site', 'tasks', 'task-1596.spec.ts');
      const draft = await ai.testFromBug({
        item, text, comments,
        urls: P ? { dev: { site: P.site.dev, dashboard: P.dash.dev, api: P.api.dev }, prod: { site: P.site.prod, dashboard: P.dash.prod, api: P.api.prod } } : azure.CFG.envs,
        example: !P?.testsDir && fs.existsSync(exampleFile) ? fs.readFileSync(exampleFile, 'utf-8') : '',
        product: P ? `${P.name}${P.description ? ` – ${P.description}` : ''}` : '',
        up: '../'.repeat(rel.split('/').length - 1),
        areas: refreshScopes(P?.testsDir).filter((s) => !/^(task|bug)-\d+$/.test(s)),
        siteHelper: !P?.testsDir,
      });
      const basis = [item.html && 'התיאור', item.accept && 'אימות התיקון', comments.length && `${comments.length} הערות בדיון`, item.handoff && `המסירה של ${item.handoff.by}`].filter(Boolean);
      return json(200, { ...draft, steps: Array.isArray(draft.steps) ? draft.steps : [], basis, id: item.id, bugTitle: item.title });
    } catch (e) {
      return json(e.code === 'AUTH' ? 401 : e instanceof ai.AiError ? 400 : 500, { error: e.message, code: e.code });
    }
  }
  if (url.pathname === '/api/bug/test-save' && req.method === 'POST') {
    try {
      const { id, code, plan } = await body(req);
      if (!/^\d{1,7}$/.test(String(id))) return json(400, { error: 'צריך מספר באג' });
      if (!String(code || '').trim()) return json(400, { error: 'אין קוד לבדיקה' });
      const t = await saveBugTest(String(id), String(code), P);
      writePlan(t.file, plan);
      return json(200, t);
    } catch (e) {
      return json(e.status || 500, { error: e.message });
    }
  }
  if (url.pathname === '/api/handoff/test' && req.method === 'POST') {
    try {
      const { id } = await body(req);
      if (!/^\d{1,7}$/.test(String(id))) return json(400, { error: 'צריך מספר משימה' });
      return json(200, await saveHandoffTest(id, await azure.getItem(id), P));
    } catch (e) {
      return json(e.code === 'AUTH' ? 401 : e.status || 500, { error: e.message, code: e.code });
    }
  }

  /* ---------- agents ---------- */
  // Scheduled reports: the schedules and the made ones (GET), one schedule (POST), one made report (GET).
  if (url.pathname === '/api/report-schedule' && req.method === 'GET') { const d = readReportSched(); return json(200, { sched: d.sched, made: d.made, kinds: REPORT_KINDS }); }
  if (url.pathname === '/api/report-schedule' && req.method === 'POST') {
    const b = await body(req);
    if (!SCHED_DEFAULT[b.kind]) return json(400, { error: 'דוח לא מוכר' });
    const d = readReportSched();
    const at = /^\d{2}:\d{2}$/.test(b.at || '') ? b.at : d.sched[b.kind].at;
    d.sched[b.kind] = b.kind === 'monthly'
      ? { on: !!b.on, at, day: Math.min(28, Math.max(1, Number(b.day) || 1)) }
      : { on: !!b.on, at, days: Array.isArray(b.days) ? [...new Set(b.days.map(Number).filter((x) => x >= 0 && x <= 6))].sort() : d.sched[b.kind].days };
    writeReportSched(d);
    return json(200, { sched: d.sched });
  }
  if (url.pathname === '/api/report-made' && req.method === 'GET') {
    const id = String(url.searchParams.get('id') || '');
    if (!/^\d+-(daily|team|monthly)$/.test(id)) return json(400, { error: 'דוח לא מוכר' });
    try { return json(200, JSON.parse(fs.readFileSync(path.join(REPORTS_DIR, id + '.json'), 'utf-8'))); } catch { return json(404, { error: 'הדוח לא נמצא' }); }
  }
  if (url.pathname === '/api/agents' && req.method === 'GET') {
    const settings = agentSettings();
    // Inside a project: its own agents (the old ones with no project are shown in every project).
    if (P) settings.presets = settings.presets.filter((p) => !p.projectId || p.projectId === P.id);
    return json(200, { list: agents.list(), state: agentView(), settings });
  }
  if (url.pathname === '/api/agents/run' && req.method === 'POST') {
    const b = await body(req);
    const r = startAgent(b.name, { ...(b.input || {}), project: P?.id || null });
    return r.error ? json(400, r) : json(200, r);
  }
  if (url.pathname === '/api/azure-tags') {
    try {
      return json(200, await azure.allTags());
    } catch (e) {
      return json(e.code === 'AUTH' ? 401 : 500, { error: e.message, code: e.code });
    }
  }
  // Slack drafts (not messages) for the reminders agent, through the local Claude and the user's own Slack connection.
  if (url.pathname === '/api/slack/drafts' && req.method === 'POST') {
    try {
      const { items } = await body(req);
      const list = (Array.isArray(items) ? items : []).filter((x) => x && x.message && (x.email || x.name)).slice(0, 15);
      if (!list.length) return json(400, { error: 'לא נבחרו הודעות' });
      return json(200, { results: await require('./slack').drafts(list) });
    } catch (e) {
      return json(500, { error: e.message });
    }
  }
  if (url.pathname === '/api/task-device' && req.method === 'POST') {
    const { id, device } = await body(req);
    if (!/^\d{1,7}$/.test(String(id))) return json(400, { error: 'צריך מספר משימה' });
    const all = readDevices();
    if (device === 'mobile') all[id] = 'mobile'; else delete all[id];
    fs.mkdirSync(path.dirname(DEVICES), { recursive: true });
    fs.writeFileSync(DEVICES, JSON.stringify(all, null, 2));
    return json(200, { ok: true });
  }
  if (url.pathname === '/api/task-place' && req.method === 'POST') {
    const { id, place } = await body(req);
    if (!/^\d{1,7}$/.test(String(id))) return json(400, { error: 'צריך מספר משימה' });
    const all = readPlaces();
    if (['site', 'dashboard'].includes(place)) all[id] = place;
    else delete all[id];
    fs.mkdirSync(path.dirname(PLACES), { recursive: true });
    fs.writeFileSync(PLACES, JSON.stringify(all, null, 2));
    return json(200, { ok: true });
  }
  if (url.pathname === '/api/agents/presets' && req.method === 'POST') {
    const b = await body(req);
    // Inside a project only its own agents are sent; the other projects' agents are kept.
    const sent = (Array.isArray(b.presets) ? b.presets : []).slice(0, 20).map((p) => ({ ...p, projectId: p.projectId || P?.id || null })).map(cleanPreset);
    const others = P ? agentSettings().presets.filter((p) => p.projectId && p.projectId !== P.id) : [];
    writeAgents({ ...readAgents(), presets: [...others, ...sent].slice(0, 60) });
    return json(200, agentSettings());
  }

  if (url.pathname === '/api/record/test' && req.method === 'POST') {
    try {
      const b = await body(req);
      const rec = recorder.get(b.id);
      if (!rec) return json(404, { error: 'ההקלטה לא נמצאה' });
      const urls = P ? { dev: { site: P.site.dev, dashboard: P.dash.dev }, prod: { site: P.site.prod, dashboard: P.dash.prod } } : Object.fromEntries(Object.entries(azure.CFG.envs).map(([k, v]) => [k, { site: v.site, dashboard: v.dashboard }]));
      const r = await ai.testFromRecording({ recording: rec, name: b.name, notes: b.notes, urls });
      if (!/@recorded/.test(r.code || '') || !/fixtures\/test/.test(r.code)) return json(400, { error: 'קלוד החזיר בדיקה לא במבנה של הפרויקט. נסי שוב.' });
      const slug = String(r.fileName || b.name || 'recorded').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'recorded';
      const dir = path.join(ROOT, P?.testsDir || 'tests/site', 'recorded');
      fs.mkdirSync(dir, { recursive: true });
      let file = path.join(dir, `${slug}.spec.ts`);
      for (let i = 2; fs.existsSync(file); i++) file = path.join(dir, `${slug}-${i}.spec.ts`);
      fs.writeFileSync(file, r.code.replace(/\r?\n/g, '\n'), 'utf-8');
      // Playwright must be able to load it; otherwise it is removed and the reason shown.
      const listed = await new Promise((resolve) => {
        const p = spawn('npx', ['playwright', 'test', '--list', '--reporter=list', JSON.stringify(path.relative(ROOT, file).replace(/\\/g, '/'))], { cwd: ROOT, shell: true });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.stderr.on('data', (d) => (out += d));
        p.on('close', (code) => resolve({ ok: code === 0 && /Total: [1-9]/.test(out), out: stripAnsi(out) }));
      });
      if (!listed.ok) {
        fs.rmSync(file, { force: true });
        return json(400, { error: `הבדיקה שנוצרה לא נטענת, ולכן לא נשמרה. נסי שוב. (${listed.out.slice(-300)})` });
      }
      testIndexReset();
      const rel = path.relative(ROOT, file).replace(/\\/g, '/');
      recorder.mark(rec.id, { test: rel });
      return json(200, { file: rel, title: r.title, code: r.code, via: r.via, warning: r.warning });
    } catch (e) {
      return json(400, { error: e instanceof ai.AiError ? e.message : `משהו השתבש: ${e.message}` });
    }
  }
  if (url.pathname === '/api/history') return json(200, readHistory().filter((h) => (P ? h.project === P.id : true)));
  if (url.pathname === '/api/artifact') {
    const f = reportFile(url.searchParams.get('p'));
    return f ? serveFile(res, f) : json(404, { error: 'Not found' });
  }
  if (url.pathname === '/api/save-report' && req.method === 'POST') {
    const { kind, name, html } = await body(req);
    const dir = azure.CFG.folders[kind];
    if (!dir) return json(400, { error: 'Unknown report kind' });
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, String(name || 'report').replace(/[\\/:*?"<>|]/g, '-') + '.html');
    fs.writeFileSync(file, `<!doctype html><html dir="rtl" lang="he"><head><meta charset="utf-8"><title>${name}</title></head><body style="font-family:Arial,sans-serif;font-size:15px">${html}</body></html>`, 'utf-8');
    return json(200, { path: file });
  }
  if (url.pathname.startsWith('/runs/')) {
    const file = path.join(RUNS, decodeURIComponent(url.pathname.slice('/runs/'.length)).replace(/\/$/, '/index.html'));
    return file.startsWith(RUNS + path.sep) ? serveFile(res, file) : json(404, { error: 'Not found' });
  }
  if (url.pathname.startsWith('/report')) {
    const rel = decodeURIComponent(url.pathname.replace(/^\/report\/?/, '')) || 'index.html';
    return serveFile(res, path.join(REPORT_DIR, rel));
  }
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  return serveFile(res, path.join(PUBLIC, rel));
});

// Close the hidden Azure Chrome on Ctrl+C, so its profile is not left locked.
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => azure.closeWorker().finally(() => process.exit(0)));

// Local only: the server holds the Azure token, so it is not exposed to the network.
// Every project's own Azure place is in the places list (the global "tasks" screen can show any of them).
for (const p of require('../autoqa/server/store').read('projects', []))
  if (p.azure?.org && p.azure?.project) azure.addWorkspace({ key: `p-${p.id}`, label: p.name, org: p.azure.org, project: p.azure.project });

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n  QA AI Runner →  http://localhost:${PORT}\n`);
  const resumed = resumeQueue();
  if (resumed) {
    console.log(`  ▶ ממשיך ${resumed} ריצות שנקטעו כשהשרת נסגר\n`);
    push(`▶ השרת הופעל מחדש וממשיך ${resumed} ריצות שנקטעו (הריצה שנקטעה מתחילה מההתחלה)`);
    setTimeout(runNext, 2000);
  }
  // QA_NO_OPEN=1: no browser window (a second server for trying changes).
  if (process.env.QA_NO_OPEN) return;
  const opener = process.platform === 'win32' ? 'start ""' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  spawn(opener, [`http://localhost:${PORT}`], { shell: true, stdio: 'ignore' });
});
