/**
 * Slack drafts through the local Claude Code (`claude -p`) and the user's own Slack connection (claude.ai connector),
 * so no Slack app or token is needed. Only DRAFTS are created: the user reads and sends them herself.
 * Slack user ids are remembered in history/slack-users.json (by email) so later runs do not search again.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const IDS_FILE = path.join(__dirname, '..', 'history', 'slack-users.json');
// Optional: email → Slack user id, so the first run does not need to search.
const KNOWN = {};
const MODEL = process.env.QA_SLACK_MODEL || 'haiku';

function readIds() {
  try {
    return { ...KNOWN, ...JSON.parse(fs.readFileSync(IDS_FILE, 'utf-8')) };
  } catch {
    return { ...KNOWN };
  }
}
function saveIds(add) {
  const all = { ...readIds(), ...add };
  fs.mkdirSync(path.dirname(IDS_FILE), { recursive: true });
  fs.writeFileSync(IDS_FILE, JSON.stringify(all, null, 2));
}

/** items: [{ name, email, message }] → [{ email, ok, userId, error }] */
async function drafts(items) {
  const ids = readIds();
  const work = items.map((it, i) => ({ n: i + 1, email: it.email, name: it.name, user_id: ids[String(it.email || '').toLowerCase()] || null, message: it.message }));
  const prompt = `You create Slack DRAFT messages. Never send a message. Do exactly this, nothing else.

For each item in the JSON below:
1. If "user_id" is null, find the person with the tool slack_search_users (first keywords [email]; if nothing, keywords [the first word of name]). Use only an exact match of the email or the full name; if unsure, skip the item with error "not found".
2. Call slack_send_message_draft with channel_id = the user id and message = the "message" text EXACTLY as given (same characters, same line breaks, do not translate, shorten or add anything).

Items:
${JSON.stringify(work, null, 1)}

When done, reply with ONLY a JSON array, one object per item: {"n": <n>, "email": "<email>", "userId": "<id or null>", "ok": true|false, "error": "<the tool error, if any>"}.`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-slack-'));
  const out = await new Promise((resolve, reject) => {
    const p = spawn('claude', ['-p', '--output-format', 'json', '--model', MODEL, '--allowedTools', 'mcp__claude_ai_Slack__slack_send_message_draft', 'mcp__claude_ai_Slack__slack_search_users'], { cwd: dir, shell: true });
    let s = '', e = '';
    p.stdout.on('data', (d) => (s += d));
    p.stderr.on('data', (d) => (e += d));
    const timer = setTimeout(() => p.kill(), 300_000);
    p.on('error', (err) => reject(new Error('לא הצלחתי להפעיל את קלוד שבמחשב: ' + err.message)));
    p.on('close', () => {
      clearTimeout(timer);
      resolve({ s, e });
    });
    p.stdin.end(prompt);
  });
  fs.rmSync(dir, { recursive: true, force: true });
  let text = '';
  try {
    text = JSON.parse(out.s).result || '';
  } catch {
    throw new Error('קלוד שבמחשב לא ענה. ייתכן שצריך להתחבר אליו מחדש (claude בטרמינל). ' + (out.e || out.s).slice(0, 200));
  }
  const m = text.match(/\[[\s\S]*\]/);
  let res = [];
  try {
    res = m ? JSON.parse(m[0]) : [];
  } catch {
    res = [];
  }
  const found = {};
  const results = work.map((w) => {
    const r = res.find((x) => x.n === w.n || x.email === w.email) || {};
    if (r.ok && r.userId && w.email) found[String(w.email).toLowerCase()] = r.userId;
    const err = r.ok ? '' : /attached_draft_exists/.test(r.error || '') ? 'כבר יש טיוטה בשיחה הזאת. צריך לשלוח או למחוק אותה בסלאק, ואז לנסות שוב' : r.error || (res.length ? 'לא נוצרה טיוטה' : 'לא התקבלה תשובה');
    return { email: w.email, name: w.name, ok: !!r.ok, userId: r.userId || w.user_id, error: err };
  });
  if (Object.keys(found).length) saveIds(found);
  return results;
}

module.exports = { drafts };
