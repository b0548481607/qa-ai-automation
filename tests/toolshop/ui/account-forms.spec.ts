import { test, expect } from '../../../fixtures/test';
import { open, prepare, login, workingAccount, DEMO } from '../support';

test.beforeEach(async ({ page }) => prepare(page));

/** Sign-in, sign-out and form validation (positive and negative cases). */
test.describe('Toolshop – account and forms @auth', () => {
  test('sign in, see my account, sign out', async ({ page, env, goal, check }) => {
    goal('לקוח מתחבר, רואה את השם שלו ואת "החשבון שלי", ומתנתק');
    const who = await workingAccount(env);
    await login(page, env, who);
    check('אחרי ההתחברות', 'דף החשבון', new URL(page.url()).pathname, /\/account/.test(page.url()));
    const name = (await page.locator('[data-test=nav-menu]').innerText()).trim();
    check('השם בתפריט', who.name || '', name, !!who.name && name.includes(who.name));
    await page.click('[data-test=nav-menu]');
    await page.click('[data-test=nav-sign-out]');
    await expect(page.locator('[data-test=nav-sign-in]')).toBeVisible();
    check('אחרי ההתנתקות', 'כפתור "Sign in" חזר', 'חזר', true);
  });

  for (const [label, email, password] of [
    // The second demo customer: wrong passwords lock an account, so the main one (used by other tests) is never tried.
    ['wrong password', DEMO.customer2.email, 'not-the-password'],
    ['unknown email', 'nobody-here@example.com', 'welcome01'],
  ] as const) {
    test(`sign in is refused: ${label}`, async ({ page, env, goal, check }) => {
      goal(`התחברות עם ${label === 'wrong password' ? 'סיסמה שגויה' : 'מייל שלא קיים'} נדחית עם הודעה ברורה`);
      await open(page, env, '/auth/login');
      await page.fill('[data-test=email]', email);
      await page.fill('[data-test=password]', password);
      await page.click('[data-test=login-submit]');
      const err = page.locator('[data-test=login-error]');
      await expect(err).toBeVisible({ timeout: 30_000 });
      check('הודעת שגיאה', 'סיסמה שגויה או חשבון נעול', (await err.innerText()).trim(), /invalid|locked/i.test(await err.innerText()));
      check('נשארים בדף ההתחברות', '/auth/login', new URL(page.url()).pathname, /\/auth\/login/.test(page.url()));
    });
  }

  test('sign-in form validation', async ({ page, env, goal, check }) => {
    goal('טופס ההתחברות לא נשלח ריק או עם מייל לא תקין, ומסביר מה חסר');
    await open(page, env, '/auth/login');
    await page.click('[data-test=login-submit]');
    const emailErr = page.locator('[data-test=email-error]');
    const passErr = page.locator('[data-test=password-error]');
    await expect(emailErr).toBeVisible();
    check('מייל ריק', 'הודעה', (await emailErr.innerText()).trim(), (await emailErr.innerText()).trim().length > 0);
    check('סיסמה ריקה', 'הודעה', (await passErr.innerText().catch(() => '(אין)')).trim(), await passErr.isVisible());
    await page.fill('[data-test=email]', 'not-an-email');
    await page.click('[data-test=login-submit]');
    check('מייל לא תקין', 'הודעה על פורמט', (await emailErr.innerText()).trim(), /format|invalid|valid/i.test(await emailErr.innerText()));
  });

  test('registration form rejects bad input', async ({ page, env, goal, check }) => {
    goal('טופס ההרשמה מסמן את כל שדות החובה כשהוא נשלח ריק, ודוחה סיסמה חלשה');
    await open(page, env, '/auth/register');
    await page.click('[data-test=register-submit]');
    const errors = page.locator('[data-test$=-error]');
    await expect(errors.first()).toBeVisible();
    const fields = await errors.evaluateAll((els) => els.filter((e: any) => e.offsetParent).map((e) => e.getAttribute('data-test')!.replace('-error', '')));
    check('שדות חובה מסומנים', 'לפחות 6 שדות', fields.join(', '), fields.length >= 6);
    await page.fill('[data-test=password]', '123');
    await page.click('[data-test=register-submit]');
    const pass = page.locator('[data-test=password-error]');
    check('סיסמה חלשה', 'הודעה על הסיסמה', (await pass.innerText().catch(() => '(אין הודעה)')).trim().slice(0, 100), await pass.isVisible());
  });

  test('contact form validation', async ({ page, env, goal, check }) => {
    goal('טופס יצירת הקשר דורש את כל השדות, מייל תקין והודעה ארוכה מספיק');
    await open(page, env, '/contact');
    await page.click('[data-test=contact-submit]');
    const errs = page.locator('[data-test$=-error]');
    await expect(errs.first()).toBeVisible();
    const shown = await errs.evaluateAll((els) => els.filter((e: any) => e.offsetParent).map((e) => e.getAttribute('data-test')));
    check('שליחה ריקה', 'הודעות לשדות החובה', shown.join(', '), shown.length >= 2);
    await page.fill('[data-test=first-name]', 'Test');
    await page.fill('[data-test=last-name]', 'User');
    await page.fill('[data-test=email]', 'bad-email');
    await page.fill('[data-test=message]', 'short');
    await page.click('[data-test=contact-submit]');
    check('מייל לא תקין', 'הודעה', (await page.locator('[data-test=email-error]').innerText().catch(() => '(אין)')).trim(), await page.locator('[data-test=email-error]').isVisible());
    check('הודעה קצרה מדי', 'הודעה', (await page.locator('[data-test=message-error]').innerText().catch(() => '(אין)')).trim(), await page.locator('[data-test=message-error]').isVisible());
  });
});
