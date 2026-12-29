export const CODE_TTL_MS = 60 * 60 * 1000;
export const SESSION_TTL_MS = 10 * 60 * 1000;
export const MAX_CODE_ATTEMPTS = 5;
export const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
export const LOCK_MS = 15 * 60 * 1000;
export const GENERIC_CODE_ERROR =
  'رقم الهاتف أو الكود المؤقت غير صحيح أو انتهت صلاحيته. تواصل مع الإدارة إذا استمرت المشكلة.';

export function normalizePhone(value) {
  return String(value ?? '')
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[\s\-()]/g, '')
    .replace(/^\+20/, '0')
    .replace(/^0020/, '0');
}

export function normalizeCode(value) {
  return String(value ?? '')
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .trim();
}

export function isValidPhone(phone) {
  return /^01[0-9]{9}$/.test(String(phone || ''));
}

export function codeState(record, now = Date.now()) {
  if (!record) return 'missing';
  if (record.status === 'used') return 'used';
  if (record.status === 'locked') return 'locked';
  if (record.status === 'processing') return 'processing';
  if (Number(record.expiresAt || 0) <= now) return 'expired';
  return 'active';
}

export function nextAttemptState(current, now = Date.now()) {
  const cur = current || {};
  const inWindow = now - Number(cur.windowStart || 0) < ATTEMPT_WINDOW_MS;
  const count = inWindow ? Number(cur.count || 0) + 1 : 1;
  return {
    count,
    windowStart: inWindow ? Number(cur.windowStart) : now,
    lastAttemptAt: now,
    lockedUntil: count >= MAX_CODE_ATTEMPTS ? now + LOCK_MS : Number(cur.lockedUntil || 0),
  };
}

export function isLocked(attempt, now = Date.now()) {
  return Number(attempt?.lockedUntil || 0) > now;
}
