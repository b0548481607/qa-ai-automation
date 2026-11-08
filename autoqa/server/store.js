/**
 * Small JSON file storage in data/ (ignored by git). Writes go to a temp file first, so a crash never leaves
 * half a file behind.
 */
const fs = require('fs');
const path = require('path');

const DATA = process.env.AUTOQA_DATA || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA, { recursive: true });

function read(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA, name + '.json'), 'utf-8'));
  } catch {
    return fallback;
  }
}

function write(name, value) {
  const file = path.join(DATA, name + '.json');
  fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, 2));
  fs.renameSync(file + '.tmp', file);
}

/** Read-modify-write of one collection. */
function update(name, fallback, fn) {
  const v = read(name, fallback);
  const out = fn(v);
  write(name, out === undefined ? v : out);
  return out === undefined ? v : out;
}

const runDir = (runId) => path.join(DATA, 'runs', runId);

module.exports = { DATA, read, write, update, runDir };
