import { test, expect } from '../../../fixtures/test';
import { open, prepare, productsShown, apiBase, money } from '../support';

test.beforeEach(async ({ page }) => prepare(page));

/** Accessibility basics, without an extra library. */
test.describe('Toolshop – accessibility @a11y', () => {
  for (const [name, path] of [['home', '/'], ['sign in', '/auth/login'], ['contact', '/contact']] as const) {
    test(`${name} page: accessibility basics`, async ({ page, env, goal, check }) => {
      goal('בדיקות נגישות בסיסיות: שפת הדף, תמונות עם alt, שדות עם תווית, כפתורים עם שם, וכותרת ראשית');
      await open(page, env, path);
      await page.waitForLoadState('networkidle').catch(() => {});
      const r = await page.evaluate(() => {
        const visible = (e: Element) => !!(e as HTMLElement).offsetParent;
        const label = (e: Element) => {
          const id = e.getAttribute('id');
          return !!(e.getAttribute('aria-label') || e.getAttribute('aria-labelledby') || (id && document.querySelector(`label[for="${id}"]`)) || e.closest('label') || e.getAttribute('title'));
        };
        return {
          lang: document.documentElement.lang,
          imgs: [...document.images].filter(visible).filter((i) => !i.hasAttribute('alt')).map((i) => i.src.split('/').pop()),
          inputs: [...document.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]), select, textarea')].filter(visible).filter((e) => !label(e)).map((e) => e.getAttribute('data-test') || e.getAttribute('name') || e.tagName),
          buttons: [...document.querySelectorAll('button, a[href]')].filter(visible).filter((b) => !(b.textContent || '').trim() && !b.getAttribute('aria-label') && !b.getAttribute('title') && !b.querySelector('img[alt]')).map((b) => b.getAttribute('data-test') || b.outerHTML.slice(0, 50)),
          h1: document.querySelectorAll('h1').length,
          title: document.title,
        };
      });
      check('שפת הדף', 'מוגדרת', r.lang || '(חסרה)', !!r.lang);
      check('כותרת הלשונית', 'לא ריקה', r.title || '(ריקה)', !!r.title.trim());
      check('תמונות בלי alt', '0', r.imgs.slice(0, 5).join(', ') || '0', r.imgs.length === 0);
      check('שדות בלי תווית', '0', r.inputs.slice(0, 6).join(', ') || '0', r.inputs.length === 0);
      // Recommendations (recorded as findings, they do not fail the test).
      check('כפתורים וקישורים בלי שם (המלצה)', '0', r.buttons.slice(0, 4).join(' | ') || '0', r.buttons.length === 0 ? true : null);
      check('כותרת ראשית h1 (המלצה)', 'אחת לפחות', String(r.h1), r.h1 >= 1 ? true : null);
    });
  }

  test('the sign-in form works with the keyboard only', async ({ page, env, goal, check }) => {
    goal('אפשר להתחבר רק עם המקלדת: Tab בין השדות ו-Enter לשליחה');
    await open(page, env, '/auth/login');
    await page.locator('[data-test=email]').focus();
    await page.keyboard.type('nobody@example.com');
    await page.keyboard.press('Tab');
    const onPassword = await page.evaluate(() => document.activeElement?.getAttribute('data-test'));
    check('Tab מהמייל', 'עובר לסיסמה', onPassword || '(שום שדה)', onPassword === 'password');
    await page.keyboard.type('whatever1');
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-test=login-error]')).toBeVisible({ timeout: 10_000 });
    check('Enter שולח את הטופס', 'הטופס נשלח (הופיעה תשובה)', 'נשלח', true);
  });
});

/** Speed and stability of the page itself. */
test.describe('Toolshop – performance and stability @performance', () => {
  test('home page load time, size and errors', async ({ page, env, goal, check }) => {
    goal('דף הבית נטען מהר, בלי שגיאות JavaScript ובלי בקשות שנכשלו');
    const jsErrors: string[] = [];
    const failed: string[] = [];
    page.on('pageerror', (e) => jsErrors.push(e.message));
    // 401 from "who am I" is expected for a visitor who is not signed in.
    page.on('response', (r) => { if (r.status() >= 400 && !(r.status() === 401 && /\/users\/me/.test(r.url()))) failed.push(`${r.status()} ${r.url().slice(0, 90)}`); });
    await open(page, env);
    await productsShown(page);
    const t = await page.evaluate(() => {
      const n = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming;
      const res = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
      return { ttfb: Math.round(n.responseStart), dom: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd), requests: res.length, kb: Math.round(res.reduce((s, r) => s + (r.transferSize || 0), 0) / 1024) };
    });
    check('זמן עד הבייט הראשון', 'עד 1.5 שניות', `${t.ttfb} מ"ש`, t.ttfb < 1500);
    check('הדף מוכן (DOMContentLoaded)', 'עד 4 שניות', `${t.dom} מ"ש`, t.dom < 4000);
    check('טעינה מלאה', 'עד 8 שניות', `${t.load} מ"ש`, t.load < 8000);
    check('מספר הבקשות', 'עד 120', String(t.requests), t.requests <= 120);
    check('גודל ההורדה', 'עד 5MB', `${t.kb}KB`, t.kb < 5 * 1024);
    check('שגיאות JavaScript', 'אין', jsErrors.slice(0, 3).join(' | ') || 'אין', jsErrors.length === 0);
    check('בקשות שנכשלו', 'אין', failed.slice(0, 4).join(' | ') || 'אין', failed.length === 0);
  });

  test('API answers quickly under a small burst', async ({ request, env, goal, check }) => {
    goal('ה-API עונה לעשר בקשות במקביל, כולן מצליחות ובזמן סביר');
    const started = Date.now();
    const all = await Promise.all(Array.from({ length: 10 }, (_, i) => request.get(`${apiBase(env)}/products?page=${(i % 5) + 1}`)));
    const ms = Date.now() - started;
    const bad = all.filter((r) => r.status() !== 200).map((r) => r.status());
    check('כל הבקשות הצליחו', '10 × 200', bad.length ? `נכשלו: ${bad.join(', ')}` : '10 × 200', bad.length === 0);
    check('זמן לכל העשר', 'עד 6 שניות', `${ms} מ"ש`, ms < 6000);
  });
});

/** The phone layout. */
test.describe('Toolshop – mobile @mobile', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test('phone: menu button, readable grid, no sideways scrolling', async ({ page, env, goal, check }) => {
    goal('בטלפון: התפריט נפתח מכפתור, המוצרים בטור אחד, ואין גלילה הצידה');
    await open(page, env);
    await productsShown(page);
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check('גלילה הצידה', 'אין', wide > 0 ? `${wide}px רחב מדי` : 'אין', wide <= 0);
    const toggler = page.locator('.navbar-toggler');
    check('התפריט מוסתר', 'רק כפתור תפריט', (await page.locator('[data-test=nav-contact]').isVisible()) ? 'התפריט פתוח' : 'מוסתר', !(await page.locator('[data-test=nav-contact]').isVisible()));
    await toggler.click();
    await expect(page.locator('[data-test=nav-contact]')).toBeVisible();
    check('כפתור התפריט', 'פותח את התפריט', 'נפתח', true);
    const cols = await page.locator('[data-test=product-name]').evaluateAll((els) => new Set(els.slice(0, 4).map((e) => Math.round(e.getBoundingClientRect().left))).size);
    check('מוצרים בשורה', '1', String(cols), cols === 1);
  });
});

/** Basic security of the site and its API (read-only checks). */
test.describe('Toolshop – security basics @security', () => {
  test('HTTPS, API error details and CORS', async ({ page, request, env, goal, check }) => {
    goal('האתר ב-HTTPS, שגיאות ה-API לא חושפות פרטים פנימיים, ו-HTML שמוקלד בחיפוש לא רץ');
    check('האתר ב-HTTPS', 'https', new URL(env.siteUrl).protocol, new URL(env.siteUrl).protocol === 'https:');
    const r = await request.get(`${apiBase(env)}/products/%27`);
    const text = await r.text();
    check('שגיאה בלי פרטים פנימיים', 'בלי stack trace / SQL', `${r.status()} · ${text.slice(0, 80)}`, !/stack|trace|sqlstate|exception|vendor\//i.test(text));
    let alerted = false;
    page.on('dialog', async (d) => { alerted = true; await d.dismiss(); });
    await open(page, env);
    await page.fill('[data-test=search-query]', '<img src=x onerror=alert(1)>');
    await page.click('[data-test=search-submit]');
    await page.waitForTimeout(2500);
    check('קוד בתיבת החיפוש (XSS)', 'לא רץ', alerted ? 'רץ! הופיעה התראה' : 'לא רץ', !alerted);
  });
});

/** The same product, through the screen and through the API: the two layers agree. */
test.describe('Toolshop – UI and API agree @e2e', () => {
  test('prices and names on the screen match the API', async ({ page, request, env, goal, check }) => {
    goal('השמות והמחירים בעמוד הראשון של האתר זהים למה שה-API מחזיר');
    const api = (await (await request.get(`${apiBase(env)}/products?page=1`)).json()).data;
    await open(page, env);
    await productsShown(page);
    const names = (await page.locator('[data-test=product-name]').allInnerTexts()).map((s) => s.trim());
    const prices = (await page.locator('[data-test=product-price]').allInnerTexts()).map(money);
    const diff = names.map((n, i) => ({ n, ui: prices[i], api: api.find((p: any) => p.name === n)?.price })).filter((x) => x.api !== x.ui);
    check('התאמה בין המסך ל-API', 'כל המוצרים זהים', diff.map((d) => `${d.n}: מסך $${d.ui} / API $${d.api ?? 'לא נמצא'}`).join(' | ') || `${names.length} מוצרים זהים`, diff.length === 0);
  });
});
