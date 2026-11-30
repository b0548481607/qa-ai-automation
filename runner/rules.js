/**
 * The same three helpers as runner/ai.js, without any AI: plain word rules. Used when no Claude is available
 * (no API key, no Claude Code on the computer) or when Claude failed. Less smart, always works, free.
 */

// The run areas are the @tags of the tests (options.siteTabs: tag → label), matched by their name.
const LANG_WORDS = {
  it: ['איטלקית', 'italian', 'italiano'], en: ['אנגלית', 'english'], es: ['ספרדית', 'spanish', 'español'], fr: ['צרפתית', 'french', 'français'],
  ru: ['רוסית', 'russian', 'русский'], ar: ['ערבית', 'arabic'], he: ['בעברית', 'hebrew'],
};
const CUR_WORDS = { EUR: ['אירו', 'יורו', 'euro', 'eur', '€'], USD: ['דולר', 'dollar', 'usd', '$'], GBP: ['פאונד', 'לירה שטרלינג', 'gbp', '£'], ILS: ['שקל', 'ש"ח', 'ש״ח', 'ils', '₪'] };

const LANG_HE = { it: 'איטלקית', en: 'אנגלית', es: 'ספרדית', fr: 'צרפתית', ru: 'רוסית', ar: 'ערבית', he: 'עברית' };

const has = (text, words) => words.some((w) => text.includes(w.toLowerCase()));

/** Texts in quotes ("…", “…”, '…', ״…״): what should, or should not ("לא", "בלי", "אסור"), be on the page. */
function quoted(text) {
  const out = { expect: [], absent: [] };
  for (const m of text.matchAll(/["“”״']([^"“”״']{1,80})["“”״']/g)) {
    const before = text.slice(Math.max(0, m.index - 18), m.index);
    (/(לא |בלי|אסור|שלא|אין |not |no )/.test(before) ? out.absent : out.expect).push(m[1].trim());
  }
  return out;
}

function runPlan({ text = '', env = 'dev', options = {} }) {
  const t = ` ${String(text).toLowerCase()} `;
  let rest = t;
  const site = [];
  const tabs = Object.entries(options.siteTabs || {}).map(([k, label]) => [k, [...new Set([String(label), k, k.replace(/[-_]/g, ' ')])]]);
  for (const [key, words] of tabs) {
    const w = words.find((x) => rest.includes(x.toLowerCase()));
    if (w) {
      site.push(key);
      rest = rest.split(w.toLowerCase()).join(' ');
    }
  }
  if (/הכל|כל הבדיקות|all tests/.test(t)) site.splice(0, site.length, ...Object.keys(options.siteTabs || {}));
  const dashPages = [];
  const langs = Object.entries(LANG_WORDS).filter(([, w]) => has(t, w)).map(([k]) => k);
  const currency = Object.entries(CUR_WORDS).find(([, w]) => has(t, w))?.[0] || null;
  const newEnv = /ייצור|פרודקשן|prod|production/.test(t) ? 'prod' : /\bdev\b|דב /.test(t) ? 'dev' : env;
  const task = (t.match(/(?:#|משימה\s*|task\s*)(\d{2,7})/) || [])[1] || null;
  const q = quoted(String(text));
  const base = options[newEnv]?.siteUrl || '';
  const focus = q.expect.length || q.absent.length
    ? [{ title: 'מה שציינת במירכאות', url: base, expectText: q.expect, absentText: q.absent, noHebrew: /בלי עברית|אין עברית/.test(t), manual: [] }]
    : [];
  const parts = [
    site.length && `אזורים: ${site.map((k) => (options.siteTabs || {})[k] || k).join(', ')}`,
    langs.length && `בשפות: ${langs.map((l) => LANG_HE[l]).join(', ')}`,
    task && `משימה #${task}`,
    currency && `במטבע ${currency}`,
    `בסביבת ${newEnv === 'prod' ? 'ייצור' : 'DEV'}`,
  ].filter(Boolean);
  const summary = site.length
    ? `זיהיתי לפי המילים: ${parts.join(' · ')}.${focus.length ? ' הטקסטים שבמירכאות ייבדקו בדף.' : ''}`
    : 'לא זיהיתי במילים אזור לבדיקה. כתבי את שם האזור (למשל "demo") ושפה או מטבע, או בחרי במסך למטה.';
  return { env: newEnv, site, dashPages, langs, currency, task, focus, summary };
}

/** Recorded Playwright lines → steps in plain Hebrew. */
function stepsFromCode(code = '') {
  const steps = [];
  const name = (l) => (l.match(/name:\s*'([^']*)'/) || l.match(/\(\s*'([^']*)'/) || [])[1] || '';
  for (const raw of String(code).split('\n')) {
    const l = raw.trim();
    if (!l.startsWith('await page')) continue;
    const n = name(l);
    let m;
    if ((m = l.match(/page\.goto\('([^']*)'/))) steps.push(`להיכנס לכתובת ${m[1]}`);
    else if (/\.fill\(/.test(l)) steps.push(`להקליד "${(l.match(/\.fill\('([^']*)'/) || [])[1] || ''}"${n ? ` בשדה "${n}"` : ''}`);
    else if ((m = l.match(/\.press\('([^']*)'/))) steps.push(`ללחוץ על המקש ${m[1]}`);
    else if (/\.selectOption\(/.test(l)) steps.push(`לבחור "${(l.match(/selectOption\('([^']*)'/) || [])[1] || ''}"${n ? ` ב"${n}"` : ''}`);
    else if (/\.check\(/.test(l)) steps.push(`לסמן "${n}"`);
    else if (/\.uncheck\(/.test(l)) steps.push(`להוריד סימון מ"${n}"`);
    else if (/\.click\(/.test(l)) {
      const kind = (l.match(/getByRole\('(\w+)'/) || [])[1];
      const what = { tab: 'הטאב', button: 'הכפתור', link: 'הקישור', option: 'האפשרות', checkbox: 'תיבת הסימון', combobox: 'השדה', menuitem: 'הפריט בתפריט' }[kind] || '';
      steps.push(`ללחוץ על ${what ? `${what} ` : ''}"${n}"`);
    }
  }
  return steps;
}

function bugDraft({ text = '', env = 'dev', recording = null, urls = {} }) {
  const t = String(text).trim();
  const lower = t.toLowerCase();
  const area = /דשבורד|dashboard/.test(lower) ? 'dashboard' : /בק אופיס|backoffice/.test(lower) ? 'backoffice' : 'site';
  const url = (t.match(/https?:\/\/\S+/) || [])[0] || recording?.lastUrl || urls[area] || '';
  const steps = recording ? stepsFromCode(recording.code) : [];
  if (!steps.length) steps.push(`להיכנס ל${area === 'dashboard' ? 'דשבורד' : area === 'backoffice' ? 'בק אופיס' : 'אתר'}: ${url}`);
  if (recording?.failed?.length) steps.push(`בזמן הבדיקה נכשלו בקשות: ${recording.failed.slice(0, 3).join(' · ')}`);
  const first = (t.split(/[.\n!?]/)[0] || '').trim();
  return {
    title: (first || (recording ? `בעיה בדף ${recording.lastUrl}` : 'באג מצילום מסך')).slice(0, 90),
    area,
    url,
    steps,
    actual: t || 'ראו צילום מסך',
    expected: 'להשלים: מה היה צריך לקרות',
    severity: '3 - Medium',
    priority: 2,
  };
}

/** A test file from the recording itself: the same steps, the site address from the environment, checks from quoted texts. */
function testFromRecording({ recording, name = '', notes = '' }) {
  const lines = String(recording.code || '').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('await page'));
  const ORIGINS = /'https:\/\/(?:[\w-]+\.)*example\.(?:dev|com)(\/[^']*)?'/g;
  // A recorded address becomes "this environment's address" (site or dashboard), so the test runs on DEV and production.
  const body = lines.map((l) => l.replace(ORIGINS, (all, p = '/') => (/dashboard\./.test(all) ? `new URL('${p}', env.dashboardUrl).toString()` : `new URL('${p}', env.siteUrl).toString()`)));
  const q = quoted(String(notes || recording.notes || ''));
  const checks = [
    ...q.expect.map((x) => `  {\n    const shown = await page.getByText(${JSON.stringify(x)}).first().isVisible().catch(() => false);\n    check(${JSON.stringify(`הטקסט "${x}" מופיע`)}, 'מופיע', shown ? 'מופיע' : 'לא מופיע', shown);\n  }`),
    ...q.absent.map((x) => `  {\n    const shown = await page.getByText(${JSON.stringify(x)}).first().isVisible().catch(() => false);\n    check(${JSON.stringify(`הטקסט "${x}" לא מופיע`)}, 'לא מופיע', shown ? 'מופיע' : 'לא מופיע', !shown);\n  }`),
  ];
  const slug = String(name || 'recorded').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `recorded-${Date.now()}`;
  const title = name || 'בדיקה מוקלטת';
  const goal = String(notes || recording.notes || title).replace(/\s+/g, ' ').trim();
  const steps = stepsFromCode(recording.code);
  // Every action gets its step in the report.
  const lines2 = body.flatMap((l, i) => {
    // The step is read from the recorded line (before its address became env.siteUrl).
    const st = stepsFromCode(lines[i])[0];
    const out = [...(st ? [`step(${JSON.stringify(st)});`] : []), l];
    return out;
  });
  const code = `import { test, expect } from '../../../fixtures/test';

// Made from a recording, without AI (word rules). Steps:
${steps.map((s, i) => `//   ${i + 1}. ${s}`).join('\n')}
test.describe('Recorded – ${slug} @recorded', () => {
  test('${slug.replace(/-/g, ' ')}', async ({ page, env, goal, check }) => {
    goal(${JSON.stringify(goal)});
    const step = (description: string) => test.info().annotations.push({ type: 'צעד', description });
${lines2.map((l) => `    ${l}`).join('\n')}
    await page.waitForLoadState('domcontentloaded');
${checks.length ? checks.map((c) => c.replace(/^/gm, '  ')).join('\n') : "    check('כל הצעדים של ההקלטה עברו', 'עברו', 'עברו', true);"}
  });
});
`;
  return { fileName: slug, title, code };
}

/** Without Claude a full test cannot be written from a bug: no code, and the UI offers the basic page check instead. */
function testFromBug() {
  return { area: 'site', title: '', checks: [], manual: [], code: '' };
}

module.exports = { runPlan, bugDraft, testFromRecording, testFromBug, stepsFromCode };
