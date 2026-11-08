/**
 * Shared helpers of the Toolshop suite (https://practicesoftwaretesting.com, a public practice web shop made for
 * testers; https://with-bugs.practicesoftwaretesting.com is the same shop with bugs planted on purpose).
 */
import { APIRequestContext, Page, expect, test } from '@playwright/test';
import type { EnvConfig } from '../../config/environments';

/** The shop's public demo accounts (published on its login page, for practice only). */
export type Account = { email: string; password: string; name?: string };
export const DEMO = {
  customer: { email: 'customer@practicesoftwaretesting.com', password: 'welcome01', name: 'Jane Doe' } as Account,
  customer2: { email: 'customer2@practicesoftwaretesting.com', password: 'welcome01' } as Account,
  customer3: { email: 'customer3@practicesoftwaretesting.com', password: 'pass123' } as Account,
};

/**
 * A demo customer that can sign in right now, with its name. Wrong passwords lock an account until the shop resets
 * its data, so the tests do not depend on one account: the first that signs in is used.
 */
const accounts = new Map<string, Promise<Account>>();
export function workingAccount(env: EnvConfig): Promise<Account> {
  const base = apiBase(env);
  if (!accounts.has(base)) accounts.set(base, (async () => {
    for (const a of [DEMO.customer, DEMO.customer3]) {
      const r = await fetch(`${base}/users/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: a.email, password: a.password }) }).catch(() => null);
      if (!r?.ok) continue;
      const { access_token } = await r.json();
      const me = await (await fetch(`${base}/users/me`, { headers: { Authorization: `Bearer ${access_token}` } })).json().catch(() => ({}));
      return { ...a, name: [me.first_name, me.last_name].filter(Boolean).join(' ') || a.name };
    }
    return DEMO.customer;
  })());
  return accounts.get(base)!;
}

/** The API of the environment: the project's API address, or the one next to the site (api. / api-with-bugs.). */
export function apiBase(env: EnvConfig): string {
  if (env.apiUrl && !/example\.(dev|com)/.test(env.apiUrl)) return env.apiUrl.replace(/\/$/, '');
  const u = new URL(env.siteUrl);
  const host = u.host.startsWith('with-bugs.') ? u.host.replace(/^with-bugs\./, 'api-with-bugs.') : 'api.' + u.host.replace(/^www\./, '');
  return `${u.protocol}//${host}`;
}

/** "$1,234.50" → 1234.5 */
export const money = (t: string | null | undefined) => Number(String(t ?? '').replace(/[^0-9.]/g, '')) || 0;
export const round2 = (n: number) => Math.round(n * 100) / 100;

/** The shop keeps its language in localStorage; a language chosen for the run (TEST_LANG) is set before every page. */
export async function prepare(page: Page) {
  const lang = process.env.TEST_LANG;
  if (lang) await page.addInitScript((l) => localStorage.setItem('language', l), lang);
}

/** Opens a page of the shop and waits until its Angular app has drawn the top menu. */
export async function open(page: Page, env: EnvConfig, path = '/') {
  const res = await page.goto(new URL(path, env.siteUrl).toString());
  // Some versions of the shop open inner pages only by a "#/" address: a direct link answers 404. That is recorded
  // (a direct link to a page should work) and the page is opened the other way, so the test can go on.
  if (res?.status() === 404 && path !== '/') {
    test.info().annotations.push({ type: 'בדיקה', description: JSON.stringify({ label: `קישור ישיר ל-${path}`, expected: 'הדף נפתח', actual: '404 – נפתח רק דרך /#' + path, ok: false }) });
    await page.goto(new URL('/#' + path, env.siteUrl).toString());
  }
  // Attached, not visible: on a phone the menu is folded.
  await expect(page.locator('[data-test=nav-home]')).toBeAttached({ timeout: 30_000 });
}

/** Waits until the product grid shows products (after a search, filter, sort or page change). */
export async function productsShown(page: Page) {
  // Not "networkidle": the shop keeps live connections open (chat, activity), so the network is never idle.
  await expect(page.locator('[data-test=product-name]').first()).toBeVisible({ timeout: 30_000 });
  return page.locator('[data-test=product-name]');
}

export async function login(page: Page, env: EnvConfig, who?: Account) {
  who ||= await workingAccount(env);
  await open(page, env, '/auth/login');
  await page.fill('[data-test=email]', who.email);
  await page.fill('[data-test=password]', who.password);
  await page.click('[data-test=login-submit]');
  await expect(page.locator('[data-test=nav-menu]')).toBeVisible({ timeout: 20_000 });
}

/** Runs an action that reloads the product grid (sort, filter, page) and waits for the shop's API answer. */
export async function reloadsGrid(page: Page, action: () => Promise<unknown>) {
  const answer = page.waitForResponse((r) => /\/products(\?|\/search)/.test(r.url()) && r.request().method() === 'GET', { timeout: 30_000 });
  await action();
  await answer.catch(() => {});
  await page.waitForTimeout(500);
  return productsShown(page);
}

/** A token of the demo customer from the API. */
export async function apiToken(request: APIRequestContext, env: EnvConfig, who?: Account) {
  who ||= await workingAccount(env);
  const r = await request.post(`${apiBase(env)}/users/login`, { data: { email: who.email, password: who.password } });
  expect(r.status(), 'login to the API').toBe(200);
  return (await r.json()).access_token as string;
}

/**
 * A small schema check (no extra library): every field is there and has the expected type.
 * Returns the problems, e.g. ["price: expected number, got string"].
 */
export type Shape = Record<string, 'string' | 'number' | 'boolean' | 'object' | 'array' | 'string?' | 'number?' | 'object?'>;
export function shapeProblems(obj: any, shape: Shape, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, want] of Object.entries(shape)) {
    const v = obj?.[k];
    const optional = want.endsWith('?');
    const type = want.replace('?', '');
    if (v === undefined || v === null) {
      if (!optional) out.push(`${prefix}${k}: חסר`);
      continue;
    }
    const got = Array.isArray(v) ? 'array' : typeof v;
    if (got !== type) out.push(`${prefix}${k}: צפוי ${type}, התקבל ${got}`);
  }
  return out;
}

export const PRODUCT_SHAPE: Shape = {
  id: 'string', name: 'string', description: 'string', price: 'number', is_location_offer: 'boolean', is_rental: 'boolean',
  in_stock: 'boolean', category: 'object?', brand: 'object?', product_image: 'object?',
};
