import { test, expect } from '../../fixtures/test';

/**
 * A demo suite that runs out of the box (`npm run test:demo`) against Playwright's public practice app.
 * It shows the same reporting style as the real suites: a goal, readable checks with expected / actual, and notes,
 * which the Hebrew report (runner/public/he-report.html) turns into a clear table.
 */
const APP = 'https://demo.playwright.dev/todomvc/';

test.describe('דוגמה: רשימת משימות @demo', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(APP);
  });

  test('הוספת משימות ומונה המשימות @demo', async ({ page, goal, check }) => {
    goal('אפשר להוסיף משימות, והמונה מראה כמה משימות פתוחות');
    const input = page.getByPlaceholder('What needs to be done?');
    for (const t of ['לבדוק את דף הבית', 'לפתוח באג', 'לבדוק שוב אחרי תיקון']) {
      await input.fill(t);
      await input.press('Enter');
    }
    const count = await page.getByTestId('todo-item').count();
    check('מספר המשימות ברשימה', '3', String(count), count === 3);
    const counter = (await page.getByTestId('todo-count').innerText()).trim();
    check('המונה', '3 items left', counter, counter === '3 items left');
  });

  test('סימון משימה כבוצעה וסינון @demo', async ({ page, goal, check, note }) => {
    goal('משימה שסומנה כבוצעה עוברת לסינון "Completed" ויוצאת מ-"Active"');
    const input = page.getByPlaceholder('What needs to be done?');
    for (const t of ['משימה א', 'משימה ב']) {
      await input.fill(t);
      await input.press('Enter');
    }
    await page.getByTestId('todo-item').filter({ hasText: 'משימה א' }).getByRole('checkbox').check();
    await page.getByRole('link', { name: 'Active' }).click();
    const active = await page.getByTestId('todo-item').allInnerTexts();
    check('בסינון Active', 'רק "משימה ב"', active.join(', ') || '(ריק)', active.length === 1 && active[0].includes('משימה ב'));
    await page.getByRole('link', { name: 'Completed' }).click();
    const done = await page.getByTestId('todo-item').allInnerTexts();
    check('בסינון Completed', 'רק "משימה א"', done.join(', ') || '(ריק)', done.length === 1 && done[0].includes('משימה א'));
    note('בדיקה לקריאה בלבד: הנתונים נשמרים רק בדפדפן של הבדיקה.');
  });

  test('אין שגיאות בדף @demo', async ({ page, goal, check }) => {
    goal('הדף עולה בלי שגיאות JavaScript');
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.reload();
    await expect(page.getByPlaceholder('What needs to be done?')).toBeVisible();
    check('שגיאות JavaScript', 'אין', errors.length ? errors.join(' | ') : 'אין', errors.length === 0);
  });
});
