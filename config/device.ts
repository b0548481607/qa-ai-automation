import { devices } from '@playwright/test';

/**
 * The screen the tests run on: a computer (default) or a phone (TEST_DEVICE=mobile, chosen in the run screen).
 * The phone is an iPhone 13 size with touch, run in Chrome (the site gets the mobile layout).
 */
export function deviceOptions() {
  if (process.env.TEST_DEVICE !== 'mobile') return { viewport: { width: 1440, height: 900 } };
  const { defaultBrowserType, ...phone } = devices['iPhone 13'];
  return phone;
}
export const isMobile = () => process.env.TEST_DEVICE === 'mobile';
