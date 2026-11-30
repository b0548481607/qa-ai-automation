/**
 * Turns a few words into a full bug, a test plan or a test, with Claude when one is available:
 *   1. the Claude API, with the company's key (ANTHROPIC_API_KEY, or saved in .auth/anthropic.json from the settings tab);
 *   2. Claude Code installed and logged in on the computer that runs this server (`claude -p`);
 *   3. otherwise, or when Claude failed: word rules without AI (runner/rules.js).
 * It only writes text: opening the bug or starting the run stays a click in the UI.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { Anthropic } = require('@anthropic-ai/sdk');
const rules = require('./rules');

class AiError extends Error {}

const KEY_FILE = path.join(__dirname, '..', '.auth', 'anthropic.json');
const API_MODEL = process.env.QA_API_MODEL || 'claude-opus-5-5';
const LOCAL_MODEL = process.env.QA_AI_MODEL || 'sonnet';
// QA_AI_MODE=api|local|rules forces one way; the default tries them in order.
const FORCED = process.env.QA_AI_MODE || '';

function apiKey() {
  if (process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY;
  try {
    return JSON.parse(fs.readFileSync(KEY_FILE, 'utf-8')).apiKey || '';
  } catch {
    return '';
  }
}

/** Saves (or removes, with an empty key) the API key in .auth/ (ignored by git). It is never sent back to the browser. */
function saveKey(key) {
  if (!key) return fs.rmSync(KEY_FILE, { force: true });
  fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
  fs.writeFileSync(KEY_FILE, JSON.stringify({ apiKey: String(key).trim() }, null, 2));
}

let localOk = null;
function localAvailable() {
  if (localOk === null) localOk = spawnSync('claude', ['--version'], { shell: true, timeout: 15_000 }).status === 0;
  return localOk;
}

/** Which way the helpers work right now (shown in the UI). */
function status() {
  const mode = FORCED || (apiKey() ? 'api' : localAvailable() ? 'local' : 'rules');
  return { mode, model: mode === 'api' ? API_MODEL : mode === 'local' ? `Claude Code (${LOCAL_MODEL})` : null, hasKey: !!apiKey(), local: localAvailable() };
}

// Screenshots from the browser (data URLs) and from disk (recordings), as images for Claude.
function images(files = [], paths = []) {
  const fromBrowser = files
    .map((f) => String(f?.data || '').match(/^data:(image\/(?:png|jpeg|gif|webp));base64,(.*)$/))
    .filter(Boolean)
    .map(([, type, data]) => ({ type, data }));
  const fromDisk = paths
    .filter((f) => fs.existsSync(f))
    .map((f) => ({ type: /\.jpe?g$/i.test(f) ? 'image/jpeg' : 'image/png', data: fs.readFileSync(f).toString('base64') }));
  return [...fromBrowser, ...fromDisk].slice(0, 6);
}

const parseJson = (text) => JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));

async function askApi(prompt, imgs) {
  const client = new Anthropic({ apiKey: apiKey() });
  let r;
  try {
    r = await client.beta.messages.create({
      model: API_MODEL,
      max_tokens: 16000,
      output_config: { effort: 'medium' },
      // On a policy decline the API retries on a fitting model inside the same call.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      messages: [{ role: 'user', content: [...imgs.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.type, data: i.data } })), { type: 'text', text: prompt }] }],
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new AiError('מפתח ה-API של Claude לא תקין. מעדכנים אותו בלשונית הגדרות.');
    if (e instanceof Anthropic.RateLimitError) throw new AiError('Claude עמוס כרגע (יותר מדי בקשות). נסי שוב בעוד דקה.');
    if (e instanceof Anthropic.APIConnectionError) throw new AiError('אין חיבור ל-Claude API (רשת, חומת אש או תעודת אבטחה של הסינון במחשב).');
    if (e instanceof Anthropic.APIError) throw new AiError(`Claude API החזיר שגיאה ${e.status}: ${String(e.message).slice(0, 160)}`);
    throw new AiError(`אין חיבור ל-Claude API: ${String(e.message).slice(0, 160)}`);
  }
  if (r.stop_reason === 'refusal') throw new AiError('Claude סירב לבקשה הזו.');
  return parseJson(r.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'));
}

function askLocal(prompt, imgs, timeout = 180_000) {
  // A folder outside the project, so Claude does not load the project's instructions and answers fast.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-ai-'));
  const files = imgs.map((img, i) => {
    const file = path.join(dir, `shot-${i + 1}.${img.type === 'image/jpeg' ? 'jpg' : img.type.split('/')[1]}`);
    fs.writeFileSync(file, Buffer.from(img.data, 'base64'));
    return file;
  });
  const full = files.length ? `${prompt}\n\nצילומי מסך (לקרוא כל אחד עם הכלי Read):\n${files.join('\n')}` : prompt;
  return new Promise((resolve, reject) => {
    const p = spawn('claude', ['-p', '--output-format', 'json', '--model', LOCAL_MODEL, '--allowedTools', 'Read'], { cwd: dir, shell: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => p.kill(), timeout);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', () => reject(new AiError('לא הצלחתי להפעיל את Claude Code במחשב.')));
    p.on('close', () => {
      clearTimeout(timer);
      fs.rmSync(dir, { recursive: true, force: true });
      try {
        const r = JSON.parse(out);
        if (r.is_error) throw new AiError(`Claude Code החזיר שגיאה: ${String(r.result || '').slice(0, 200)}`);
        resolve(parseJson(String(r.result || '')));
      } catch (e) {
        reject(e instanceof AiError ? e : new AiError(`לא קיבלתי תשובה מסודרת מ-Claude Code.${err ? ` (${err.slice(0, 160)})` : ''}`));
      }
    });
    p.stdin.end(full);
  });
}

/**
 * Asks Claude the first way that is available; when it fails (or none is), the word rules answer instead.
 * The answer says how it was made (`via`) and, after a failure, why Claude was not used (`warning`).
 */
async function ask(prompt, { files = [], paths = [], timeout } = {}, fallback) {
  const s = status();
  const imgs = s.mode === 'rules' ? [] : images(files, paths);
  let warning = '';
  const ways = s.mode === 'rules' ? [] : s.mode === 'api' && !FORCED && s.local ? ['api', 'local'] : [s.mode];
  for (const mode of ways) {
    try {
      const data = mode === 'api' ? await askApi(prompt, imgs) : await askLocal(prompt, imgs, timeout);
      return { ...data, via: mode };
    } catch (e) {
      warning = e.message;
    }
  }
  return { ...fallback(), via: 'rules', warning };
}

/** A full bug (title, steps, actual, expected…) from a few words and/or screenshots. */
async function bugDraft({ text = '', env = 'dev', files = [], paths = [], recording = null, areas = {}, urls = {}, pages = [] }) {
  if (!String(text).trim() && !files.length && !recording) throw new AiError('צריך לכתוב כמה מילים או להוסיף צילום מסך');
  // A recorded check: its steps (as code), the pages it went through, and what failed on the way.
  const rec = recording
    ? `\nהבודקת הקליטה את הבדיקה. הצעדים שהיא עשתה (קוד Playwright, לתרגם לצעדים בעברית פשוטה, בלי קוד):\n${String(recording.code || '').slice(0, 6000)}\nכתובת ההתחלה: ${recording.url}\nהכתובת האחרונה: ${recording.lastUrl}\nמה צולם בדרך: ${JSON.stringify((recording.shots || []).map((s) => s.why))}\nבקשות שנכשלו: ${JSON.stringify(recording.failed || [])}\nשגיאות בקונסול: ${JSON.stringify(recording.consoleErrors || [])}\nצילומי המסך המצורפים הם האחרונים מההקלטה.\n`
    : '';
  return ask(`את/ה בודק/ת QA בכיר/ה. צריך לנסח באג מסודר בעברית פשוטה ל-Azure DevOps, לפי מה שהבודקת כתבה ולפי צילומי המסך.
המוצר: אפליקציית ווב שנבדקת (אתר ודשבורד ניהול), לפי האזורים והכתובות שלמטה.
מה שהבודקת כתבה: """${String(text).slice(0, 3000)}"""${rec}
הסביבה: ${env === 'prod' ? 'ייצור' : 'DEV'}
אזורים אפשריים (מפתח: שם): ${JSON.stringify(areas)}
כתובות הבסיס של הסביבה: ${JSON.stringify(urls)}
כללים:
- לא להמציא פרטים שלא כתובים ולא נראים בצילום. אם משהו לא ידוע, לכתוב צעד כללי.
- כתובת העמוד: אם רואים אותה בצילום או בטקסט, להשתמש בה. אחרת כתובת הבסיס של האזור.
- severity אחד מ: "1 - Critical", "2 - High", "3 - Medium", "4 - Low". priority: 1 עד 4.
להחזיר רק JSON, בלי שום טקסט נוסף:
{"title":"כותרת קצרה וברורה","area":"site|dashboard|backoffice","url":"https://...","steps":["צעד 1","צעד 2"],"actual":"מה קרה","expected":"מה היה צריך לקרות","severity":"3 - Medium","priority":2}`, { files, paths }, () => rules.bugDraft({ text, env, recording, urls }));
}

/** What to run (from the run screen's own choices) and what to look at closely, from free words. */
async function runPlan({ text = '', env = 'dev', options = {} }) {
  if (!String(text).trim()) throw new AiError('צריך לכתוב מה לבדוק');
  const plan = await ask(`את/ה בודק/ת QA בכיר/ה. הבודקת כתבה מה היא רוצה שייבדק היום ומה השתנה באתר. צריך לתרגם את זה לבחירות של מסך הבדיקות האוטומטיות, ולנקודות שצריך לשים לב אליהן.
מה שהבודקת כתבה: """${String(text).slice(0, 4000)}"""
הסביבה שנבחרה כרגע: ${env}
האפשרויות במסך (רק מהן אפשר לבחור): ${JSON.stringify(options)}
כללים:
- env: "dev" או "prod". אם לא נאמר, להשאיר את הסביבה שנבחרה כרגע.
- site: אזורי בדיקה (תגיות) מתוך siteTabs. dashPages: תמיד [].
- langs: קודים מתוך languages, או [] לשפת ברירת המחדל של האתר. currency: קוד מתוך currencies, או null לברירת המחדל.
- focus: לכל שינוי שצריך לשים לב אליו, בדיקה של דף אחד: כתובת מלאה (לפי siteUrl / dashboardUrl), טקסטים שצריכים להופיע (expectText), טקסטים שאסור שיופיעו (absentText), noHebrew אם הדף צריך להיות בלי עברית, ו-manual לדברים שרק עין אנושית יכולה לבדוק. רק טקסטים שהבודקת ציינה או שברור שיופיעו. אם אין שינוי מסוים, focus ריק.
- summary: משפט או שניים בעברית פשוטה: מה ירוץ ולמה.
- task: מספר משימה ב-Azure אם נכתב (למשל "#1234" או "משימה 1234"), אחרת null.
להחזיר רק JSON, בלי שום טקסט נוסף:
{"env":"dev","site":["home"],"dashPages":[],"langs":[],"currency":null,"focus":[{"title":"מה בודקים","url":"https://...","expectText":[],"absentText":[],"noHebrew":false,"manual":[]}],"summary":"...","task":null}`, {}, () => rules.runPlan({ text, env, options }));
  // A task number written in the text ("#1234", "משימה 1234") is kept even when Claude did not return it.
  return { ...plan, task: String(plan.task || rules.runPlan({ text, env, options }).task || '').replace(/\D/g, '') || null };
}

/** An automatic test (a Playwright spec of this project) from a recorded check. */
async function testFromRecording({ recording, name = '', notes = '', urls = {} }) {
  if (!String(recording?.code || '').includes('page.')) throw new AiError('בהקלטה אין צעדים. צריך ללחוץ על משהו בדפדפן בזמן ההקלטה.');
  return ask(`את/ה מהנדס/ת אוטומציה בכיר/ה. צריך להפוך בדיקה שהבודקת הקליטה לבדיקת Playwright קבועה בפרויקט.
הקוד שהוקלט:
${String(recording.code).slice(0, 8000)}
שם הבדיקה שהבודקת נתנה: "${name}"
מה היא בודקת ומה צריך לראות (במילים שלה): """${String(notes || recording.notes || '').slice(0, 3000)}"""
מה צולם בדרך: ${JSON.stringify((recording.shots || []).map((s) => s.why))}
כתובות הסביבות: ${JSON.stringify(urls)}
כללי הפרויקט (חובה):
- הקובץ נמצא ב-tests/site/recorded/. השורה הראשונה: import { test, expect } from '../../../fixtures/test';
- test.describe('Recorded – <שם קצר באנגלית> @recorded', () => { test('<מה נבדק, באנגלית>', async ({ page, env, goal, check }) => { ... }) })
- goal('<מה הבדיקה רוצה לראות, בעברית פשוטה>') בתחילת הבדיקה.
- לא לכתוב כתובת קבועה של סביבה: במקום https://site.example.dev או https://site.example.com להשתמש ב-env.siteUrl, ובמקום כתובת הדשבורד ב-env.dashboardUrl (למשל page.goto(new URL('/he/products', env.siteUrl).toString())).
- להשאיר את הלוקייטורים מההקלטה (getByRole, getByText וכו'). להוסיף המתנה סבירה כשעוברים דף (למשל await expect(locator).toBeVisible({ timeout: 60_000 })).
- כל בדיקה של "מה צריך לראות" כשורה: check('<מה נבדק בעברית>', '<מה צפוי>', '<מה התקבל>', <true/false>). לדוגמה: const shown = await page.getByText('Euro').first().isVisible(); check('המטבע אירו מופיע', 'מופיע', shown ? 'מופיע' : 'לא מופיע', shown);
- אם בהקלטה יש תשלום, שליחת טופס סופי, מחיקה או שמירה: לעצור לפני הצעד הזה ולכתוב הערה בקוד.
- TypeScript תקין בלבד.
להחזיר רק JSON, בלי שום טקסט נוסף:
{"fileName":"short-name-in-english","title":"מה הבדיקה בודקת, בעברית","code":"<כל הקובץ>"}`, {}, () => rules.testFromRecording({ recording, name, notes }));
}

/**
 * Claude looks at the same page in Hebrew and in another language, and lists what looks wrong in the other language.
 * Without Claude it returns { issues: null } (the check is then skipped, not failed).
 */
async function compareScreens({ lang, pageName, paths }) {
  return ask(`את/ה בודק/ת QA בכיר/ה. מצורפים שני צילומי מסך של אותו דף באתר (${pageName}).
הצילום הראשון בעברית, השני ב${lang}. העברית היא הגרסה התקינה.
צריך לרשום רק בעיות שנראות בצילום השני:
- רכיב, שדה, כפתור או פרט שיש בעברית וחסר בצילום השני
- טקסט חתוך, חורג מהמסגרת או עולה על טקסט אחר
- טקסט של האתר עצמו שנשאר בשפה אחרת (לא שמות או תיאורים שמגיעים מהשרת, כמו שמות מוצרים)
- עיצוב שבור, או כיוון כתיבה לא נכון לשפה
לא לדווח על הבדלים רגילים של תרגום, ולא על תוצאות חיפוש שונות (מחירים או פריטים אחרים).
כל בעיה במשפט אחד בעברית פשוטה. אם אין בעיות, רשימה ריקה.
להחזיר רק JSON, בלי שום טקסט נוסף:
{"issues":["..."]}`, { paths }, () => ({ issues: null }));
}

/**
 * A full automatic test from a bug: Claude reads the bug (its steps, expected result, "how to verify the fix" and the
 * comments) and writes a Playwright spec of this project that checks every point. The user sees the list of checks
 * and approves before it is saved or run. Read-only: the test may move between pages but never saves, pays or sends.
 */
// product: what the project is; up: the path from the test file to the project root; areas: the tags of the project's tests;
// siteHelper: the BeAgent SitePage (language switch) exists only in the default tests.
async function testFromBug({ item, text = '', comments = [], urls = {}, example = '', product = '', up = '../../../', areas = [], siteHelper = true }) {
  if (!item?.id) throw new AiError('צריך מספר באג או משימה');
  const id = String(item.id);
  return ask(`את/ה מהנדס/ת אוטומציה בכיר/ה. צריך לכתוב בדיקת Playwright אחת, מלאה, שמוודאת שבאג תוקן: כל נקודה ב"אימות התיקון", בתוצאה הצפויה ובשלבים לשחזור, ובעדכונים שבהערות.
המוצר: ${product || 'אפליקציית ווב שנבדקת (אתר ודשבורד ניהול)'}.
באג ${id}: ${item.title}
תגיות: ${JSON.stringify(item.tags || [])}
התיאור:
"""${String(text).slice(0, 7000)}"""
הערות (החדשות בסוף):
"""${comments.map((c) => `${c.by}: ${c.text}`).join('\n---\n').slice(0, 3000)}"""
כתובות הסביבות (לא לכתוב אותן בקוד, רק להבין מהן איזה דף): ${JSON.stringify(urls)}
כללי הפרויקט (חובה):
- השורה הראשונה: import { test } from '${up}fixtures/test';${siteHelper ? ` ואם צריך להחליף שפה גם: import { SitePage } from '${up}pages/SitePage';` : ''}
- test.describe('באג ${id} – <נושא קצר בעברית> @bug-${id} @<אזור>', () => { ... }). האזור אחד מ: ${(areas.length ? areas : ['home', 'flights', 'hotels', 'cars', 'tickets', 'packages', 'trips', 'domestic', 'abroad', 'languages', 'dashboard']).join(' ')}.
- שם כל test מתחיל ב-"באג ${id} – " וממשיך בעברית. שמות שונים זה מזה.
- test.setTimeout(900_000). בתחילת כל test: goal('<מה הבדיקה רוצה לראות, בעברית פשוטה>').
- צעדים: const step = (description: string) => test.info().annotations.push({ type: 'צעד', description }); ולפני כל שלב step('<מה עושים, בעברית>').
- כל נקודה לאימות כשורה נפרדת: check('<מה נבדק בעברית>', '<מה צפוי>', '<מה התקבל בפועל, טקסט אמיתי מהדף>', <true/false>). לא expect, כדי שכל הנקודות ייבדקו גם אם אחת נכשלה.
- כתובות: new URL('/...', env.siteUrl).toString() לאתר, env.dashboardUrl לדשבורד. אף פעם לא כתובת קבועה של סביבה. פרמטרים של חיפוש (יעד, תאריכים, אורחים) אפשר להעתיק מהבאג.
- קריאה בלבד: מותר לחפש, לפתוח דפים, ללחוץ "המשך" כדי להגיע לדף, ולאשר הודעת מידע. אסור למלא פרטי נוסעים, לשלם, לשלוח, לשמור, למחוק או לשנות סטטוס. אם האימות דורש את זה, לכתוב check עם ok=null ו-"לבדוק בעין".
- בדיקה ש"משהו שגוי לא מופיע" לא עוברת רק כי הוא לא נמצא: היא עוברת רק אם הנוסח הנכון נמצא בדף. אם לא נמצא לא השגוי וגם לא הנכון (הדף לא נטען, הטקסט לא הגיע), זה ok=null עם הסבר "לא נבדק: …, צריך לבדוק בעין". אותו דבר כשלא הצלחת להגיע לדף: ok=null, אף פעם לא ok=true.
- המתנות: תוצאות חיפוש יכולות לקחת עד 4 דקות (timeout: 240_000). לא networkidle. כשקישור נפתח בלשונית חדשה, לקרוא את ה-href ולעשות page.goto.
- לוקייטורים עמידים: לפי href, role, או regex שמכסה גם אנגלית וגם עברית. לא לפי class.
- אם הבאג אומר לבדוק בכמה שפות או ספקים: לולאה, test נפרד לכל שפה.${siteHelper ? '' : ' שפה נבחרת לפי הכתובת או לפי בורר השפה של האתר.'}${siteHelper ? ` החלפת שפה: const site = new SitePage(page, env, lang); await site.open('/'); const original = site.openedIn; if (original !== lang) await site.switchLanguage(lang); ובסוף, ב-finally, להחזיר: await site.open('/'); await site.switchLanguage(original).` : ''}
- TypeScript תקין בלבד.
${example ? `דוגמה לבדיקה טובה בפרויקט (לבאג אחר):\n${example.slice(0, 6000)}\n` : ''}
להחזיר רק JSON, בלי שום טקסט נוסף:
{"area":"site|dashboard","title":"מה הבדיקה בודקת, בעברית","steps":["כל צעד שהבדיקה עושה בדפדפן, לפי הסדר, במשפט קצר בעברית פשוטה (למשל: פתיחת עמוד החבילות, חיפוש לבודפשט 3–7.2)"],"checks":["כל נקודה שתיבדק, במשפט בעברית פשוטה"],"manual":["מה שהבדיקה לא יכולה לבדוק ונשאר לבדוק בעין"],"code":"<כל הקובץ>"}`, { timeout: 420_000 }, () => rules.testFromBug({ item }));
}

module.exports = { bugDraft, runPlan, testFromRecording, testFromBug, compareScreens, status, saveKey, AiError };
