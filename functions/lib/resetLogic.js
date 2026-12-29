const crypto = require('node:crypto');

const CODE_TTL_MS = 60 * 60 * 1000;
const SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const LOCK_MS = 15 * 60 * 1000;

function normalizePhone(value) {
  return String(value ?? '')
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06F0))
    .replace(/[\s\-()]/g, '')
    .replace(/^\+20/, '0')
    .replace(/^0020/, '0');
}

function isValidPhone(phone) {
  return /^01[0-9]{9}$/.test(phone);
}

function hashCode(code, salt) {
  return crypto.scryptSync(String(code), String(salt), 32, {
    N: 16384,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  }).toString('hex');
}

function createCodeRecord({ uid, phone, name, createdBy, now = Date.now() }) {
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const salt = crypto.randomBytes(16).toString('hex');
  const record = {
    codeId: crypto.randomUUID(),
    uid,
    phone,
    name: name || '',
    salt,
    codeHash: hashCode(code, salt),
    status: 'active',
    attempts: 0,
    createdAt: now,
    expiresAt: now + CODE_TTL_MS,
    createdBy,
  };
  return { code, record };
}

function verifyCode(record, code) {
  if (!record || !record.salt || !record.codeHash || !/^[0-9]{6}$/.test(String(code || ''))) return false;
  const actual = Buffer.from(hashCode(code, record.salt), 'hex');
  const expected = Buffer.from(String(record.codeHash), 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function codeState(record, now = Date.now()) {
  if (!record) return 'missing';
  if (record.status === 'used') return 'used';
  if (record.status === 'locked') return 'locked';
  if (record.status === 'processing') return 'processing';
  if (Number(record.expiresAt || 0) <= now) return 'expired';
  return 'active';
}

function sessionToken() {
  const token = crypto.randomBytes(32).toString('base64url');
  return { token, tokenHash: crypto.createHash('sha256').update(token).digest('hex') };
}

function hashSessionToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

module.exports = {
  CODE_TTL_MS,
  SESSION_TTL_MS,
  MAX_CODE_ATTEMPTS,
  ATTEMPT_WINDOW_MS,
  LOCK_MS,
  normalizePhone,
  isValidPhone,
  hashCode,
  createCodeRecord,
  verifyCode,
  codeState,
  sessionToken,
  hashSessionToken,
};
