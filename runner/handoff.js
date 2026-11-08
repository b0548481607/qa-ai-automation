/**
 * The developer's QA handoff (the comment written by the /qa-handoff command), read back from a work item.
 * It starts with "🧪 לבדיקת QA – משימה #<id>" and has fixed headings, so it can be split into fields.
 */

const MARK = /לבדיקת QA/;

// Heading (start of a line) → field. Text after the colon on the same line belongs to the field.
const HEADINGS = [
  ['what', /^מה השתנה/],
  ['where', /^איפה\s*:/],
  ['url', /^כתובת לדוגמה/],
  ['data', /^מידע לבדיקה/],
  ['steps', /^צעדים/],
  ['expect', /^מה אמור להופיע/],
  ['risks', /^מה עלול להישבר/],
  ['open', /^(לא נבדק אצלי|שאלות פתוחות)/],
  ['code', /^בדיקה אוטומטית/],
];

const ENTITIES = { quot: '"', amp: '&', lt: '<', gt: '>', nbsp: ' ', apos: "'", '#39': "'" };

/** Azure comment HTML → plain text with one line per paragraph / list item. */
function toText(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|li|div|h\d|pre|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z#0-9]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/[‎‏‪-‮]/g, '');
}

const clean = (s) => s.replace(/\*\*/g, '').replace(/^[\s:–-]+|\s+$/g, '');
const lines = (s) => s.split('\n').map((l) => clean(l).replace(/^(\d+[.)]|[-•*])\s*/, '')).filter(Boolean);

/** One handoff comment → its fields, or null when the comment is not a handoff. */
function parse(html) {
  const text = toText(html);
  if (!MARK.test(text.split('\n').find((l) => l.trim()) || '')) return null;
  // The test code is kept exactly as written (from the import to the last "});").
  const start = text.indexOf('import {');
  const end = text.lastIndexOf('});');
  const code = start >= 0 && end > start ? text.slice(start, end + 3).trim() + '\n' : '';
  const body = start >= 0 ? text.slice(0, start) : text;
  const parts = {};
  let cur = null;
  for (const raw of body.split('\n')) {
    const line = clean(raw);
    if (!line) continue;
    const h = HEADINGS.find(([, re]) => re.test(line));
    if (h) {
      cur = h[0];
      const rest = line.replace(h[1], '').replace(/^[^:]*:/, '').trim();
      parts[cur] = rest ? [rest] : [];
    } else if (cur) parts[cur].push(line);
  }
  const join = (k) => (parts[k] || []).join('\n').trim();
  const url = (join('url').match(/https?:\/\/\S+/) || [''])[0];
  return {
    what: join('what'),
    where: join('where'),
    url,
    data: lines(join('data')),
    steps: lines(join('steps')),
    expect: lines(join('expect')),
    risks: lines(join('risks')),
    open: lines(join('open')).filter((l) => l !== 'אין'),
    code,
    area: (code.match(/@(?!task-)([a-z][\w-]*)/) || [])[1] || null,
  };
}

/** The newest handoff among the comments of an item (Azure returns them newest first). */
function latest(comments = []) {
  for (const c of comments) {
    const h = parse(c.text);
    if (h) return { ...h, by: c.createdBy?.displayName || '', byUnique: c.createdBy?.uniqueName || '', at: c.createdDate };
  }
  return null;
}

module.exports = { parse, latest, toText };
