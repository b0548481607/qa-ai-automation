/**
 * Opens one page in the system's own browser window, already signed in (the saved sign-in of the environment,
 * and on DEV the Vercel pass when one is set). Used for links to DEV, which a regular browser opens on the Vercel
 * sign-in page. The window stays open until it is closed. Nothing is saved back.
 *   OPEN_URL   - the page
 *   OPEN_STATE - the saved sign-in file (may be missing)
 *   OPEN_ENV   - dev / prod
 */
const fs = require('fs');
const { chromium } = require('playwright');

(async () => {
  const url = process.env.OPEN_URL, state = process.env.OPEN_STATE, envName = process.env.OPEN_ENV || 'dev';
  if (!/^https?:\/\//.test(url || '')) throw new Error('no page to open');
  // Installed Google Chrome: the corporate network blocks downloading Playwright's own Chromium.
  const channel = process.env.PW_CHANNEL === 'chromium' ? undefined : process.env.PW_CHANNEL || 'chrome';
  const browser = await chromium.launch({ headless: false, channel, args: ['--start-maximized'] });
  const context = await browser.newContext({ viewport: null, storageState: state && fs.existsSync(state) ? state : undefined });
  await require('../runner/vercel').applyBypass(context, envName).catch(() => {});
  const page = await context.newPage();
  await page.goto(url).catch(() => {});
  // Stays open until she closes the window.
  await new Promise((resolve) => browser.on('disconnected', resolve));
})().catch((e) => {
  console.error('  ✖ ' + e.message);
  process.exit(1);
});
