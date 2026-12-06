import { test as base, expect, Page, BrowserContext } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { currentEnv, EnvConfig } from '../config/environments';

const { applyBypass } = require('../runner/vercel');

const LANG_HE: Record<string, string> = { en: 'אנגלית', it: 'איטלקית', es: 'ספרדית', fr: 'צרפתית', ru: 'רוסית', ar: 'ערבית', he: 'עברית' };

/** Hebrew words in a text (for "no Hebrew left in a page that should be in another language"). */
export const findHebrew = (text: string) => (text.match(/[֐-׿][֐-׿\s'"״׳-]*/g) || []).map((s) => s.trim()).filter((s) => s.length > 1);

export type TestData = any;

/**
 * Opens the site of this context in a language and a currency: the NEXT_LOCALE cookie (Next.js sites) and a
 * "currency" cookie. Change this to however the site under test keeps them.
 */
export async function setSiteLanguage(context: BrowserContext, env: EnvConfig, lang?: string, currency?: string) {
  const host = new URL(env.siteUrl).host;
  if (lang) await context.addCookies([{ name: 'NEXT_LOCALE', value: lang, domain: host, path: '/' }]);
  if (currency) await context.addCookies([{ name: 'currency', value: currency, domain: host, path: '/' }]);
}

function loadData(): TestData {
  const file = path.join(__dirname, '..', 'data', 'test-data.json');
  const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : {};
  data.defaults ||= {};
  // One language of a multi-language run: the site is expected in that language.
  if (process.env.TEST_LANG) data.defaults.expectedLanguage = process.env.TEST_LANG;
  // A currency chosen for this run: the site is switched to it, so that is what is expected.
  if (process.env.TEST_CURRENCY) data.defaults.expectedCurrency = process.env.TEST_CURRENCY;
  return data;
}

type Fixtures = {
  /** Live screenshots of every page opened and every step (automatic). */
  liveShots: void;
  env: EnvConfig;
  data: TestData;
  /** Adds a note from test-data.json to the HTML report of the current test. */
  note: (text?: string) => void;
  /** What this test wants to see, in plain Hebrew (shown above the checks table). */
  goal: (text: string) => void;
  /**
   * One row of the results table: what was checked, what was expected, what actually came out.
   * ok=null records it without failing (e.g. nothing to check). hard=true stops the test on failure.
   */
  check: (label: string, expected: string, actual: string, ok: boolean | null, opts?: { hard?: boolean }) => void;
  /** Soft-asserts the visible UI text contains no Hebrew (whenever the site is expected in a language other than Hebrew). */
  expectNoHebrew: (page: Page, scope?: string, ignore?: string[]) => Promise<void>;
  /** DEV only: opens the Vercel-protected sites without a Vercel login when a bypass secret is set. */
  vercelBypass: void;
  /** A language / currency chosen for the run: the site's language cookie and saved currency, so every page opens in them. */
  siteLanguage: void;
};

export const test = base.extend<Fixtures>({
  env: async ({}, use) => use(currentEnv()),
  vercelBypass: [
    async ({ context, env }, use) => {
      await applyBypass(context, env.name);
      await use();
    },
    { auto: true },
  ],
  siteLanguage: [
    async ({ context, env }, use) => {
      await setSiteLanguage(context, env, process.env.TEST_LANG, process.env.TEST_CURRENCY);
      await use();
    },
    { auto: true },
  ],
  /**
   * Live screenshots: every page the test opens, and the screen after every step, become pictures of the result
   * (named "📸 ..."), so what the test saw can be looked at without opening the site. Up to 40 per test.
   */
  liveShots: [
    async ({ page }, use, testInfo) => {
      const MAX = 40;
      let n = 0, chain: Promise<void> = Promise.resolve(), prevStep = '', lastLabel = '';
      const shoot = (label: string) => {
        if (n >= MAX || page.isClosed() || label === lastLabel) return;
        lastLabel = label;
        const no = ++n;
        chain = chain.then(async () => {
          const num = String(no).padStart(2, '0');
          const file = testInfo.outputPath(`live-${num}.png`);
          const ok = await page.screenshot({ path: file, timeout: 8000 }).then(() => true, () => false);
          if (ok) fs.writeFileSync(testInfo.outputPath(`live-${num}.txt`), label);
          if (ok) await testInfo.attach(`📸 ${num} ${label}`.slice(0, 180), { path: file, contentType: 'image/png' }).catch(() => {});
        });
      };
      const path = (u: string) => { try { const x = new URL(u); return decodeURIComponent(x.pathname + x.search).slice(0, 120); } catch { return u.slice(0, 120); } };
      page.on('load', () => shoot(`נפתח הדף ${path(page.url())}`));
      // A step written by the test: the screen as the previous step left it.
      const push = testInfo.annotations.push.bind(testInfo.annotations);
      testInfo.annotations.push = (...items: any[]) => {
        for (const a of items) {
          if (a?.type === 'צעד') { if (prevStep) shoot(`אחרי: ${prevStep}`); prevStep = String(a.description || ''); }
          if (a?.type === 'בדיקה') { try { const c = JSON.parse(a.description); if (c.ok === null) shoot(`לבדוק בעין: ${c.label}`); } catch {} }
        }
        return push(...items);
      };
      await use();
      if (!page.isClosed()) { shoot(prevStep ? `אחרי: ${prevStep}` : 'המסך בסוף הבדיקה'); }
      await chain.catch(() => {});
    },
    { auto: true },
  ],
  data: async ({}, use) => use(loadData()),
  note: async ({}, use, testInfo) => {
    await use((text?: string) => {
      if (text && text.trim()) testInfo.annotations.push({ type: 'הערה', description: text });
    });
  },
  goal: async ({}, use, testInfo) => {
    await use((text: string) => {
      testInfo.annotations.push({ type: 'מטרה', description: text });
    });
  },
  check: async ({}, use, testInfo) => {
    await use((label, expected, actual, ok, opts = {}) => {
      testInfo.annotations.push({ type: 'בדיקה', description: JSON.stringify({ label, expected, actual, ok }) });
      if (ok === null) return;
      const message = `${label}: expected ${expected}, got ${actual}`;
      if (opts.hard) expect(ok, message).toBe(true);
      else expect.soft(ok, message).toBe(true);
    });
  },
  expectNoHebrew: async ({ data, check }, use) => {
    await use(async (page: Page, scope = 'body', ignore: string[] = []) => {
      const lang = data.defaults.expectedLanguage;
      if (!lang || lang === 'he') return;
      const text = await page.locator(scope).first().innerText();
      const hits = findHebrew(text).filter((h) => !ignore.some((i) => h.includes(i)));
      check('אין עברית בדף', `כל הטקסט ב${LANG_HE[lang] || lang}`,hits.length ? `נמצאה עברית: ${hits.slice(0, 6).join(' | ')}` : 'לא נמצאה עברית', hits.length === 0);
    });
  },
});

test.beforeEach(async ({ env }, testInfo) => {
  testInfo.annotations.push({ type: 'סביבה', description: env.label });
});

export { expect };
