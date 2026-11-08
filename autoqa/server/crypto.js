/**
 * Password hashing and encryption.
 *
 * - Login passwords are stored only as a scrypt hash (never the password itself).
 * - Every user has a random 256-bit data key. Vault secrets (site usernames and passwords) are encrypted with it
 *   using AES-256-GCM. The data key itself is stored only wrapped (encrypted) with a key derived from the
 *   user's login password, so without that password the vault cannot be read – not even from the data files.
 */
const crypto = require('crypto');

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function scrypt(password, salt) {
  return new Promise((resolve, reject) =>
    crypto.scrypt(String(password).normalize('NFKC'), salt, 32, SCRYPT, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt);
  return { salt: salt.toString('base64'), hash: hash.toString('base64') };
}

async function verifyPassword(password, stored) {
  const hash = await scrypt(password, Buffer.from(stored.salt, 'base64'));
  const expected = Buffer.from(stored.hash, 'base64');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}

/** AES-256-GCM. Output: base64(iv | tag | ciphertext). */
function encrypt(key, plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(Buffer.isBuffer(plain) ? plain : Buffer.from(String(plain), 'utf8')), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
}

function decryptBuffer(key, box) {
  const raw = Buffer.from(box, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]);
}

const decrypt = (key, box) => decryptBuffer(key, box).toString('utf8');

/** Creates a new data key wrapped with the password. */
async function newKeyWrap(password) {
  const dataKey = crypto.randomBytes(32);
  return { dataKey, wrap: await wrapKey(password, dataKey) };
}

async function wrapKey(password, dataKey) {
  const salt = crypto.randomBytes(16);
  const kek = await scrypt(password, salt);
  return { salt: salt.toString('base64'), key: encrypt(kek, dataKey) };
}

async function unwrapKey(password, wrap) {
  const kek = await scrypt(password, Buffer.from(wrap.salt, 'base64'));
  return decryptBuffer(kek, wrap.key);
}

const token = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
const id = () => crypto.randomBytes(9).toString('base64url');

module.exports = { hashPassword, verifyPassword, encrypt, decrypt, newKeyWrap, wrapKey, unwrapKey, token, id };
