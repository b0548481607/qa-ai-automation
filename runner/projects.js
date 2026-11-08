/**
 * Projects: every site under test is a project, with its own addresses, tests folder, saved logins, Azure
 * DevOps place, run history, agents and recordings. Projects are the AutoQA projects (autoqa/data/projects.json),
 * so the same project also has AutoQA's page checks.
 *
 * The run UI sends the open project in the X-Project header; ctx() turns it into what the runner needs:
 *   - vars:   environment variables for the Playwright run and the login script (addresses, saved session file,
 *             tests folder), read by config/environments.ts, playwright.config.ts and scripts/login.js;
 *   - storage(env), creds(env): the project's saved site session and encrypted credentials key.
 * With no project (old setup / global screens), everything falls back to the defaults.
 */
const store = require('../autoqa/server/store');

const all = () => store.read('projects', []);
const get = (id) => (id && all().find((p) => p.id === String(id))) || null;

const isProd = (e) => /prod|ייצור|production|live/i.test(e.name || '');
/** The project's environment for DEV / production (by its name; otherwise the first / second one). */
function envOf(p, env) {
  const envs = p.envs || [];
  if (env === 'prod') return envs.find(isProd) || envs[1] || null;
  return envs.find((e) => !isProd(e)) || envs[0] || null;
}

function ctx(p) {
  if (!p) return null;
  const site = { dev: envOf(p, 'dev')?.baseUrl || '', prod: envOf(p, 'prod')?.baseUrl || '' };
  const dash = { dev: p.dashboard?.dev || '', prod: p.dashboard?.prod || '' };
  const api = { dev: p.api?.dev || '', prod: p.api?.prod || '' };
  const testsDir = p.testsDir || '';
  const storage = (e) => `.auth/p-${p.id}-${e === 'prod' ? 'prod' : 'dev'}.json`;
  const creds = (e) => `p-${p.id}-${e === 'prod' ? 'prod' : 'dev'}`;
  const vars = {
    QA_PROJECT: p.id,
    QA_STORAGE_DEV: storage('dev'),
    QA_STORAGE_PROD: storage('prod'),
    QA_CREDS_DEV: creds('dev'),
    QA_CREDS_PROD: creds('prod'),
    ...(testsDir ? { QA_TESTS_DIR: testsDir } : {}),
    ...(site.dev ? { SITE_URL_DEV: site.dev } : {}),
    ...(site.prod ? { SITE_URL_PROD: site.prod } : {}),
    ...(dash.dev ? { DASHBOARD_URL_DEV: dash.dev } : {}),
    ...(dash.prod ? { DASHBOARD_URL_PROD: dash.prod } : {}),
    ...(api.dev ? { API_URL_DEV: api.dev } : {}),
    ...(api.prod ? { API_URL_PROD: api.prod } : {}),
  };
  return { id: p.id, name: p.name, owner: p.owner, langs: p.langs || [], site, dash, api, testsDir, azure: p.azure || null, vars, storage, creds };
}

module.exports = { get, ctx, envOf };
