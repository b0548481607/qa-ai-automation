/**
 * Azure DevOps client for the QA runner (organization and project from azure-config.json).
 * Auth, either:
 *   - a Microsoft login in a Chrome window, kept in a browser profile (.auth/azure-profile).
 *     API calls then run as fetch() inside a hidden Chrome page on dev.azure.com, using that session;
 *   - or a Personal Access Token saved in .auth/azure.json.
 * Both are ignored by git. Needs `node --use-system-ca` on the corporate network (see package.json "ui").
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('@playwright/test');

const ROOT = path.join(__dirname, '..');
const CFG = JSON.parse(fs.readFileSync(path.join(__dirname, 'azure-config.json'), 'utf-8'));
const TOKEN_FILE = path.join(ROOT, '.auth', 'azure.json');
const PROFILE = path.join(ROOT, '.auth', 'azure-profile');
const SESSION_FILE = path.join(ROOT, '.auth', 'azure-session.json');
const CHANNEL = process.env.PW_CHANNEL === 'chromium' ? undefined : process.env.PW_CHANNEL || 'chrome';
// The Azure place (organization + project) the tasks and bugs come from. There can be several (azure-config.json
// "workspaces"); the chosen one is kept in .auth/azure-workspace.json, and the default is "defaultWorkspace".
const WS_FILE = path.join(ROOT, '.auth', 'azure-workspace.json');
let ORG = '';
let PROJ = '';
function useWorkspace(key) {
  const list = CFG.workspaces?.length ? CFG.workspaces : [{ key: 'main', label: CFG.project, org: CFG.org, project: CFG.project }];
  const ws = list.find((w) => w.key === key) || list.find((w) => w.key === CFG.defaultWorkspace) || list[0];
  CFG.org = ws.org;
  CFG.project = ws.project;
  ORG = `https://dev.azure.com/${ws.org}`;
  PROJ = `${ORG}/${encodeURIComponent(ws.project)}`;
  return ws;
}
let workspace = useWorkspace((() => {
  try {
    return JSON.parse(fs.readFileSync(WS_FILE, 'utf-8')).key;
  } catch {
    return CFG.defaultWorkspace;
  }
})());

/** Switches to another Azure place: the people, the sprint and "me" are read again from there. */
function setWorkspace(key) {
  workspace = useWorkspace(key);
  fs.mkdirSync(path.dirname(WS_FILE), { recursive: true });
  fs.writeFileSync(WS_FILE, JSON.stringify({ key: workspace.key }));
  Object.assign(cache, { me: null, team: null, sprint: null });
  return workspaces();
}
/** Adds an Azure place (a project's own organization + project); a saved choice of it is used again. */
function addWorkspace(w) {
  CFG.workspaces = [...(CFG.workspaces || []).filter((x) => x.key !== w.key), w];
  try {
    const saved = JSON.parse(fs.readFileSync(WS_FILE, 'utf-8')).key;
    if (saved === w.key && workspace.key !== w.key) workspace = useWorkspace(w.key);
  } catch {}
}
const workspaces = () => ({ active: workspace.key, url: PROJ, list: (CFG.workspaces || []).map(({ key, label, org, project }) => ({ key, label, url: `https://dev.azure.com/${org}/${encodeURIComponent(project)}` })) });
const DONE_STATES = ['Closed', 'Done'];
const NOT_STARTED = ['New', 'To Do', 'Proposed'];

class AzureError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const cache = { me: null, team: null, teamAt: 0, sprint: null, sprintAt: 0 };

/* ---------- token ---------- */
function readToken() {
  try {
    return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf-8')).pat || '';
  } catch {
    return '';
  }
}
function saveToken(pat) {
  fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
  fs.writeFileSync(TOKEN_FILE, JSON.stringify({ pat }, null, 2));
  Object.assign(cache, { me: null, team: null, sprint: null });
}
async function clearToken() {
  await closeWorker();
  fs.rmSync(TOKEN_FILE, { force: true });
  fs.rmSync(SESSION_FILE, { force: true });
  fs.rmSync(PROFILE, { recursive: true, force: true });
  Object.assign(cache, { me: null, team: null, sprint: null });
}
const dropToken = () => fs.rmSync(TOKEN_FILE, { force: true });
const hasSession = () => fs.existsSync(SESSION_FILE);

/* ---------- Microsoft login session (hidden Chrome) ---------- */
const worker = { ctx: null, page: null, starting: null };
// dev.azure.com keeps its sign-in in session cookies, which Chrome drops when the window closes
// (the login window, or the hidden one on every server restart). Keep a copy and put them back.
const COOKIES_FILE = path.join(ROOT, '.auth', 'azure-cookies.json');
// Also Microsoft's own sign-in cookies, so an expired Azure sign-in is renewed quietly after a restart.
const AZ_DOMAIN = /(^|\.)(dev\.azure\.com|visualstudio\.com|login\.microsoftonline\.com|login\.live\.com|login\.windows\.net)$/;
let savedAt = 0;
async function saveCookies(ctx) {
  try {
    const list = (await ctx.cookies()).filter((c) => AZ_DOMAIN.test(c.domain.replace(/^\./, '')));
    if (list.length) fs.writeFileSync(COOKIES_FILE, JSON.stringify(list));
    savedAt = Date.now();
  } catch {}
}
async function restoreCookies(ctx) {
  try {
    const have = new Set((await ctx.cookies()).map((c) => c.domain + c.name));
    const list = JSON.parse(fs.readFileSync(COOKIES_FILE, 'utf-8')).filter((c) => !have.has(c.domain + c.name));
    if (list.length) await ctx.addCookies(list);
  } catch {}
}
const SESSION_EXPIRED = 'ההתחברות ל-Azure פגה. לחצי שוב על "התחברות ל-Azure" בלשונית "הגדרות".';

async function closeWorker() {
  const ctx = worker.ctx;
  Object.assign(worker, { ctx: null, page: null });
  if (ctx) await ctx.close().catch(() => {});
}

// While the login window is open it holds the browser profile, so nothing else can open it.
let loginOpen = false;
async function workerPage() {
  if (worker.page && !worker.page.isClosed()) return worker.page;
  if (loginOpen) throw new AzureError('LOGIN_OPEN', 'חלון ההתחברות לאז׳ור פתוח. סיימי להתחבר בו, ואז נסי שוב.');
  worker.starting ||= (async () => {
    const ctx = await chromium.launchPersistentContext(PROFILE, { headless: true, channel: CHANNEL }).catch(() => {
      throw new AzureError('AUTH', 'לא הצלחתי לפתוח את החיבור לאז׳ור. אם פתוח חלון התחברות, סיימי להתחבר בו או סגרי אותו, ונסי שוב.');
    });
    await restoreCookies(ctx);
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto(`${ORG}/_apis/connectionData`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    // An expired Azure sign-in goes through Microsoft's sign-in, which comes back by itself while Microsoft still knows her.
    if (new URL(page.url()).host !== 'dev.azure.com') await page.waitForURL((u) => u.host === 'dev.azure.com', { timeout: 25_000 }).catch(() => {});
    if (new URL(page.url()).host !== 'dev.azure.com') {
      await ctx.close().catch(() => {});
      throw new AzureError('AUTH', SESSION_EXPIRED);
    }
    Object.assign(worker, { ctx, page });
    await saveCookies(ctx);
    return page;
  })().finally(() => {
    worker.starting = null;
  });
  return worker.starting;
}

// Same-origin fetch inside the hidden dev.azure.com page, so the Microsoft session cookies are used.
async function browserFetch(url, { method, body, type, raw }) {
  const page = await workerPage();
  const args = {
    url, method, type, raw,
    text: body === undefined || Buffer.isBuffer(body) ? null : JSON.stringify(body),
    b64: Buffer.isBuffer(body) ? body.toString('base64') : null,
  };
  let r;
  try {
    r = await page.evaluate(async ({ url, method, type, raw, text, b64 }) => {
      const init = { method, credentials: 'include', headers: { 'Content-Type': type, Accept: raw ? '*/*' : 'application/json', 'X-TFS-FedAuthRedirect': 'Suppress' } };
      if (b64 !== null) init.body = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      else if (text !== null) init.body = text;
      const res = await fetch(url, init);
      const out = { status: res.status, type: res.headers.get('content-type') || '' };
      if (raw) {
        const buf = new Uint8Array(await res.arrayBuffer());
        let s = '';
        for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
        out.b64 = btoa(s);
      } else out.text = await res.text();
      return out;
    }, args);
  } catch (e) {
    // A redirect to the Microsoft login page makes fetch fail (cross-origin) – the session is gone.
    await closeWorker();
    throw new AzureError('AUTH', SESSION_EXPIRED);
  }
  // The sign-in is renewed while the page lives; the copy is kept fresh for the next restart.
  if (r.status === 200 && Date.now() - savedAt > 5 * 60_000 && worker.ctx) saveCookies(worker.ctx);
  return { status: r.status, type: r.type, text: r.text, buf: r.b64 != null ? Buffer.from(r.b64, 'base64') : null };
}

// Opens a visible Chrome window; the user signs in to Microsoft herself. Waits up to 5 minutes.
async function login() {
  await closeWorker();
  fs.mkdirSync(PROFILE, { recursive: true });
  if (loginOpen) throw new AzureError('LOGIN_OPEN', 'חלון ההתחברות לאז׳ור כבר פתוח. סיימי להתחבר בו.');
  loginOpen = true;
  const ctx = await chromium.launchPersistentContext(PROFILE, { headless: false, channel: CHANNEL, viewport: null }).catch((e) => {
    loginOpen = false;
    throw new AzureError('AUTH', 'לא הצלחתי לפתוח את חלון ההתחברות. אם פתוח חלון התחברות קודם, סגרי אותו ונסי שוב.');
  });
  try {
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto(`${PROJ}/_workitems/`).catch(() => {});
    const deadline = Date.now() + 5 * 60_000;
    for (;;) {
      if (Date.now() > deadline) throw new AzureError('AUTH', 'לא הושלמה התחברות תוך 5 דקות. נסי שוב.');
      if (page.isClosed()) throw new AzureError('AUTH', 'חלון ההתחברות נסגר לפני שההתחברות הושלמה.');
      const status = await page
        .evaluate(async (u) => (location.host === 'dev.azure.com' ? (await fetch(u, { credentials: 'include', headers: { 'X-TFS-FedAuthRedirect': 'Suppress' } })).status : 0), `${ORG}/_apis/connectionData`)
        .catch(() => 0);
      if (status === 200) break;
      await page.waitForTimeout(2000).catch(() => {});
    }
    await saveCookies(ctx);
    fs.writeFileSync(SESSION_FILE, JSON.stringify({ at: new Date().toISOString() }));
    fs.rmSync(TOKEN_FILE, { force: true });
    Object.assign(cache, { me: null, team: null, sprint: null });
  } finally {
    loginOpen = false;
    await ctx.close().catch(() => {});
  }
}

/* ---------- http ---------- */
const api = (base, p, version = '7.0') => `${base}/_apis/${p}${p.includes('?') ? '&' : '?'}api-version=${version}`;
const PATCH_TYPE = 'application/json-patch+json';

async function call(url, { method = 'GET', body, type = 'application/json', raw = false } = {}) {
  const pat = readToken();
  let res;
  if (pat) {
    const r = await fetch(url, {
      method,
      redirect: 'manual',
      headers: {
        Authorization: 'Basic ' + Buffer.from(':' + pat).toString('base64'),
        'Content-Type': type,
        Accept: raw ? '*/*' : 'application/json',
      },
      body: body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
    res = { status: r.status, type: r.headers.get('content-type') || '' };
    if (raw) res.buf = Buffer.from(await r.arrayBuffer());
    else res.text = await r.text();
  } else if (hasSession()) {
    res = await browserFetch(url, { method, body, type, raw });
  } else {
    throw new AzureError('NO_TOKEN', 'עדיין לא הוגדר חיבור ל-Azure. עברי ללשונית "הגדרות".');
  }
  if ([203, 302, 401].includes(res.status)) {
    if (!pat) await closeWorker();
    throw new AzureError('AUTH', pat ? 'הטוקן של Azure לא תקין או שפג תוקפו. צרי טוקן חדש בלשונית "הגדרות".' : SESSION_EXPIRED);
  }
  if (raw) {
    if (res.status >= 400) throw new AzureError('API', `Azure החזיר שגיאה ${res.status}`);
    return res;
  }
  const text = res.text;
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { message: text.slice(0, 300) };
  }
  if (res.status >= 400) throw new AzureError(res.status === 403 ? 'FORBIDDEN' : 'API', data.message || `Azure החזיר שגיאה ${res.status}`);
  return data;
}

/* ---------- helpers ---------- */
const IL = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' });
const ilDate = (d) => IL.format(new Date(d));
const daysSince = (ymd) => Math.max(0, Math.ceil((Date.now() - new Date(ymd + 'T00:00:00Z')) / 864e5));
const tagsOf = (s) => (s || '').split(';').map((t) => t.trim()).filter(Boolean);
const hasTag = (tags, t) => tags.some((x) => x.toLowerCase() === t.toLowerCase());
const nameOf = (who) => (!who ? '' : typeof who === 'string' ? who.replace(/\s*<.*>$/, '') : who.displayName || who.uniqueName || '');
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const escBr = (s) => esc(s).replace(/\r?\n/g, '<br>');
const quote = (s) => String(s).replace(/'/g, "''");

function strip(html) {
  return String(html || '')
    .replace(/<(br|\/p|\/div|\/li|\/h\d)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}
// One readable line for summaries: prefer the "actual result" line of our own bug template.
function describe(html) {
  const t = strip(html);
  const actual = t.match(/תוצאה בפועל:?\s*([^\n]+)/);
  const line = (actual ? actual[1] : t.split('\n').find((l) => !/^(סביבה|כתובת):/.test(l)) || '').replace(/\s+/g, ' ').trim();
  return line.length > 170 ? line.slice(0, 167) + '…' : line;
}

const myEmails = () => [...CFG.myEmails, cache.me?.email].filter(Boolean).map((s) => s.toLowerCase());
function isMe(who) {
  if (!who) return false;
  if (typeof who === 'string') return myEmails().some((e) => who.toLowerCase().includes(e));
  return (cache.me && who.id === cache.me.id) || myEmails().includes((who.uniqueName || '').toLowerCase());
}
const MINE = () => '(' + [...CFG.assignedIdentities.map((i) => `[System.AssignedTo] = '${quote(i)}'`), '[System.AssignedTo] = @Me'].join(' OR ') + ')';
const EVER_ME = () => '(' + [...CFG.assignedIdentities.map((i) => `[System.ChangedBy] EVER '${quote(i)}'`), '[System.ChangedBy] EVER @Me'].join(' OR ') + ')';

async function pool(list, n, fn) {
  const out = new Array(list.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, list.length) }, async () => {
      while (i < list.length) {
        const k = i++;
        out[k] = await fn(list[k]);
      }
    }),
  );
  return out;
}

const sanitize = (h) =>
  String(h || '')
    .replace(/<(script|style|iframe|object|embed)[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/?(script|iframe|object|embed|link|meta)[^>]*>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '');
const proxyUrl = (u) => `/api/azure/file?u=${encodeURIComponent(u)}`;
const proxify = (h) => h.replace(/src=["'](https:\/\/dev\.azure\.com\/[^"']+)["']/gi, (m, u) => `src="${proxyUrl(u.replace(/&amp;/g, '&'))}"`);

/* ---------- core queries ---------- */
async function me() {
  if (!cache.me) {
    const d = await call(`${ORG}/_apis/connectionData`);
    const u = d.authenticatedUser || {};
    cache.me = { id: u.id, name: u.providerDisplayName, email: u.properties?.Account?.$value || '' };
  }
  return cache.me;
}

async function wiql(where, order = '[System.ChangedDate] DESC', top = 400) {
  const query = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND ${where} ORDER BY ${order}`;
  const d = await call(api(PROJ, `wit/wiql?$top=${top}`), { method: 'POST', body: { query } });
  return (d.workItems || []).map((w) => w.id);
}

const FIELDS = [
  'System.Id', 'System.Title', 'System.WorkItemType', 'System.State', 'System.Tags', 'System.AssignedTo',
  'System.IterationPath', 'System.ChangedDate', 'System.ChangedBy', 'System.CreatedDate', 'System.CreatedBy',
];

async function items(ids, extra = []) {
  const out = [];
  for (let i = 0; i < ids.length; i += 200) {
    const d = await call(api(ORG, 'wit/workitemsbatch'), {
      method: 'POST',
      body: { ids: ids.slice(i, i + 200), fields: [...FIELDS, ...extra], errorPolicy: 'omit' },
    });
    out.push(...(d.value || []).filter(Boolean));
  }
  const order = new Map(ids.map((id, i) => [id, i]));
  return out.sort((a, b) => order.get(a.id) - order.get(b.id)).map(simplify);
}

function simplify(w) {
  const f = w.fields;
  return {
    id: w.id,
    title: f['System.Title'],
    type: f['System.WorkItemType'],
    state: f['System.State'],
    tags: tagsOf(f['System.Tags']),
    assignedTo: nameOf(f['System.AssignedTo']),
    assignedRaw: f['System.AssignedTo'],
    iteration: f['System.IterationPath'],
    changed: f['System.ChangedDate'],
    changedBy: nameOf(f['System.ChangedBy']),
    created: f['System.CreatedDate'],
    createdByRaw: f['System.CreatedBy'],
    repro: f['Microsoft.VSTS.TCM.ReproSteps'] || f['System.Description'] || '',
    url: `${PROJ}/_workitems/edit/${w.id}/`,
  };
}
const lite = ({ id, title, type, state, tags, assignedTo, changed, changedBy, url }) => ({ id, title, type, state, tags, assignedTo, changed, changedBy, url });

async function updates(id) {
  const d = await call(api(PROJ, `wit/workItems/${id}/updates?$top=200`));
  return (d.value || []).map((u) => ({
    by: u.revisedBy,
    at: u.fields?.['System.ChangedDate']?.newValue || u.revisedDate,
    rev: u.rev,
    fields: u.fields || {},
  }));
}
const tagAdded = (u, tag) => {
  const t = u.fields['System.Tags'];
  return !!t && hasTag(tagsOf(t.newValue), tag) && !hasTag(tagsOf(t.oldValue), tag);
};

async function sprint() {
  if (cache.sprint && Date.now() - cache.sprintAt < 36e5) return cache.sprint;
  let p = null;
  try {
    const d = await call(api(PROJ, 'work/teamsettings/iterations?$timeframe=current'));
    p = d.value?.[0]?.path || null;
  } catch {
    /* fall back to the latest item's sprint */
  }
  if (!p) {
    const recent = await items(await wiql('[System.ChangedDate] >= @Today - 30', '[System.ChangedDate] DESC', 50));
    p = recent.find((it) => it.iteration && it.iteration !== CFG.project)?.iteration || CFG.project;
  }
  Object.assign(cache, { sprint: p, sprintAt: Date.now() });
  return p;
}

async function team() {
  if (cache.team && Date.now() - cache.teamAt < 6e5) return cache.team;
  await me();
  const list = await items(await wiql("[System.ChangedDate] >= @Today - 90 AND [System.AssignedTo] <> ''", '[System.ChangedDate] DESC', 400));
  const count = new Map();
  for (const it of list) {
    const a = it.assignedRaw;
    if (!a?.uniqueName) continue;
    const c = count.get(a.uniqueName) || { name: a.displayName, uniqueName: a.uniqueName, n: 0 };
    c.n++;
    count.set(a.uniqueName, c);
  }
  const people = [...count.values()].sort((a, b) => b.n - a.n).map(({ name, uniqueName }) => ({ name, uniqueName, me: isMe({ uniqueName }) }));
  Object.assign(cache, { team: people, teamAt: Date.now() });
  return people;
}

/* ---------- attachments ---------- */
async function upload(name, buf) {
  const d = await call(api(PROJ, `wit/attachments?fileName=${encodeURIComponent(name)}`), {
    method: 'POST',
    body: buf,
    type: 'application/octet-stream',
  });
  return d.url;
}
const uploadAll = (files = []) => Promise.all(files.map(async (f) => ({ ...f, url: await upload(f.name, f.buf) })));
const imagesHtml = (files) =>
  files
    .filter((f) => /^image\//.test(f.type))
    .map((f) => `<p><img src="${f.url}" alt="${esc(f.name)}" style="max-width:900px"></p>`)
    .join('');

async function file(u) {
  if (!String(u || '').startsWith(ORG + '/')) throw new AzureError('API', 'כתובת קובץ לא חוקית');
  const res = await call(u, { raw: true });
  return { type: res.type || 'application/octet-stream', buf: res.buf };
}

/* ---------- open a bug ---------- */
const lines = (s) => String(s || '').split(/\r?\n/).map((l) => l.replace(/^\s*(\d+[.)]|[-*•])\s*/, '').trim()).filter(Boolean);
const ol = (arr) => (arr.length ? `<ol>${arr.map((l) => `<li>${esc(l)}</li>`).join('')}</ol>` : '');

function reproHtml(b, files) {
  const envLabel = CFG.envs[b.env]?.label || b.env;
  const devUrl = CFG.envs.dev[b.area] || CFG.envs.dev.site;
  const prodUrl = CFG.envs.prod[b.area] || CFG.envs.prod.site;
  const verify = [
    `ב-DEV: להיכנס ל-${devUrl}`,
    'לחזור על צעדי השחזור',
    b.expected ? `לוודא: ${b.expected}` : 'לוודא שהבעיה תוקנה',
    `אחרי העלאה לייצור: לחזור על הבדיקה ב-${prodUrl}`,
  ];
  return `<div dir="rtl" style="direction:rtl;text-align:right">
<p><b>סביבה:</b> ${esc(envLabel)} · ${esc(b.areaLabel || '')}</p>
${b.url ? `<p><b>כתובת:</b> <a href="${esc(b.url)}">${esc(b.url)}</a></p>` : ''}
<p><b>צעדים לשחזור:</b></p>${ol(lines(b.steps))}
<p><b>תוצאה בפועל:</b> ${escBr(b.actual)}</p>
<p><b>תוצאה צפויה:</b> ${escBr(b.expected)}</p>
${b.error ? `<p><b>שגיאה מהבדיקה האוטומטית:</b></p><pre dir="ltr" style="direction:ltr;text-align:left;white-space:pre-wrap">${esc(b.error)}</pre>` : ''}
<p><b>שלבי אימות אחרי התיקון:</b></p>${ol(verify)}
${imagesHtml(files)}</div>`;
}

async function createBug(b) {
  await me();
  const files = await uploadAll(b.files);
  const fields = {
    'System.Title': b.title,
    'Microsoft.VSTS.TCM.ReproSteps': reproHtml(b, files),
    'Microsoft.VSTS.TCM.SystemInfo': [CFG.envs[b.env]?.label, b.areaLabel, b.url, 'Chrome'].filter(Boolean).join(' · '),
    // The sprint chosen in the form (a path of this project), else the current one.
    'System.IterationPath': typeof b.iteration === 'string' && b.iteration.trim() ? b.iteration.trim() : await sprint(),
    'System.AssignedTo': b.assignee || undefined,
    'Microsoft.VSTS.Common.Priority': b.priority ? Number(b.priority) : undefined,
    'Microsoft.VSTS.Common.Severity': b.severity || undefined,
    'System.Tags': b.tags || undefined,
  };
  // Fields that may not exist in every process template – dropped and retried if Azure rejects them.
  const optional = ['Microsoft.VSTS.Common.Severity', 'Microsoft.VSTS.Common.Priority', 'Microsoft.VSTS.TCM.SystemInfo', 'System.IterationPath'];
  for (;;) {
    const ops = Object.entries(fields)
      .filter(([, v]) => v !== undefined && v !== '')
      .map(([k, v]) => ({ op: 'add', path: `/fields/${k}`, value: v }));
    files.forEach((f) => ops.push({ op: 'add', path: '/relations/-', value: { rel: 'AttachedFile', url: f.url, attributes: { comment: f.name } } }));
    // A bug found while checking a task is linked to that task ("Related").
    if (/^\d{1,7}$/.test(String(b.related || ''))) ops.push({ op: 'add', path: '/relations/-', value: { rel: 'System.LinkTypes.Related', url: `${ORG}/_apis/wit/workItems/${b.related}`, attributes: { comment: 'נמצא בבדיקת המשימה' } } });
    try {
      const w = await call(api(PROJ, 'wit/workitems/$Bug'), { method: 'POST', body: ops, type: PATCH_TYPE });
      return { id: w.id, url: `${PROJ}/_workitems/edit/${w.id}/` };
    } catch (e) {
      const bad = optional.find((k) => fields[k] !== undefined && (e.message.includes(k) || e.message.includes(k.split('.').pop())));
      if (!bad) throw e;
      delete fields[bad];
    }
  }
}

/* ---------- check a bug ---------- */
async function getItem(id) {
  await me();
  const w = await call(api(PROJ, `wit/workitems/${Number(id)}?$expand=relations`));
  const f = w.fields;
  const [comments, ups] = await Promise.all([
    call(api(PROJ, `wit/workItems/${w.id}/comments?$top=10&order=desc`, '7.0-preview.3')).catch(() => ({ comments: [] })),
    updates(w.id).catch(() => []),
  ]);
  // Who should get it back if it fails: whoever last assigned it to me, else the last non-me assignee.
  let returnTo = null;
  for (const u of ups) {
    const a = u.fields['System.AssignedTo'];
    if (!a) continue;
    if (isMe(a.newValue) && u.by && !isMe(u.by)) returnTo = { name: nameOf(u.by), uniqueName: u.by.uniqueName, at: u.at };
    else if (a.newValue && !isMe(a.newValue)) returnTo = { name: nameOf(a.newValue), uniqueName: a.newValue.uniqueName, at: u.at };
  }
  const files = (w.relations || [])
    .filter((r) => r.rel === 'AttachedFile')
    .map((r) => ({ name: r.attributes?.name || 'file', url: r.url }))
    .map((x) => ({ ...x, proxy: proxyUrl(x.url), image: /\.(png|jpe?g|gif|webp|bmp)$/i.test(x.name) }));
  return {
    id: w.id,
    title: f['System.Title'],
    type: f['System.WorkItemType'],
    state: f['System.State'],
    tags: tagsOf(f['System.Tags']),
    assignedTo: nameOf(f['System.AssignedTo']),
    assignedUnique: f['System.AssignedTo']?.uniqueName || '',
    priority: f['Microsoft.VSTS.Common.Priority'] ?? '',
    severity: f['Microsoft.VSTS.Common.Severity'] ?? '',
    createdBy: nameOf(f['System.CreatedBy']),
    created: f['System.CreatedDate'],
    changed: f['System.ChangedDate'],
    iteration: f['System.IterationPath'],
    url: `${PROJ}/_workitems/edit/${w.id}/`,
    html: proxify(sanitize(f['Microsoft.VSTS.TCM.ReproSteps'] || f['System.Description'] || '')),
    accept: proxify(sanitize(f['Microsoft.VSTS.Common.AcceptanceCriteria'] || '')),
    files,
    // Links of the item other than files: code changes (pull requests, commits, branches) and web links.
    // The developer's QA handoff (from the /qa-handoff command), the newest one.
    handoff: require('./handoff').latest(comments.comments || []),
    links: (w.relations || []).filter((r) => r.rel !== 'AttachedFile').map((r) => ({ rel: r.rel, name: r.attributes?.name || '', url: r.url, comment: r.attributes?.comment || '' })),
    comments: (comments.comments || []).map((c) => ({ by: nameOf(c.createdBy), at: c.createdDate, html: proxify(sanitize(c.text)) })),
    returnTo,
  };
}

async function setState(id, states) {
  for (const s of states) {
    try {
      return await call(api(PROJ, `wit/workitems/${id}`), { method: 'PATCH', body: [{ op: 'add', path: '/fields/System.State', value: s }], type: PATCH_TYPE });
    } catch (e) {
      if (s === states[states.length - 1]) throw e;
    }
  }
}

async function verify(id, v) {
  await me();
  id = Number(id);
  const files = await uploadAll(v.files);
  const envLabel = CFG.envs[v.env]?.label || v.env;
  const pass = v.result === 'pass';
  const head = pass ? `✅ נבדק ב-${envLabel} – תקין` : `❌ נבדק ב-${envLabel} – לא תקין`;
  const text = `<div dir="rtl" style="direction:rtl;text-align:right"><p><b>${head}</b></p>${v.note ? `<p>${escBr(v.note)}</p>` : ''}${imagesHtml(files)}</div>`;
  await call(api(PROJ, `wit/workItems/${id}/comments`, '7.0-preview.3'), { method: 'POST', body: { text } });
  const done = [`נוספה הערה: "${head}"`];

  const ops = [];
  if (pass && v.env === 'dev') {
    const w = await call(api(PROJ, `wit/workitems/${id}?fields=System.Tags`));
    const tags = tagsOf(w.fields['System.Tags']);
    if (!hasTag(tags, CFG.tags.devOk)) {
      ops.push({ op: 'add', path: '/fields/System.Tags', value: [...tags, CFG.tags.devOk].join('; ') });
      done.push(`נוספה התגית "${CFG.tags.devOk}"`);
    }
  }
  if (v.assignTo) {
    ops.push({ op: 'add', path: '/fields/System.AssignedTo', value: v.assignTo });
    done.push(`הועבר אל ${v.assignToName || v.assignTo}`);
  }
  if (ops.length) await call(api(PROJ, `wit/workitems/${id}`), { method: 'PATCH', body: ops, type: PATCH_TYPE });
  if (pass && v.env === 'prod' && v.close) {
    await setState(id, DONE_STATES);
    done.push('המשימה נסגרה');
  }
  return { done };
}

/* ---------- create a task (from a personal note in "My tasks") ---------- */
async function createTask(t) {
  await me();
  const ops = [
    { op: 'add', path: '/fields/System.Title', value: t.title },
    { op: 'add', path: '/fields/System.AssignedTo', value: CFG.assignedIdentities[0] },
    { op: 'add', path: '/fields/System.IterationPath', value: await sprint() },
  ];
  if (t.tags) ops.push({ op: 'add', path: '/fields/System.Tags', value: t.tags });
  const w = await call(api(PROJ, 'wit/workitems/$Task'), { method: 'POST', body: ops, type: PATCH_TYPE });
  return { id: w.id, url: `${PROJ}/_workitems/edit/${w.id}/` };
}

/* ---------- edit a work item ---------- */
async function editMeta(type) {
  const [states, iterations, people] = await Promise.all([
    call(api(PROJ, `wit/workitemtypes/${encodeURIComponent(type)}/states`)).then((d) => (d.value || []).map((s) => s.name).filter((n) => n !== 'Removed')).catch(() => []),
    call(api(PROJ, 'work/teamsettings/iterations'))
      .then((d) => (d.value || []).map((i) => ({ path: i.path, name: i.name, start: i.attributes?.startDate || '', current: i.attributes?.timeFrame === 'current' })))
      .catch(() => []),
    team(),
  ]);
  iterations.sort((a, b) => String(a.start).localeCompare(String(b.start)));
  return { states, iterations: iterations.slice(-12), team: people };
}

// Applies only the fields that changed; text is appended to the description, never replacing what is there.
async function editItem(id, c) {
  await me();
  id = Number(id);
  const files = await uploadAll(c.files);
  const map = {
    title: 'System.Title',
    state: 'System.State',
    assignTo: 'System.AssignedTo',
    iteration: 'System.IterationPath',
    priority: 'Microsoft.VSTS.Common.Priority',
    severity: 'Microsoft.VSTS.Common.Severity',
    tags: 'System.Tags',
  };
  const ops = [];
  for (const [k, field] of Object.entries(map)) {
    if (c.changes?.[k] === undefined) continue;
    ops.push({ op: 'add', path: `/fields/${field}`, value: k === 'priority' ? Number(c.changes[k]) : c.changes[k] });
  }
  if (c.repro) {
    // The description is written again from the fields, like a new bug. Images that were in the old description
    // are kept at the end, and Azure keeps the previous version in the item's history.
    const w = await call(api(PROJ, `wit/workitems/${id}?fields=System.WorkItemType,Microsoft.VSTS.TCM.ReproSteps,System.Description`));
    const field = w.fields['System.WorkItemType'] === 'Bug' ? 'Microsoft.VSTS.TCM.ReproSteps' : 'System.Description';
    const oldImages = (String(w.fields[field] || '').match(/<img\b[^>]*>/gi) || []).map((img) => `<p>${img}</p>`).join('');
    const r = { ...c.repro, areaLabel: CFG.areas[c.repro.area] || c.repro.area };
    ops.push({ op: 'add', path: `/fields/${field}`, value: reproHtml(r, []).replace(/<\/div>$/, `${oldImages}</div>`) });
    if (field === 'Microsoft.VSTS.TCM.ReproSteps') {
      ops.push({ op: 'add', path: '/fields/Microsoft.VSTS.TCM.SystemInfo', value: [CFG.envs[r.env]?.label, r.areaLabel, r.url, 'Chrome'].filter(Boolean).join(' · ') });
    }
  } else if (c.appendText?.trim()) {
    const w = await call(api(PROJ, `wit/workitems/${id}?fields=System.WorkItemType,Microsoft.VSTS.TCM.ReproSteps,System.Description`));
    const field = w.fields['System.WorkItemType'] === 'Bug' ? 'Microsoft.VSTS.TCM.ReproSteps' : 'System.Description';
    const date = new Date().toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' });
    const added = `<div dir="rtl" style="direction:rtl;text-align:right"><p><b>עדכון ${date}:</b></p><p>${escBr(c.appendText.trim())}</p></div>`;
    ops.push({ op: 'add', path: `/fields/${field}`, value: (w.fields[field] || '') + added });
  }
  const done = [];
  if (ops.length) {
    await call(api(PROJ, `wit/workitems/${id}`), { method: 'PATCH', body: ops, type: PATCH_TYPE });
    done.push(`${ops.length} שדות עודכנו`);
  }
  if (c.comment?.trim() || files.length) {
    const text = `<div dir="rtl" style="direction:rtl;text-align:right">${c.comment?.trim() ? `<p>${escBr(c.comment.trim())}</p>` : ''}${imagesHtml(files)}</div>`;
    await call(api(PROJ, `wit/workItems/${id}/comments`, '7.0-preview.3'), { method: 'POST', body: { text } });
    done.push(files.length ? `נוספה הערה עם ${files.length} צילומי מסך` : 'נוספה הערה');
  }
  return { done };
}

/* ---------- my tasks ---------- */
// Already OK in DEV and waiting for the release, even without the tag: a date tag (the release day, e.g. "8.11"
// or "14.9.26"), or a title that says so ("מוכן לפרוד", "לעלות לפרוד", "תקין בדב").
const DATE_TAG = /^\d{1,2}\.\d{1,2}(\.\d{2,4})?$/;
const READY_TITLE = /תקין\s*ב-?\s*(דב|dev)|(מוכן|לעלות|עולה)\s*ל?-?\s*(פרוד|prod|ייצור|יצור)|ready\s*(for|to)?\s*prod/i;
function looksDevOk(it) {
  // Also tags that the user said mean "OK in DEV" (tags.devOkAlso in azure-config.json, e.g. "שפות").
  const also = CFG.tags.devOkAlso || [];
  return hasTag(it.tags, CFG.tags.devOk) || also.some((t) => hasTag(it.tags, t)) || it.tags.some((t) => DATE_TAG.test(String(t).trim())) || READY_TITLE.test(it.title || '');
}

function autoGroup(it) {
  if (hasTag(it.tags, CFG.tags.prod)) return 'prod';
  if (looksDevOk(it)) return 'devOk';
  // To check in DEV: no tag at all, or the tag "dev". My tasks with other tags only go to "other".
  // ("stale" is the tasks waiting on the developers, see waitingOnOthers.)
  if (!it.tags.length || hasTag(it.tags, 'dev')) return 'dev';
  return 'other';
}

// board: the user's own organising – { overrides: { id: group }, manual: [{ azureId } | { key, title }] with a group }.
async function myTasks(board = {}) {
  await me();
  const overrides = board.overrides || {};
  const manual = board.manual || [];
  const list = await items(await wiql(`${MINE()} AND [System.State] NOT IN ('Removed', 'Closed', 'Done')`));
  const mine = new Set(list.map((it) => it.id));
  const extraIds = [...new Set(manual.filter((m) => m.azureId && !mine.has(m.azureId)).map((m) => m.azureId))];
  const extra = extraIds.length ? await items(extraIds) : [];
  const g = { prod: [], dev: [], devOk: [], stale: [], other: [] };
  const place = (it, group) => (g[group] || g.dev).push(it);
  for (const it of list.map(lite)) {
    const auto = autoGroup(it);
    const ov = overrides[it.id];
    place({ ...it, auto, moved: !!ov && ov !== auto }, ov || auto);
  }
  for (const it of extra.map(lite)) {
    const m = manual.find((x) => x.azureId === it.id);
    place({ ...it, manual: true }, overrides[it.id] || m.group);
  }
  for (const m of manual.filter((x) => !x.azureId)) {
    place({ id: m.key, title: m.title, type: 'משימה אישית', state: '', tags: [], changed: m.at, changedBy: '', url: '', personal: true, manual: true }, overrides[m.key] || m.group);
  }
  // Waiting on the developers: tasks I opened or passed on, now assigned to someone else, with no update for over 2 days.
  const shown = new Set(Object.values(g).flat().map((it) => String(it.id)));
  for (const it of await waitingOnOthers()) if (!shown.has(String(it.id))) g.stale.push({ ...it, waiting: true });
  return g;
}

async function waitingOnOthers(days = 2) {
  const ids = CFG.assignedIdentities;
  const notMine = [...ids.map((i) => `[System.AssignedTo] <> '${quote(i)}'`), '[System.AssignedTo] <> @Me', "[System.AssignedTo] <> ''"].join(' AND ');
  const byMe = '(' + [
    ...ids.map((i) => `[System.CreatedBy] = '${quote(i)}'`), '[System.CreatedBy] = @Me',
    ...ids.map((i) => `[System.AssignedTo] EVER '${quote(i)}'`), '[System.AssignedTo] EVER @Me',
  ].join(' OR ') + ')';
  const list = await items(await wiql(`[System.State] NOT IN ('Removed', 'Closed', 'Done') AND ${notMine} AND ${byMe} AND [System.ChangedDate] < @Today - ${days}`, '[System.ChangedDate] ASC', 200));
  // Work days only (Friday and Saturday are not counted), so a weekend alone never makes a task "waiting".
  const workDaysSince = (d) => {
    let n = 0;
    for (const day = new Date(d); ; ) {
      day.setDate(day.getDate() + 1);
      if (day > new Date()) return n;
      if (day.getDay() !== 5 && day.getDay() !== 6) n++;
    }
  };
  // Tasks already OK in DEV are only waiting for the release, not for a developer.
  return list.filter((it) => !looksDevOk(it) && workDaysSince(it.changed) > days).map((it) => ({ ...lite(it), assignedUnique: it.assignedRaw?.uniqueName || '' }));
}

/* ---------- open items with a tag, in any sprint and of anyone (e.g. "תקין ב DEV") ---------- */
async function tagged(tag, top = 200) {
  await me();
  return (await items(await wiql(`[System.Tags] CONTAINS '${quote(tag)}' AND [System.State] NOT IN ('Removed', 'Closed', 'Done')`, '[System.ChangedDate] DESC', top)))
    .filter((it) => hasTag(it.tags, tag))
    .map(lite);
}

/** The open items assigned to me (any sprint), with their tags. */
async function mineOpen() {
  await me();
  return (await items(await wiql(`${MINE()} AND [System.State] NOT IN ('Removed', 'Closed', 'Done')`))).map(lite);
}

/** All the tags of the project, to choose from. */
async function allTags() {
  await me();
  const d = await call(api(PROJ, 'wit/tags', '7.0-preview.1'));
  return (d.value || []).map((t) => t.name).filter(Boolean).sort((a, b) => a.localeCompare(b, 'he'));
}

/* ---------- open bugs that look like a text (before opening a new one) ---------- */
const SIMILAR_STOP = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'not', 'are', 'של', 'את', 'על', 'עם', 'לא', 'זה', 'גם', 'אין', 'יש', 'כל', 'אחרי', 'לפני', 'בדף', 'דף', 'בדיקה', 'נכשלה', 'עובד', 'מופיע']);
async function findSimilar(text, top = 3) {
  await me();
  const words = [...new Set(String(text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3 && !SIMILAR_STOP.has(w)))].slice(0, 6);
  if (!words.length) return [];
  const where = `[System.WorkItemType] = 'Bug' AND [System.State] NOT IN ('Closed', 'Done', 'Removed') AND (${words.map((w) => `[System.Title] CONTAINS '${quote(w)}'`).join(' OR ')})`;
  const list = await items(await wiql(where, '[System.ChangedDate] DESC', 60));
  const need = Math.min(2, words.length);
  return list
    .map((it) => ({ it, score: words.filter((w) => it.title.toLowerCase().includes(w)).length }))
    .filter((x) => x.score >= need)
    .sort((a, b) => b.score - a.score)
    .slice(0, top)
    .map(({ it }) => ({ id: it.id, title: it.title, state: it.state, assignedTo: it.assignedTo, url: it.url }));
}

/* ---------- team status (current sprint) ---------- */
async function teamStatus() {
  await me();
  const sp = await sprint();
  const list = await items(await wiql(`[System.IterationPath] UNDER '${quote(sp)}' AND [System.State] NOT IN ('Removed', 'Closed', 'Done')`, '[System.ChangedDate] DESC', 600));
  const ready = [], hcn = [], working = {}, notStarted = {};
  let total = 0;
  for (const it of list) {
    const who = (it.assignedRaw?.uniqueName || '').toLowerCase();
    if (CFG.excludeAssignees.some((x) => who.includes(x)) || hasTag(it.tags, CFG.tags.prod)) continue;
    total++;
    const l = lite(it);
    if (/hcn/i.test(it.title)) hcn.push(l);
    else if (hasTag(it.tags, CFG.tags.devOk)) ready.push(l);
    else {
      const name = isMe(it.assignedRaw) ? 'בבדיקה אצלי' : it.assignedTo || 'לא משויכות';
      const bucket = NOT_STARTED.includes(it.state) ? notStarted : working;
      (bucket[name] ||= []).push(l);
    }
  }
  return { sprint: sp, total, ready, hcn, working, notStarted };
}

/* ---------- activity (daily / monthly) ---------- */
async function myActivity(sinceYmd) {
  await me();
  const ids = await wiql(`[System.ChangedDate] >= @Today - ${daysSince(sinceYmd) + 1} AND ${EVER_ME()}`, '[System.ChangedDate] DESC', 1000);
  const list = await items(ids);
  const ups = await pool(list, 8, (it) => updates(it.id).catch(() => []));
  return list.map((it, i) => ({ it, ups: ups[i] }));
}

function changeNotes(ups) {
  const out = new Set();
  for (const u of ups) {
    const f = u.fields;
    const a = f['System.AssignedTo'];
    if (a?.newValue && !isMe(a.newValue)) out.add(`הועבר לטיפול של ${nameOf(a.newValue)}`);
    if (tagAdded(u, CFG.tags.devOk)) out.add('נבדק ב-DEV – תקין');
    if (f['System.State']?.oldValue) out.add(`סטטוס: ${f['System.State'].oldValue} ← ${f['System.State'].newValue}`);
    if (f['System.History']) out.add('נוספה הערה');
  }
  return [...out];
}

async function daily(date) {
  date = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : ilDate(Date.now());
  const created = [], prod = [], other = [];
  for (const { it, ups } of await myActivity(date)) {
    const today = ups.filter((u) => ilDate(u.at) === date);
    const mine = today.filter((u) => isMe(u.by));
    const l = lite(it);
    if (isMe(it.createdByRaw) && ilDate(it.created) === date) created.push({ ...l, desc: describe(it.repro) });
    else if (today.some((u) => tagAdded(u, CFG.tags.prod)) || mine.some((u) => DONE_STATES.includes(u.fields['System.State']?.newValue))) prod.push(l);
    else {
      const notes = changeNotes(mine);
      if (notes.length) other.push({ ...l, notes });
    }
  }
  const waiting = (
    await items(await wiql(`[System.State] = 'Active' AND [System.Tags] CONTAINS '${quote(CFG.tags.devOk)}' AND [System.Tags] NOT CONTAINS '${quote(CFG.tags.prod)}'`))
  ).map(lite);
  return { date, created, prod, other, waiting };
}

async function monthly(month) {
  month = /^\d{4}-\d{2}$/.test(month || '') ? month : ilDate(Date.now()).slice(0, 7);
  const inMonth = (d) => ilDate(d).startsWith(month);
  const opened = new Map(), devOk = new Map(), closed = new Map(), moved = new Map();
  const perDev = {};
  const weeks = [0, 0, 0, 0, 0];
  const dev = (name) => (perDev[name] ||= { name, opened: 0, moved: 0 });

  for (const { it, ups } of await myActivity(month + '-01')) {
    const l = lite(it);
    if (isMe(it.createdByRaw) && inMonth(it.created)) {
      opened.set(it.id, l);
      if (it.assignedTo && !isMe(it.assignedRaw)) dev(it.assignedTo).opened++;
      weeks[Math.min(4, Math.floor((Number(ilDate(it.created).slice(8, 10)) - 1) / 7))]++;
    }
    for (const u of ups) {
      if (!inMonth(u.at) || !isMe(u.by) || u.rev === 1) continue;
      if (tagAdded(u, CFG.tags.devOk)) devOk.set(it.id, l);
      if (DONE_STATES.includes(u.fields['System.State']?.newValue)) closed.set(it.id, l);
      const a = u.fields['System.AssignedTo'];
      if (a?.newValue && !isMe(a.newValue) && isMe(a.oldValue)) {
        moved.set(it.id, { ...l, to: nameOf(a.newValue) });
        dev(nameOf(a.newValue)).moved++;
      }
    }
  }
  const openedList = [...opened.values()];
  return {
    month,
    opened: openedList,
    bugs: openedList.filter((x) => x.type === 'Bug').length,
    devOk: [...devOk.values()],
    closed: [...closed.values()],
    moved: [...moved.values()],
    perDev: Object.values(perDev).sort((a, b) => b.opened + b.moved - (a.opened + a.moved)),
    weeks,
  };
}

/**
 * My activity for the overview: items I opened, and items I opened or that are assigned to me which were closed,
 * today, this week (from Sunday) and this month (from the 1st).
 */
async function activity() {
  const ids = CFG.assignedIdentities || [];
  const byMe = '(' + [...ids.map((i) => `[System.CreatedBy] = '${quote(i)}'`), '[System.CreatedBy] = @Me'].join(' OR ') + ')';
  const now = new Date();
  const periods = { day: 0, week: now.getDay(), month: now.getDate() - 1 };
  const done = DONE_STATES.map((s) => `'${s}'`).join(', ');
  const out = {};
  for (const [k, d] of Object.entries(periods)) {
    const [opened, closed] = await Promise.all([
      wiql(`${byMe} AND [System.CreatedDate] >= @Today - ${d}`, undefined, 1000),
      wiql(`(${byMe} OR ${MINE()}) AND [System.State] IN (${done}) AND [Microsoft.VSTS.Common.StateChangeDate] >= @Today - ${d}`, undefined, 1000),
    ]);
    out[k] = { opened: opened.length, closed: closed.length };
  }
  return out;
}

module.exports = {
  activity,
  CFG, AzureError, ilDate, workspaces, setWorkspace, addWorkspace,
  saveToken, dropToken, clearToken, login, closeWorker, me, sprint, team, file,
  createBug, createTask, getItem, findSimilar, tagged, allTags, mineOpen, looksDevOk, waitingOnOthers, verify, editMeta, editItem, myTasks, teamStatus, daily, monthly,
};
