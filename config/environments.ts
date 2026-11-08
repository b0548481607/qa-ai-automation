/**
 * Environment configuration: the site and its admin dashboard, on DEV and production.
 * Select with TEST_ENV ("dev" by default). Set the addresses with SITE_URL_DEV, DASHBOARD_URL_DEV,
 * SITE_URL_PROD and DASHBOARD_URL_PROD (or edit the defaults below).
 */
export type EnvName = 'dev' | 'prod';

export interface EnvConfig {
  name: EnvName;
  label: string;
  siteUrl: string;
  dashboardUrl: string;
  /** The API of the site (API tests), set with API_URL_DEV / API_URL_PROD. */
  apiUrl: string;
  storageState: string;
}

export const ENVIRONMENTS: Record<EnvName, EnvConfig> = {
  dev: {
    name: 'dev',
    label: 'DEV',
    siteUrl: process.env.SITE_URL_DEV || 'https://site.example.dev',
    dashboardUrl: process.env.DASHBOARD_URL_DEV || 'https://dashboard.example.dev',
    apiUrl: process.env.API_URL_DEV || 'https://api.example.dev',
    // A project of the run UI has its own saved login (QA_STORAGE_*).
    storageState: process.env.QA_STORAGE_DEV || '.auth/dev.json',
  },
  prod: {
    name: 'prod',
    label: 'ייצור',
    siteUrl: process.env.SITE_URL_PROD || 'https://site.example.com',
    dashboardUrl: process.env.DASHBOARD_URL_PROD || 'https://dashboard.example.com',
    apiUrl: process.env.API_URL_PROD || 'https://api.example.com',
    storageState: process.env.QA_STORAGE_PROD || '.auth/prod.json',
  },
};

export function currentEnv(): EnvConfig {
  const name = (process.env.TEST_ENV || 'dev').toLowerCase() as EnvName;
  const env = ENVIRONMENTS[name];
  if (!env) throw new Error(`Unknown TEST_ENV "${name}". Use "dev" or "prod".`);
  return env;
}
