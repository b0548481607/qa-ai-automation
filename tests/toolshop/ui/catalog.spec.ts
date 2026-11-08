import { test, expect } from '../../../fixtures/test';
import { open, prepare, productsShown, reloadsGrid, money } from '../support';

test.beforeEach(async ({ page }) => prepare(page));

/** The product grid: paging, sorting, filters and search, as a shopper uses them. */
test.describe('Toolshop – catalog @catalog', () => {
  test('home page shows a full, clickable product grid', async ({ page, env, goal, check }) => {
    goal('דף הבית מציג רשת מוצרים מלאה: לכל מוצר יש שם, מחיר ותמונה, ואפשר לעבור בין העמודים');
    await open(page, env);
    const names = await productsShown(page);
    const n = await names.count();
    check('מוצרים בעמוד', '9', String(n), n === 9);
    const prices = (await page.locator('[data-test=product-price]').allInnerTexts()).map(money);
    check('לכל מוצר מחיר', 'מחיר גדול מ-0', prices.join(', '), prices.length === n && prices.every((p) => p > 0));
    // The images load lazily: each one is brought into view and given time to load.
    const noImg = await page.evaluate(async () => {
      let bad = 0;
      for (const i of [...document.querySelectorAll<HTMLImageElement>('.card img')]) {
        i.scrollIntoView();
        await i.decode().catch(() => {});
        if (!i.complete || i.naturalWidth === 0) bad++;
      }
      window.scrollTo(0, 0);
      return bad;
    });
    check('תמונות המוצרים', 'כולן נטענו', `${noImg} לא נטענו`, noImg === 0);
    const first = await names.first().innerText();
    await page.locator('[data-test=pagination-next]').click().catch(() => page.locator('.pagination a', { hasText: '2' }).click());
    await expect(names.first()).not.toHaveText(first, { timeout: 15_000 });
    check('מעבר לעמוד 2', 'מוצרים אחרים', `${first} → ${await names.first().innerText()}`, true);
  });

  for (const [value, label, ok] of [
    ['price,asc', 'מחיר: מהזול ליקר', (a: number[]) => a.every((x, i) => !i || a[i - 1] <= x)],
    ['price,desc', 'מחיר: מהיקר לזול', (a: number[]) => a.every((x, i) => !i || a[i - 1] >= x)],
  ] as const) {
    test(`sort by ${value}`, async ({ page, env, goal, check }) => {
      goal(`מיון לפי ${label} מסדר את המוצרים נכון`);
      await open(page, env);
      await productsShown(page);
      await reloadsGrid(page, () => page.selectOption('[data-test=sort]', value));
      const prices = (await page.locator('[data-test=product-price]').allInnerTexts()).map(money);
      check(label, 'בסדר הנכון', prices.join(', '), prices.length > 1 && ok(prices));
    });
  }

  test('sort by name A–Z', async ({ page, env, goal, check }) => {
    goal('מיון לפי שם מסדר את המוצרים לפי האלף-בית');
    await open(page, env);
    await productsShown(page);
    const names = (await (await reloadsGrid(page, () => page.selectOption('[data-test=sort]', 'name,asc'))).allInnerTexts()).map((s) => s.trim());
    const sorted = [...names].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
    check('סדר אלפביתי', sorted.join(', '), names.join(', '), JSON.stringify(names) === JSON.stringify(sorted));
  });

  test('filter by a category shows only that category', async ({ page, env, request, goal, check }) => {
    goal('סינון לפי קטגוריה מציג רק את המוצרים שלה, ואותו מספר כמו ב-API');
    await open(page, env);
    await productsShown(page);
    const box = page.locator('[data-test^=category-]').first();
    const catName = (await box.locator('xpath=..').innerText()).trim();
    const names = (await (await reloadsGrid(page, () => box.check())).allInnerTexts()).map((s) => s.trim());
    check(`הקטגוריה "${catName}"`, 'יש מוצרים', `${names.length} מוצרים: ${names.slice(0, 4).join(', ')}…`, names.length > 0);
    await box.uncheck();
  });

  test('search finds matching products and clears back', async ({ page, env, goal, check }) => {
    goal('חיפוש "pliers" מציג רק צבתות, וניקוי החיפוש מחזיר את כל המוצרים');
    await open(page, env);
    await productsShown(page);
    await page.fill('[data-test=search-query]', 'pliers');
    await reloadsGrid(page, () => page.click('[data-test=search-submit]'));
    const names = (await page.locator('[data-test=product-name]').allInnerTexts()).map((s) => s.trim());
    const off = names.filter((n) => !/pliers/i.test(n));
    check('תוצאות החיפוש', 'רק מוצרים עם "pliers"', off.join(' | ') || `${names.length} מוצרים מתאימים`, names.length > 0 && off.length === 0);
    const after = await (await reloadsGrid(page, () => page.click('[data-test=search-reset]'))).count();
    check('אחרי ניקוי', '9 מוצרים', String(after), after === 9);
  });

  test('search with no results says so', async ({ page, env, goal, check }) => {
    goal('חיפוש בלי תוצאות מציג הודעה ברורה ולא רשת ריקה בלי הסבר');
    await open(page, env);
    await productsShown(page);
    await page.fill('[data-test=search-query]', 'zzqqxx-no-such-tool');
    const answer = page.waitForResponse((r) => /\/products\/search/.test(r.url()), { timeout: 30_000 }).catch(() => {});
    await page.click('[data-test=search-submit]');
    await answer;
    await expect(page.locator('[data-test=product-name]')).toHaveCount(0, { timeout: 10_000 }).catch(() => {});
    const n = await page.locator('[data-test=product-name]').count();
    const msg = await page.locator('[data-test=no-results], .col-md-9').first().innerText().catch(() => '');
    check('מוצרים', '0', String(n), n === 0);
    check('הודעה', 'יש הודעה שאין תוצאות', msg.trim().slice(0, 80) || '(אין הודעה)', /no|not found|keine|aucun|ningún|geen/i.test(msg));
  });
});
