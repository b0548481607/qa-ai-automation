/**
 * The login of each environment (email + password), so the login window can fill it in by itself.
 * The password is encrypted with Windows (DPAPI, the current Windows user): only this user, on this computer, can read it.
 * Saved in .auth/creds-<env>.json (ignored by git). The password never goes back to the browser.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DIR = path.join(__dirname, '..', '.auth');
// env is 'dev' / 'prod', or a project's own key ('p-<project id>-dev').
const file = (env) => path.join(DIR, `creds-${/^p-[\w-]{1,40}-(dev|prod)$/.test(env) ? env : env === 'prod' ? 'prod' : 'dev'}.json`);

// The text goes through stdin, never on the command line.
function ps(script, input) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { input, encoding: 'utf-8', windowsHide: true, timeout: 20_000 });
  if (r.status !== 0) throw new Error(`ההצפנה של Windows נכשלה: ${(r.stderr || '').trim().slice(0, 160)}`);
  return r.stdout.trim();
}
const encrypt = (text) => ps('$t = [Console]::In.ReadToEnd(); ConvertTo-SecureString $t -AsPlainText -Force | ConvertFrom-SecureString', text);
const decrypt = (blob) =>
  ps('$e = [Console]::In.ReadToEnd().Trim(); $s = ConvertTo-SecureString $e; [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))', blob);

function save(env, user, password) {
  if (!user || !password) throw new Error('צריך גם מייל וגם סיסמה');
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(file(env), JSON.stringify({ user: String(user).trim(), password: encrypt(String(password)), at: new Date().toISOString() }, null, 2));
}

function remove(env) {
  fs.rmSync(file(env), { force: true });
}

/** What the settings screen may show: the email and the date, never the password. */
function info(env) {
  try {
    const { user, at } = JSON.parse(fs.readFileSync(file(env), 'utf-8'));
    return { user, at };
  } catch {
    return null;
  }
}

/** For the login window only. */
function read(env) {
  try {
    const { user, password } = JSON.parse(fs.readFileSync(file(env), 'utf-8'));
    return { user, password: decrypt(password) };
  } catch {
    return null;
  }
}

module.exports = { save, remove, info, read };
