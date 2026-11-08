import { test, expect } from '../../../fixtures/test';
import { apiBase, apiToken, workingAccount, DEMO, round2 } from '../support';

/** Sign-in, protected endpoints and the shopping cart, through the API only. */
test.describe('Toolshop API – auth and cart @api', () => {
  test('login: a token for the right password, 401 for a wrong one', async ({ request, env, goal, check }) => {
    goal('התחברות דרך ה-API: סיסמה נכונה מחזירה טוקן, סיסמה שגויה מחזירה 401 בלי טוקן');
    const base = apiBase(env);
    const who = await workingAccount(env);
    const ok = await request.post(`${base}/users/login`, { data: { email: who.email, password: who.password } });
    const j = await ok.json();
    check('סיסמה נכונה', '200 + access_token', `${ok.status()} · ${j.access_token ? 'יש טוקן' : 'אין טוקן'}`, ok.status() === 200 && !!j.access_token);
    check('סוג הטוקן', 'bearer, עם תוקף', `${j.token_type} · ${j.expires_in} שניות`, /bearer/i.test(j.token_type || '') && j.expires_in > 0);
    // A wrong password on the second demo customer (wrong passwords lock an account).
    const bad = await request.post(`${base}/users/login`, { data: { email: DEMO.customer2.email, password: 'wrong-password' } });
    const b = await bad.json().catch(() => ({}));
    check('סיסמה שגויה', '401 בלי טוקן (או חשבון נעול)', `${bad.status()} · ${b.access_token ? 'יש טוקן!' : 'אין טוקן'}`, [401, 423].includes(bad.status()) && !b.access_token);
    const empty = await request.post(`${base}/users/login`, { data: {} });
    check('בלי פרטים', 'שגיאה (4xx)', String(empty.status()), empty.status() >= 400 && empty.status() < 500);
  });

  test('a protected endpoint needs a valid token', async ({ request, env, goal, check }) => {
    goal('הפרופיל שלי (/users/me) נפתח רק עם טוקן תקין, ומחזיר את המשתמש שהתחבר');
    const base = apiBase(env);
    const none = await request.get(`${base}/users/me`);
    check('בלי טוקן', '401', String(none.status()), none.status() === 401);
    const forged = await request.get(`${base}/users/me`, { headers: { Authorization: 'Bearer not.a.real.token' } });
    check('טוקן מזויף', '401', String(forged.status()), forged.status() === 401);
    const token = await apiToken(request, env);
    const me = await request.get(`${base}/users/me`, { headers: { Authorization: `Bearer ${token}` } });
    const j = await me.json();
    const who = await workingAccount(env);
    check('עם טוקן', '200 והמשתמש הנכון', `${me.status()} · ${j.email}`, me.status() === 200 && j.email === who.email);
    check('בלי סיסמה בתשובה', 'אין שדה password', Object.keys(j).includes('password') ? 'יש password!' : 'אין', !('password' in j));
  });

  test('cart: create, add, change quantity, total, remove', async ({ request, env, goal, check }) => {
    goal('עגלה שלמה דרך ה-API: יצירה, הוספת מוצרים, עדכון כמות, סכום נכון, והסרה');
    const base = apiBase(env);
    const products = (await (await request.get(`${base}/products?page=1`)).json()).data.filter((p: any) => p.in_stock && !p.is_rental).slice(0, 2);
    const created = await request.post(`${base}/carts`);
    const cartId = (await created.json()).id;
    check('יצירת עגלה', '201 + מזהה', `${created.status()} · ${cartId || 'אין מזהה'}`, created.status() < 300 && !!cartId, { hard: true });
    for (const [i, p] of products.entries()) {
      const add = await request.post(`${base}/carts/${cartId}`, { data: { product_id: p.id, quantity: i + 1 } });
      check(`הוספת ${p.name} × ${i + 1}`, 'הצליח', String(add.status()), add.ok());
    }
    let cart = await (await request.get(`${base}/carts/${cartId}`)).json();
    check('מספר השורות בעגלה', String(products.length), String(cart.cart_items?.length), cart.cart_items?.length === products.length);
    const expected = round2(products.reduce((s: number, p: any, i: number) => s + p.price * (i + 1), 0));
    const actual = round2(cart.cart_items.reduce((s: number, it: any) => s + it.product.price * it.quantity, 0));
    check('סכום העגלה', `$${expected}`, `$${actual}`, actual === expected);
    const upd = await request.put(`${base}/carts/${cartId}/product/quantity`, { data: { product_id: products[0].id, quantity: 5 } });
    cart = await (await request.get(`${base}/carts/${cartId}`)).json();
    const q = cart.cart_items.find((it: any) => it.product_id === products[0].id)?.quantity;
    check('עדכון כמות ל-5', '5', `${upd.status()} · ${q}`, upd.ok() && q === 5);
    const del = await request.delete(`${base}/carts/${cartId}/product/${products[0].id}`);
    cart = await (await request.get(`${base}/carts/${cartId}`)).json();
    check('הסרת מוצר', 'נשארה שורה אחת', `${del.status()} · ${cart.cart_items.length} שורות`, del.ok() && cart.cart_items.length === products.length - 1);
    const bogus = await request.post(`${base}/carts/${cartId}`, { data: { product_id: '01NOTAREALPRODUCTID0000000', quantity: 1 } });
    check('הוספת מוצר שלא קיים', 'שגיאה (4xx)', String(bogus.status()), bogus.status() >= 400 && bogus.status() < 500);
    await request.delete(`${base}/carts/${cartId}`);
  });

  test('invoices of the signed-in customer only', async ({ request, env, goal, check }) => {
    goal('החשבוניות חוזרות רק עם טוקן, ורק של הלקוח שהתחבר');
    const base = apiBase(env);
    const none = await request.get(`${base}/invoices`);
    check('בלי טוקן', '401', String(none.status()), none.status() === 401);
    const token = await apiToken(request, env);
    const me = await (await request.get(`${base}/users/me`, { headers: { Authorization: `Bearer ${token}` } })).json();
    const r = await request.get(`${base}/invoices`, { headers: { Authorization: `Bearer ${token}` } });
    const j = await r.json();
    const list = j.data || [];
    const foreign = list.filter((inv: any) => inv.user_id && inv.user_id !== me.id);
    check('החשבוניות שלי', '200, בלי חשבוניות של אחרים', `${r.status()} · ${list.length} חשבוניות · ${foreign.length} של אחרים`, r.status() === 200 && foreign.length === 0);
  });
});
