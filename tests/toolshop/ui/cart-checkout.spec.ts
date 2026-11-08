import { test, expect } from '../../../fixtures/test';
import { open, prepare, productsShown, login, workingAccount, money, round2 } from '../support';

test.beforeEach(async ({ page }) => prepare(page));

/** From the product page to a placed order: quantities, cart math, and every checkout step. */
test.describe('Toolshop – product, cart and checkout @checkout', () => {
  test('product page: details and quantity buttons', async ({ page, env, goal, check }) => {
    goal('דף מוצר מציג שם, מחיר ותיאור, וכפתורי הכמות עובדים (לא יורדים מתחת ל-1)');
    await open(page, env);
    const first = (await productsShown(page)).first();
    const listName = (await first.innerText()).trim();
    const listPrice = money(await page.locator('[data-test=product-price]').first().innerText());
    await first.click();
    await expect(page.locator('[data-test=add-to-cart]')).toBeVisible();
    check('שם המוצר', listName, (await page.locator('[data-test=product-name]').innerText()).trim(), (await page.locator('[data-test=product-name]').innerText()).trim() === listName);
    const unit = money(await page.locator('[data-test=unit-price]').innerText());
    check('מחיר כמו ברשימה', `$${listPrice}`, `$${unit}`, unit === listPrice);
    const desc = (await page.locator('[data-test=product-description]').innerText()).trim();
    check('תיאור', 'לא ריק', `${desc.length} תווים`, desc.length > 20);
    const qty = page.locator('[data-test=quantity]');
    await page.click('[data-test=increase-quantity]');
    await page.click('[data-test=increase-quantity]');
    check('אחרי שתי לחיצות על +', '3', await qty.inputValue(), (await qty.inputValue()) === '3');
    for (let i = 0; i < 4; i++) await page.click('[data-test=decrease-quantity]');
    check('אחרי 4 לחיצות על −', '1 (לא פחות)', await qty.inputValue(), (await qty.inputValue()) === '1');
  });

  test('cart: quantities, line totals and total add up', async ({ page, env, goal, check }) => {
    goal('העגלה מחשבת נכון: כל שורה = מחיר × כמות, והסכום = סכום השורות. גם המונה בתפריט נכון');
    await open(page, env);
    const products = page.locator('[data-test=product-name]');
    await productsShown(page);
    for (const [i, qty] of [[0, 2], [1, 1]] as const) {
      await open(page, env);
      await productsShown(page);
      await products.nth(i).click();
      await expect(page.locator('[data-test=add-to-cart]')).toBeEnabled();
      // The + button (typing into the box is not always picked up by the page).
      for (let k = 1; k < qty; k++) await page.click('[data-test=increase-quantity]');
      // Wait for the shop to confirm ("Product added to shopping cart") before going on.
      const added = page.locator('[role=alert], .toast').filter({ hasText: /added|hinzugef|ajout|añadido|toegevoegd|eklendi/i }).first();
      await page.click('[data-test=add-to-cart]');
      await expect(added).toBeVisible({ timeout: 20_000 });
      await expect(page.locator('[data-test=cart-quantity]')).toBeVisible();
      await page.waitForTimeout(1500);
    }
    const badge = (await page.locator('[data-test=cart-quantity]').innerText()).trim();
    await page.click('[data-test=nav-cart]');
    await expect(page.locator('[data-test=cart-total]')).toBeVisible();
    const rows = page.locator('tbody tr');
    let sum = 0;
    for (let i = 0; i < (await rows.count()); i++) {
      const r = rows.nth(i);
      const q = Number(await r.locator('[data-test=product-quantity]').inputValue());
      const unit = money(await r.locator('[data-test=product-price]').innerText());
      const line = money(await r.locator('[data-test=line-price]').innerText());
      check(`שורה ${i + 1}: ${(await r.locator('[data-test=product-title]').innerText()).trim()}`, `$${round2(unit * q)}`, `$${line}`, round2(unit * q) === line);
      sum += line;
    }
    const qtys = await rows.locator('[data-test=product-quantity]').evaluateAll((els) => els.map((e: any) => Number(e.value)));
    check('המונה בתפריט', `${qtys.reduce((a, b) => a + b, 0)} (סך הכמויות בעגלה)`, badge, Number(badge) === qtys.reduce((a, b) => a + b, 0));
    check('שורות בעגלה', '2 מוצרים', String(qtys.length), qtys.length === 2);
    const total = money(await page.locator('[data-test=cart-total]').innerText());
    check('סכום העגלה', `$${round2(sum)}`, `$${total}`, round2(sum) === total);
    // Changing a quantity in the cart recalculates the total.
    const q1 = rows.first().locator('[data-test=product-quantity]');
    await q1.fill('4');
    await q1.press('Tab');
    await page.waitForTimeout(2000);
    const unit1 = money(await rows.first().locator('[data-test=product-price]').innerText());
    const line1 = money(await rows.first().locator('[data-test=line-price]').innerText());
    check('שינוי כמות ל-4 בעגלה', `$${round2(unit1 * 4)}`, `$${line1}`, round2(unit1 * 4) === line1);
  });

  test('full checkout as the demo customer', async ({ page, env, goal, check, note }) => {
    goal('קנייה מלאה: עגלה → התחברות → כתובת → תשלום → אישור הזמנה');
    note('האתר הוא חנות תרגול ציבורית: ההזמנה לא אמיתית ואין בה תשלום.');
    const who = await workingAccount(env);
    await login(page, env, who);
    await open(page, env);
    await (await productsShown(page)).first().click();
    await page.click('[data-test=add-to-cart]');
    await expect(page.locator('[data-test=cart-quantity]')).toBeVisible();
    await page.click('[data-test=nav-cart]');
    await page.click('[data-test=proceed-1]');
    const signedIn = page.getByText(new RegExp(`${who.name}|already logged in`, 'i')).first();
    check('שלב ההתחברות', 'מזהה את הלקוח', (await signedIn.innerText().catch(() => '(לא זוהה)')).slice(0, 80), await signedIn.isVisible().catch(() => false));
    await page.click('[data-test=proceed-2]');
    // Address: whatever the saved address left empty.
    const fill = async (sel: string, v: string) => { const el = page.locator(sel); if (await el.count() && !(await el.inputValue().catch(() => 'x'))) await el.fill(v); };
    await expect(page.locator('[data-test=street]')).toBeVisible();
    const country = page.locator('[data-test=country]');
    if ((await country.evaluate((e) => e.tagName)) === 'SELECT') { if (!(await country.inputValue())) await country.selectOption({ index: 1 }); }
    else await fill('[data-test=country]', 'Austria');
    await fill('[data-test=postal_code]', '1010');
    await fill('[data-test=house_number]', '1');
    await fill('[data-test=street]', 'Test street 98');
    await fill('[data-test=city]', 'Vienna');
    await fill('[data-test=state]', 'Vienna');
    await expect(page.locator('[data-test=proceed-3]')).toBeEnabled({ timeout: 10_000 });
    await page.click('[data-test=proceed-3]');
    await page.selectOption('[data-test=payment-method]', 'cash-on-delivery');
    await page.click('[data-test=finish]');
    const ok = page.locator('.help-block, [data-test=payment-success-message], .alert-success').first();
    await expect(ok).toBeVisible({ timeout: 30_000 });
    check('אישור תשלום', 'הודעת הצלחה', (await ok.innerText()).trim().slice(0, 80), /success/i.test(await ok.innerText()));
    // After "Payment was successful" the same button becomes "Confirm", which places the order.
    await page.getByRole('button', { name: /confirm/i }).click({ timeout: 15_000 });
    const done = page.getByText(/invoice number|thanks for your order/i).first();
    await expect(done).toBeVisible({ timeout: 30_000 });
    check('אישור הזמנה', 'מספר חשבונית', (await done.innerText()).trim().slice(0, 100), true);
  });
});
