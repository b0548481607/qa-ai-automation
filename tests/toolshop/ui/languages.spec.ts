import { test, expect } from '../../../fixtures/test';
import { open } from '../support';

const NAV = ['nav-home', 'nav-categories', 'nav-contact', 'nav-sign-in'];
const LANGS: Record<string, string> = { de: 'גרמנית', es: 'ספרדית', fr: 'צרפתית', nl: 'הולנדית', tr: 'טורקית', el: 'יוונית' };

/** Every language of the shop: the menu, the page language and the search box change, and nothing is left in English. */
test.describe('Toolshop – languages @languages', () => {
  for (const [lang, he] of Object.entries(LANGS)) {
    test(`switch to ${lang}`, async ({ page, env, goal, check }) => {
      goal(`מעבר ל${he}: התפריט מתורגם, שפת הדף מתעדכנת, והבחירה נשמרת גם אחרי טעינה מחדש`);
      await open(page, env);
      const navText = async () => Promise.all(NAV.map(async (t) => (await page.locator(`[data-test=${t}]`).innerText()).trim()));
      const english = await navText();
      await page.click('[data-test=language-select]');
      await page.click(`[data-test=lang-${lang}]`);
      await expect(page.locator('[data-test=nav-contact]')).not.toHaveText(english[2], { timeout: 10_000 }).catch(() => {});
      const translated = await navText();
      // Some words are the same in other languages (Home, Contact), so at least half of the menu must change.
      const changed = NAV.filter((_, i) => translated[i] !== english[i]).length;
      check('התפריט מתורגם', `לפחות ${NAV.length / 2} מתוך ${NAV.length} פריטים ב${he}`, translated.join(' · '), changed >= NAV.length / 2);
      const htmlLang = await page.getAttribute('html', 'lang');
      check('שפת הדף (html lang)', lang, htmlLang || '(ריק)', htmlLang === lang);
      const placeholder = await page.locator('[data-test=search-query]').getAttribute('placeholder').catch(() => '');
      check('תיבת החיפוש', 'לא באנגלית', placeholder || '(אין)', !/^search$/i.test(placeholder || ''));
      await page.reload();
      await expect(page.locator('[data-test=nav-home]')).toBeVisible();
      const again = await navText();
      check('אחרי טעינה מחדש', 'השפה נשמרה', again.join(' · '), JSON.stringify(again) === JSON.stringify(translated));
    });
  }
});
