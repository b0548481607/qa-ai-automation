/**
 * Agents: jobs of several steps built from the parts of the runner (אז׳ור, the developer's handoff, test runs, results).
 * They read and run tests only. They never write to אז׳ור: everything they find comes back as a report,
 * and any change (a note, a bug) is made by the user from the screen, with the usual confirmation.
 * They use no קלוד tokens: the decisions are rules (task numbers, handoff headings, error patterns).
 *
 * create(ctx) gets the runner's helpers, so this file has no state of the server and no circular require.
 */

const MAX_TASKS = 60;

const WHERE = { all: 'אתר או דשבורד', site: 'אתר', dashboard: 'דשבורד' };

// Words that point to a place, when nothing else says (a guess, shown as one).
const DASH_WORDS = /דשבורד|dashboard|\badmin\b|לוח בקרה|ניהול|הרשאות|משתמשים|דוח/gi;
const SITE_WORDS = /\bאתר\b|website|חיפוש|תוצאות|לשונית|עמוד התשלום|עמוד הזמנה|השלמה אוטומטית/gi;

/**
 * Where a task is checked, and how it is known: the user's own choice (remembered), the project's tags,
 * the developer's handoff, links in the task, or a guess from its words. [place, how]
 */
function taskArea(item, places = {}) {
  if (places[item.id]) return [places[item.id], 'set'];
  // The project's own tags "site" / "dashboard".
  const tags = (item.tags || []).map((t) => String(t).toLowerCase());
  if (tags.includes('dashboard') !== tags.includes('site')) return [tags.includes('dashboard') ? 'dashboard' : 'site', 'tag'];
  const h = item.handoff;
  if (h?.area) return [h.area === 'dashboard' ? 'dashboard' : 'site', 'handoff'];
  if (h?.where) {
    if (/דשבורד|dashboard/i.test(h.where)) return ['dashboard', 'handoff'];
    if (/אתר|site/i.test(h.where)) return ['site', 'handoff'];
  }
  const text = `${item.title} ${String(item.html || '').replace(/<[^>]+>/g, ' ')}`;
  const dashLink = /\/\/dashboard\.|\/dashboard\b|\/admin\b/i.test(text), siteLink = /\/\/(www|site)\./i.test(text);
  if (dashLink !== siteLink) return [dashLink ? 'dashboard' : 'site', 'link'];
  const d = (text.match(DASH_WORDS) || []).length, s = (text.match(SITE_WORDS) || []).length;
  if (d !== s) return [d > s ? 'dashboard' : 'site', 'guess'];
  return ['unknown', 'none'];
}
const AREA_HE = { site: 'אתר', dashboard: 'דשבורד', unknown: 'לא ידוע אם אתר או דשבורד' };

const idsIn = (text) => [...new Set(String(text || '').split(/[^\d]+/).filter((x) => /^\d{1,7}$/.test(x)).map(Number))];

// Why a failed test failed, from its error and its checks. [kind, reason, what to do]
function classify(t) {
  const e = `${t.error || ''}\n${t.errorHe || ''}`;
  const bad = (t.checks || []).filter((c) => c.ok === false);
  if (/\bAUTH\b|\b401\b|\b403\b|התחברות|login|vercel|פגה/i.test(e)) return ['env', 'בעיית התחברות לסביבה', 'לחדש את ההתחברות בהגדרות ולהריץ שוב'];
  if (/NO_RESULTS|net::ERR|ECONNRESET|ECONNREFUSED|ETIMEDOUT|\b50[234]\b|Navigation timeout|page\.goto: Timeout/i.test(e))
    return ['env', 'הסביבה איטית או לא זמינה (אין תוצאות או שהדף לא נטען)', 'להריץ שוב מאוחר יותר. אם חוזר, לבדוק עם המפתחות'];
  if (bad.length)
    return ['bug', bad.map((c) => `${c.label}: צפוי ${c.expected}, בפועל ${String(c.actual).slice(0, 120)}`).join(' · ').slice(0, 400), 'לבדוק בעין, ואם זה באג לנסח באג'];
  if (/locator|getBy|strict mode violation|waiting for|toBeVisible|toHaveText|Timeout \d+ms exceeded/i.test(e))
    return ['test', 'הבדיקה לא מצאה משהו במסך. ייתכן שהאתר השתנה (כפתור, טקסט או מבנה)', 'לפתוח את המסך. אם הוא השתנה, לעדכן את הבדיקה, וזה לא באג'];
  return ['unknown', 'לא ברור מהשגיאה', 'לפתוח את הדוח ולבדוק'];
}

const KIND_HE = { bug: 'באג אפשרי', env: 'תקלה בסביבה', test: 'הבדיקה צריכה עדכון', flaky: 'לא יציבה', unknown: 'לא ברור' };

/**
 * A task with no test in its handoff is checked with the existing tests that fit it, chosen by rules
 * (no קלוד): its place, its tags and the words of its title. The report says the tests were chosen
 * this way and were not written for the task.
 */
const AUTO_RULES = [
  [/שפ|language|תרגום|translat|\brtl\b|i18n/i, 'languages', 'שפות'],
  [/(?<!כר)טיס|flight/i, 'flights', 'טיסות'],
  [/מלון|מלונות|hotel/i, 'hotels', 'מלונות'],
  [/רכב|\bcars?\b/i, 'cars', 'רכבים'],
  [/כרטיס|ticket/i, 'tickets', 'כרטיסים'],
  [/חבילה|חבילות|נופש|package/i, 'packages', 'חבילות'],
  [/טיול|\btrips?\b/i, 'trips', 'טיולים'],
  [/עמוד הבית|דף הבית|homepage/i, 'home', 'עמוד הבית'],
];
const AUTO_LANGS = [[/אנגלית|english/i, 'en', 'אנגלית'], [/איטלקית|italian/i, 'it', 'איטלקית'], [/ספרדית|spanish/i, 'es', 'ספרדית'], [/צרפתית|french/i, 'fr', 'צרפתית'], [/רוסית|russian/i, 'ru', 'רוסית'], [/ערבית|arabic/i, 'ar', 'ערבית']];
const AUTO_CUR = [[/GBP|ליש"?ט|פאונד|£/i, 'GBP'], [/USD|דולר/i, 'USD'], [/EUR|יורו|€/i, 'EUR']];
function autoPick(item, place, scopesKnown) {
  const text = `${item.title || ''} ${(item.tags || []).join(' ')}`;
  if (place === 'dashboard') return { dashboard: true, scopes: [], lang: null, currency: null, label: 'בדיקות הדשבורד', why: ['המשימה בדשבורד'] };
  const hits = AUTO_RULES.filter(([re, s]) => re.test(text) && (!scopesKnown || scopesKnown.includes(s)));
  if (!hits.length) return null;
  const lang = AUTO_LANGS.find(([re]) => re.test(text));
  const cur = AUTO_CUR.find(([re]) => re.test(text));
  const why = hits.map((h) => h[2]).concat(lang ? [lang[2]] : [], cur ? [cur[1]] : []);
  return { dashboard: false, scopes: hits.map((h) => h[1]), lang: lang ? lang[1] : null, currency: cur ? cur[1] : null, label: `בדיקות ${why.join(' · ')}`, why };
}

function create(ctx) {
  const { azure, readBoard, runTests, saveHandoffTest, summary, lastRun, readPlaces } = ctx;
  const readDevices = ctx.readDevices || (() => ({}));

  /** Tasks → their handoff → the handoff tests, run together in one run. Shared by the daily sweep and "check one task". */
  async function checkTasks(ids, { env = 'dev', run = true, where = 'all' }, log) {
    const rows = [];
    let skipped = 0;
    const places = readPlaces(), devices = readDevices();
    for (const id of ids) {
      log(`קורא את משימה #${id}`);
      try {
        const item = await azure.getItem(id);
        const h = item.handoff;
        const [area, how] = taskArea(item, places);
        // Only the chosen place; a task whose place is not known is kept (and marked), so nothing is missed.
        if (where !== 'all' && area !== 'unknown' && area !== where) {
          skipped++;
          continue;
        }
        const row = { id: item.id, device: devices[item.id] === 'mobile' ? 'mobile' : 'desktop', title: item.title, state: item.state, url: item.url, assignedTo: item.assignedTo, returnTo: item.returnTo || null, tags: item.tags, place: area, placeHe: AREA_HE[area], placeHow: how, handoff: !!h, by: h?.by || '', at: h?.at || null, risks: h?.risks.length || 0, open: h?.open || [], hasTest: !!h?.code, status: !h ? 'no-handoff' : !h.code ? 'no-test' : 'ready', _item: item };
        if (h?.code) {
          try {
            const t = await saveHandoffTest(item.id, item);
            Object.assign(row, { titles: t.titles, area: t.area });
          } catch (e) {
            Object.assign(row, { status: 'load-error', error: e.message });
          }
        }
        rows.push(row);
      } catch (e) {
        if (e.code === 'AUTH') throw e;
        rows.push({ id, title: '', status: 'error', error: e.message });
      }
    }
    if (skipped) log(`${skipped} משימות לא נבדקו כי הן לא ב${WHERE[where]}`);
    const ready = rows.filter((r) => r.status === 'ready' && r.titles?.length);
    for (const dev of ['desktop', 'mobile']) {
      const group = ready.filter((r) => r.device === dev);
      if (!run || !group.length) continue;
      const titles = group.flatMap((r) => r.titles);
      const scopes = [...new Set(group.map((r) => (r.area && r.area !== 'dashboard' ? r.area : 'recorded')))];
      log(`מריץ ${titles.length} בדיקות מהמסירות של ${group.length} משימות ב-${env === 'prod' ? 'ייצור' : 'DEV'}${dev === 'mobile' ? ' בתצוגת נייד' : ''}`);
      const res = await runTests({ env, device: dev === 'mobile' ? 'mobile' : null, scopes, only: { site: titles, dash: [] }, task: group.length === 1 ? String(group[0].id) : null });
      const tests = res.summary?.tests || [];
      for (const r of group) {
        const mine = tests.filter((t) => String(t.file || '').includes(`task-${r.id}.spec`));
        r.total = mine.length;
        r.passed = mine.filter((t) => t.status === 'passed').length;
        r.status = !mine.length ? 'no-result' : r.passed === mine.length ? 'passed' : 'failed';
        r.tests = mine;
      }
    }
    // Tasks with no test of their own: the existing tests that fit them, one run per kind of check.
    const noTest = rows.filter((r) => (r.status === 'no-handoff' || r.status === 'no-test') && r._item);
    if (run && noTest.length) {
      const groups = new Map();
      for (const r of noTest) {
        const pick = autoPick(r._item, r.place, ctx.scopes);
        if (!pick) {
          r.autoNone = true;
          continue;
        }
        const key = JSON.stringify([pick.dashboard, pick.scopes.slice().sort(), pick.lang, pick.currency, r.device]);
        if (!groups.has(key)) groups.set(key, { pick, rows: [], device: r.device });
        groups.get(key).rows.push(r);
      }
      for (const { pick, rows: rs, device } of [...groups.values()].slice(0, 6)) {
        log(`אין בדיקה במסירה ל-${rs.map((r) => '#' + r.id).join(', ')} · מריץ ${pick.label} ב-${env === 'prod' ? 'ייצור' : 'DEV'}${device === 'mobile' ? ' בתצוגת נייד' : ''}`);
        let res = null;
        try {
          res = await runTests({ env, device: device === 'mobile' ? 'mobile' : null, scopes: pick.scopes, dashboard: pick.dashboard, langs: pick.lang ? [pick.lang] : [], currency: pick.currency, task: rs.length === 1 ? String(rs[0].id) : null });
        } catch (e) {
          log(`לא הצלחתי להריץ: ${e.message}`);
        }
        const tests = (res?.fresh && res.summary?.tests) || [];
        const counted = tests.filter((t) => t.status !== 'skipped');
        for (const r of rs) {
          r.auto = { label: pick.label, why: pick.why };
          r.tests = tests.filter((t) => t.status === 'failed').slice(0, 5);
          r.total = counted.length;
          r.passed = counted.filter((t) => t.status !== 'failed').length;
          r.status = !counted.length ? 'no-result' : r.passed === counted.length ? 'passed' : 'failed';
        }
      }
    }
    rows.forEach((r) => delete r._item);
    const count = (s) => rows.filter((r) => r.status === s).length;
    const parts = [
      count('passed') && `${count('passed')} עברו`,
      count('failed') && `${count('failed')} נכשלו`,
      count('no-handoff') && `${count('no-handoff')} בלי מסירה`,
      count('no-test') && `${count('no-test')} עם מסירה בלי בדיקה אוטומטית`,
      count('load-error') && `${count('load-error')} עם בדיקה שלא נטענת`,
      count('no-result') && `${count('no-result')} בלי תוצאה`,
      count('ready') && `${count('ready')} לא הורצו`,
    ].filter(Boolean);
    const autoN = rows.filter((r) => r.auto).length;
    if (autoN) parts.push(`${autoN} נבדקו בבדיקות קיימות כי אין להן בדיקה במסירה`);
    return { kind: 'tasks', env, rows, text: `${rows.length} משימות: ${parts.join(' · ') || 'אין'}` };
  }

  const AGENTS = {
    sweep: {
      icon: '📋',
      name: 'סוכן משימות לבדיקה',
      what: 'לוקח את המשימות הפתוחות שמשויכות אלייך (מכל ספרינט): בלי תגית, או עם התגיות שבחרת. לכל משימה הוא בודק אם המפתחת כתבה מסירה, מריץ ביחד את כל הבדיקות האוטומטיות מהמסירות, ומראה מה עבר ומה נכשל. מה שעבר אפשר לסמן בלחיצה: בDEV "תקין ב DEV" והחזרה למפתחת, ובייצור סגירה.',
      can: 'קורא משימות ומריץ בדיקות. לא כותב לאז\'ור.',
      daily: true,
      async run(input, log) {
        // Only tasks assigned to me (any sprint): without any tag, and / or with one of the chosen tags.
        const tags = (Array.isArray(input.tags) ? input.tags : []).map(String).filter(Boolean);
        const untagged = !!input.untagged, anyTag = !!input.anyTag;
        // And tasks by number, as typed (these are taken as they are).
        const extra = idsIn(input.extra);
        if (!anyTag && !tags.length && !untagged && !extra.length) throw new Error('צריך לבחור תגית, לסמן "בלי תגית" או לכתוב מספר משימה');
        const ids = [];
        if (anyTag || tags.length || untagged) {
          log('קורא מאז\'ור את המשימות הפתוחות שמשויכות אלייך');
          const mine = await azure.mineOpen();
          const want = tags.map((t) => t.toLowerCase());
          // A task that is already OK in DEV (date tag, "מוכן לפרוד" in the title) is skipped, unless its own tag was chosen.
          const pick = mine.filter((t) => {
            if (anyTag) return !azure.looksDevOk(t);
            const chosen = t.tags.filter((x) => want.includes(String(x).toLowerCase()));
            if (!(untagged && !t.tags.length) && !chosen.length) return false;
            return !azure.looksDevOk(t) || chosen.some((x) => /^\d{1,2}\.\d{1,2}/.test(x) || x === azure.CFG.tags.devOk || (azure.CFG.tags.devOkAlso || []).includes(x));
          });
          const what = anyTag ? 'שעוד לא סומנו "תקין ב DEV"' : [untagged && 'בלי תגית', ...tags.map((t) => `עם התגית "${t}"`)].filter(Boolean).join(' או ');
          log(`${mine.length} משימות משויכות אלייך · ${pick.length} מהן ${what}`);
          ids.push(...pick.map((t) => t.id));
        }
        if (extra.length) log(`${ids.length ? 'ועוד ' : ''}${extra.length} משימות לפי מספר: ${extra.map((x) => '#' + x).join(', ')}`);
        const all = [...new Set([...ids, ...extra])];
        if (!all.length) return { kind: 'tasks', rows: [], text: 'לא נמצאו משימות לבדוק' };
        if (all.length > MAX_TASKS) log(`יש ${all.length} משימות. בודק את ${MAX_TASKS} הראשונות`);
        const where = WHERE[input.where] ? input.where : 'all';
        return checkTasks(all.slice(0, MAX_TASKS), { env: input.env === 'prod' ? 'prod' : 'dev', run: input.run !== false, where }, log);
      },
    },
    task: {
      icon: '🔍',
      name: 'סוכן בודק משימה',
      what: 'מקבל מספר משימה, קורא את המסירה של המפתחת ומריץ את הבדיקה האוטומטית שלה. אפשר כמה משימות ביחד, מופרדות בפסיק.',
      can: 'קורא משימות ומריץ בדיקות. לא כותב לאז\'ור.',
      input: 'ids',
      async run(input, log) {
        const ids = idsIn(input.ids).slice(0, MAX_TASKS);
        if (!ids.length) throw new Error('צריך מספר משימה');
        return checkTasks(ids, { env: input.env || 'dev', run: true }, log);
      },
    },
    nudge: {
      icon: '📨',
      name: 'סוכן תזכורות למפתחות',
      what: 'מכין לכל מפתחת הודעה עם המשימות שפתחת או שהעברת אליה ולא עודכנו יותר מיומיים, ומבקש ממנה הערכת זמנים. בלחיצה הוא יוצר מההודעות טיוטות בסלאק, ואת שולחת אותן בעצמך. לראש הצוות ההודעה לא מסומנת מראש.',
      can: 'קורא משימות מאז\'ור ויוצר טיוטות בסלאק רק כשלוחצים. לא שולח הודעות.',
      async run(input, log) {
        log('קורא מאז\'ור משימות שפתחת או שהעברת למפתחות, בלי עדכון יותר מיומיים');
        // Resolved = the developer is done, so it waits for me, not for her.
        const list = (await azure.waitingOnOthers()).filter((t) => t.state !== 'Resolved');
        const cfg = azure.CFG.slack || {};
        const askFirst = (cfg.askFirst || []).map((x) => x.toLowerCase());
        const names = Object.fromEntries(Object.entries(cfg.firstNames || {}).map(([k, v]) => [k.toLowerCase(), v]));
        const by = new Map();
        for (const t of list) {
          const key = (t.assignedUnique || t.assignedTo || '').toLowerCase();
          if (!by.has(key)) by.set(key, { name: t.assignedTo, email: t.assignedUnique, tasks: [] });
          by.get(key).tasks.push({ id: t.id, title: String(t.title).replace(/\s+/g, ' ').trim(), state: t.state, changed: t.changed, url: t.url });
        }
        const STATE = { New: 'חדשה', Active: 'בטיפול' };
        const rows = [...by.values()].map((d) => {
          const first = names[String(d.email).toLowerCase()] || String(d.name).split(/\s+/)[0];
          const lines = d.tasks.map((t) => `• [#${t.id}](${t.url}) ${t.title.slice(0, 100)}${STATE[t.state] ? ` (${STATE[t.state]})` : ''}`);
          const message = `${first} יקרה,\nהמשימות האלו נמצאות אצלך. האם את יכולה לתת לי הערכות זמנים מתי הן יבוצעו ויהיו מוכנות לבדיקה?\n${lines.join('\n')}\n\nתודה! ועל כל שינוי תעדכני 🙏`;
          return { ...d, first, message, askFirst: askFirst.includes(String(d.email).toLowerCase()) };
        });
        rows.sort((a, b) => a.askFirst - b.askFirst || b.tasks.length - a.tasks.length);
        log(`${list.length} משימות אצל ${rows.length} מפתחות`);
        return { kind: 'nudge', rows, text: rows.length ? `${rows.length} הודעות מוכנות: ${rows.map((r) => `${r.first} (${r.tasks.length})`).join(' · ')}` : 'אין משימות שמחכות למפתחות 🎉' };
      },
    },
    triage: {
      icon: '🕵️',
      name: 'סוכן חוקר כישלונות',
      what: 'עובר על הבדיקות שנכשלו בריצה האחרונה. הוא מריץ אותן שוב פעם אחת ומחליט לגבי כל אחת אם זה באג אפשרי, תקלה בסביבה, בדיקה שצריכה עדכון או בדיקה לא יציבה. לבאג אפשרי הוא מחפש באז\'ור באג פתוח דומה, כדי שלא תפתחי באג כפול.',
      can: 'קורא תוצאות, מריץ שוב ומחפש באגים באז\'ור. לא כותב לאז\'ור.',
      async run(input, log) {
        const first = summary();
        const failed = (first?.tests || []).filter((t) => t.status === 'failed');
        if (!failed.length) return { kind: 'triage', rows: [], text: 'אין כישלונות בריצה האחרונה 🎉' };
        log(`${failed.length} בדיקות נכשלו בריצה האחרונה`);
        const rows = failed.map((t) => {
          const [kind, reason, todo] = classify(t);
          return { key: t.key, title: t.title, project: t.project, area: t.area, kind, reason, todo, test: t, rerun: null, similar: [] };
        });
        if (input.rerun !== false) {
          const last = lastRun();
          for (const project of ['site', 'dashboard']) {
            const mine = rows.filter((r) => (r.project === 'dashboard') === (project === 'dashboard'));
            if (!mine.length) continue;
            const titles = mine.map((r) => r.title);
            log(`מריץ שוב ${titles.length} בדיקות של ה${project === 'site' ? 'אתר' : 'דשבורד'}, כדי לראות אם הכישלון חוזר`);
            const site = project === 'site';
            const res = await runTests({
              env: last.env || 'dev', scopes: site ? ['home'] : [], dashboard: !site, langs: site && last.lang ? [last.lang] : [], currency: site ? last.currency : null,
              only: site ? { site: titles, dash: [] } : { site: [], dash: titles },
            });
            const again = res.summary?.tests || [];
            for (const r of mine) {
              const t = again.find((x) => x.key === r.key);
              r.rerun = t ? t.status : 'no-result';
              if (t?.status === 'passed') Object.assign(r, { kind: 'flaky', reason: 'עברה בהרצה החוזרת: תקלה רגעית או בדיקה לא יציבה', todo: 'לא לפתוח באג. אם זה חוזר הרבה, לחזק את הבדיקה' });
              else if (t) r.test = t;
            }
          }
        }
        for (const r of rows.filter((x) => x.kind === 'bug')) {
          log(`מחפש באז'ור באג דומה ל"${r.title.split(' › ').pop()}"`);
          try {
            // Bug titles are in Hebrew and name what is seen, so the search uses the area and what came out, not the test name.
            const bad = (r.test.checks || []).filter((c) => c.ok === false);
            r.similar = await azure.findSimilar(`${r.area || ''} ${bad.map((c) => `${c.label} ${String(c.actual).slice(0, 80)}`).join(' ')}`);
          } catch (e) {
            if (e.code === 'AUTH') r.searchError = 'לא הצלחתי לחפש באז\'ור: ההתחברות פגה';
            else r.searchError = 'לא הצלחתי לחפש באז\'ור';
          }
        }
        const by = (k) => rows.filter((r) => r.kind === k).length;
        const parts = Object.keys(KIND_HE).filter(by).map((k) => `${by(k)} ${KIND_HE[k]}`);
        return { kind: 'triage', rows, text: `${rows.length} כישלונות: ${parts.join(' · ')}` };
      },
    },
  };

  // "task" stays for the API, but the tasks agent with task numbers does the same, so the screen shows one tasks agent.
  const list = () => Object.entries(AGENTS).filter(([key]) => key !== 'task').map(([key, a]) => ({ key, icon: a.icon, name: a.name, what: a.what, can: a.can, input: a.input || null, daily: !!a.daily }));
  return { AGENTS, list, KIND_HE, WHERE };
}

module.exports = { create, classify, taskArea };
