/**
 * Vercel "Protection Bypass for Automation": with the project's bypass secret, the DEV sites open
 * without a Vercel login. The secret is kept in .auth/vercel-bypass.json (ignored by git) or VERCEL_BYPASS.
 */
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', '.auth', 'vercel-bypass.json');
const DEV_HOSTS = /^https:\/\/[^/]*\.example\.dev\//;

function bypassSecret() {
  if (process.env.VERCEL_BYPASS) return process.env.VERCEL_BYPASS;
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf-8')).secret || '';
  } catch {
    return '';
  }
}

function saveBypass(secret) {
  if (!secret) return fs.rmSync(FILE, { force: true });
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify({ secret }, null, 2));
}

// Adds the bypass header only to requests for the DEV hosts, so the secret is never sent elsewhere.
async function applyBypass(context, envName) {
  const secret = bypassSecret();
  if (envName !== 'dev' || !secret) return false;
  await context.route(DEV_HOSTS, (route) =>
    route.continue({ headers: { ...route.request().headers(), 'x-vercel-protection-bypass': secret, 'x-vercel-set-bypass-cookie': 'true' } }),
  );
  return true;
}

module.exports = { bypassSecret, saveBypass, applyBypass };
