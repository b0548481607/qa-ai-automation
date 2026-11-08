import { test, expect } from '../../../fixtures/test';
import { apiBase, shapeProblems, PRODUCT_SHAPE, round2 } from '../support';

/** The catalog API: contract, paging, sorting, search, filters and errors. */
test.describe('Toolshop API – products @api', () => {
  test('product list: status, contract and paging fields', async ({ request, env, goal, check }) => {
    goal('רשימת המוצרים חוזרת תקינה: סטטוס 200, JSON, שדות הדפדוף, וכל מוצר בנוי לפי החוזה');
    const started = Date.now();
    const r = await request.get(`${apiBase(env)}/products?page=1`);
    const ms = Date.now() - started;
    check('סטטוס', '200', String(r.status()), r.status() === 200, { hard: true });
    check('סוג התוכן', 'application/json', r.headers()['content-type'] || '', /application\/json/.test(r.headers()['content-type'] || ''));
    check('זמן תגובה', 'עד 3 שניות', `${ms} מ"ש`, ms < 3000);
    const j = await r.json();
    const paging = shapeProblems(j, { current_page: 'number', data: 'array', per_page: 'number', total: 'number', last_page: 'number' });
    check('שדות הדפדוף', 'current_page, data, per_page, total, last_page', paging.join(' | ') || 'כולם קיימים', paging.length === 0);
    const problems = j.data.flatMap((p: any, i: number) => shapeProblems(p, PRODUCT_SHAPE, `מוצר ${i + 1}: `));
    check('החוזה של כל מוצר', 'כל השדות בסוג הנכון', problems.slice(0, 5).join(' | ') || `${j.data.length} מוצרים תקינים`, problems.length === 0);
    check('מספר המוצרים בעמוד', `עד ${j.per_page}`, String(j.data.length), j.data.length > 0 && j.data.length <= j.per_page);
    const badPrice = j.data.filter((p: any) => !(p.price > 0) || round2(p.price) !== p.price);
    check('מחירים', 'חיוביים, עם 2 ספרות אחרי הנקודה לכל היותר', badPrice.map((p: any) => `${p.name}: ${p.price}`).join(' | ') || 'תקינים', badPrice.length === 0);
  });

  test('paging: pages do not repeat products, and a page past the end is empty', async ({ request, env, goal, check }) => {
    goal('הדפדוף עקבי: אין מוצר שמופיע בשני עמודים, וסך המוצרים מתאים ל-total');
    const base = apiBase(env);
    const first = await (await request.get(`${base}/products?page=1`)).json();
    const ids = new Set<string>();
    let dup = 0, count = 0;
    for (let page = 1; page <= first.last_page; page++) {
      const j = await (await request.get(`${base}/products?page=${page}`)).json();
      for (const p of j.data) { if (ids.has(p.id)) dup++; ids.add(p.id); count++; }
    }
    check('מוצרים כפולים בין עמודים', '0', String(dup), dup === 0);
    check('סך המוצרים בכל העמודים', String(first.total), String(count), count === first.total);
    const past = await (await request.get(`${base}/products?page=${first.last_page + 5}`)).json();
    check('עמוד אחרי הסוף', 'רשימה ריקה', `${past.data?.length ?? '?'} מוצרים`, Array.isArray(past.data) && past.data.length === 0);
  });

  for (const [sort, label, cmp] of [
    ['price,asc', 'מחיר עולה', (a: any, b: any) => a.price <= b.price],
    ['price,desc', 'מחיר יורד', (a: any, b: any) => a.price >= b.price],
    ['name,asc', 'שם א-ת', (a: any, b: any) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) <= 0],
    ['name,desc', 'שם ת-א', (a: any, b: any) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) >= 0],
  ] as const) {
    test(`sorting: ${sort}`, async ({ request, env, goal, check }) => {
      goal(`המיון לפי ${label} מחזיר את המוצרים בסדר הנכון`);
      const j = await (await request.get(`${apiBase(env)}/products?sort=${sort}&page=1`)).json();
      const wrong = j.data.findIndex((p: any, i: number) => i > 0 && !cmp(j.data[i - 1], p));
      check(`סדר לפי ${label}`, 'כל מוצר במקום הנכון', wrong < 0 ? j.data.map((p: any) => (sort.startsWith('price') ? p.price : p.name)).join(', ') : `לא בסדר במקום ${wrong + 1}: ${j.data[wrong - 1].name} → ${j.data[wrong].name}`, wrong < 0);
    });
  }

  for (const term of ['hammer', 'pliers', 'saw']) {
    test(`search: "${term}"`, async ({ request, env, goal, check }) => {
      goal(`חיפוש "${term}" מחזיר רק מוצרים שהמילה מופיעה בשם שלהם`);
      const j = await (await request.get(`${apiBase(env)}/products/search?q=${encodeURIComponent(term)}`)).json();
      const list = j.data || [];
      check('יש תוצאות', 'לפחות אחת', String(list.length), list.length > 0);
      const off = list.filter((p: any) => !p.name.toLowerCase().includes(term));
      check('כל התוצאות מתאימות', `"${term}" בשם`, off.map((p: any) => p.name).join(' | ') || 'כולן מתאימות', off.length === 0);
    });
  }

  test('search with no match and with special characters', async ({ request, env, goal, check }) => {
    goal('חיפוש בלי תוצאות מחזיר רשימה ריקה, ותווים מיוחדים לא שוברים את השרת');
    const base = apiBase(env);
    const none = await request.get(`${base}/products/search?q=zzqqxxnotaproduct`);
    const j = await none.json();
    check('חיפוש בלי התאמה', '200 ורשימה ריקה', `${none.status()} · ${j.data?.length ?? '?'} מוצרים`, none.status() === 200 && j.data?.length === 0);
    for (const q of [`' OR 1=1 --`, '<script>alert(1)</script>', '%%%', 'ש'.repeat(3)]) {
      const r = await request.get(`${base}/products/search?q=${encodeURIComponent(q)}`);
      check(`תווים מיוחדים: ${q}`, 'לא שגיאת שרת (פחות מ-500)', String(r.status()), r.status() < 500);
    }
  });

  test('filter by category and by brand', async ({ request, env, goal, check }) => {
    goal('סינון לפי קטגוריה ולפי מותג מחזיר רק מוצרים מהקטגוריה או מהמותג שנבחרו');
    const base = apiBase(env);
    const tree = await (await request.get(`${base}/categories/tree`)).json();
    const sub = tree.flatMap((c: any) => c.sub_categories || []).find((c: any) => c.name);
    const byCat = await (await request.get(`${base}/products?by_category=${sub.id}`)).json();
    const offCat = byCat.data.filter((p: any) => p.category?.id !== sub.id);
    check(`קטגוריה "${sub.name}"`, 'רק מוצרים ממנה', offCat.map((p: any) => `${p.name} (${p.category?.name})`).join(' | ') || `${byCat.data.length} מוצרים, כולם ממנה`, byCat.data.length > 0 && offCat.length === 0);
    const brands = await (await request.get(`${base}/brands`)).json();
    const brand = brands[0];
    const byBrand = await (await request.get(`${base}/products?by_brand=${brand.id}`)).json();
    const offBrand = byBrand.data.filter((p: any) => p.brand?.id !== brand.id);
    check(`מותג "${brand.name}"`, 'רק מוצרים שלו', offBrand.map((p: any) => `${p.name} (${p.brand?.name})`).join(' | ') || `${byBrand.data.length} מוצרים, כולם שלו`, byBrand.data.length > 0 && offBrand.length === 0);
  });

  test('one product: details match the list, related products, and 404 for a missing one', async ({ request, env, goal, check }) => {
    goal('מוצר בודד מחזיר את אותם פרטים כמו ברשימה, ומוצר שלא קיים מחזיר 404');
    const base = apiBase(env);
    const listed = (await (await request.get(`${base}/products?page=1`)).json()).data[0];
    const r = await request.get(`${base}/products/${listed.id}`);
    check('סטטוס', '200', String(r.status()), r.status() === 200, { hard: true });
    const one = await r.json();
    for (const k of ['name', 'price', 'in_stock'] as const) check(`השדה ${k}`, String(listed[k]), String(one[k]), one[k] === listed[k]);
    const rel = await request.get(`${base}/products/${listed.id}/related`);
    const relList = rel.ok() ? await rel.json() : [];
    check('מוצרים קשורים', 'בלי המוצר עצמו', `${relList.length} מוצרים`, rel.ok() && !relList.some((p: any) => p.id === listed.id));
    const missing = await request.get(`${base}/products/01NOTAREALPRODUCTID0000000`);
    check('מוצר שלא קיים', '404', String(missing.status()), missing.status() === 404);
  });

  test('categories and brands', async ({ request, env, goal, check }) => {
    goal('עץ הקטגוריות ורשימת המותגים תקינים: לכל פריט יש מזהה, שם ו-slug, ואין כפילויות');
    const base = apiBase(env);
    const tree = await (await request.get(`${base}/categories/tree`)).json();
    const all = tree.flatMap((c: any) => [c, ...(c.sub_categories || [])]);
    const bad = all.flatMap((c: any) => shapeProblems(c, { id: 'string', name: 'string', slug: 'string' }, `${c.name || '?'}: `));
    check('קטגוריות', 'id, name, slug לכל אחת', bad.join(' | ') || `${tree.length} ראשיות, ${all.length - tree.length} משנה`, tree.length > 0 && bad.length === 0);
    const orphan = all.filter((c: any) => c.parent_id && !all.some((p: any) => p.id === c.parent_id));
    check('קטגוריות משנה', 'לכל אחת יש קטגוריית אב', orphan.map((c: any) => c.name).join(' | ') || 'תקין', orphan.length === 0);
    const brands = await (await request.get(`${base}/brands`)).json();
    const names = brands.map((b: any) => b.name);
    check('מותגים', 'בלי שמות כפולים', `${brands.length} מותגים`, brands.length > 0 && new Set(names).size === names.length);
  });
});
