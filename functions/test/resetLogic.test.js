const test = require('node:test');
const assert = require('node:assert/strict');
const {
  CODE_TTL_MS,
  normalizePhone,
  isValidPhone,
  createCodeRecord,
  verifyCode,
  codeState,
  sessionToken,
  hashSessionToken,
} = require('../lib/resetLogic');

test('normalizes Egyptian phone formats and Arabic digits', () => {
  assert.equal(normalizePhone('+20 114 775 8295'), '01147758295');
  assert.equal(normalizePhone('٠١١٤٧٧٥٨٢٩٥'), '01147758295');
  assert.equal(isValidPhone('01147758295'), true);
  assert.equal(isValidPhone('123'), false);
});

test('creates a hashed six-digit code valid for one hour', () => {
  const now = 1700000000000;
  const { code, record } = createCodeRecord({ uid: 'u1', phone: '01147758295', name: 'طالب', createdBy: 'admin', now });
  assert.match(code, /^[0-9]{6}$/);
  assert.equal(record.expiresAt, now + CODE_TTL_MS);
  assert.equal(Object.values(record).includes(code), false);
  assert.equal(verifyCode(record, code), true);
  assert.equal(verifyCode(record, code === '000000' ? '000001' : '000000'), false);
});

test('reports expiry and one-time used state', () => {
  const now = 1700000000000;
  const { record } = createCodeRecord({ uid: 'u1', phone: '01147758295', name: '', createdBy: 'admin', now });
  assert.equal(codeState(record, now + CODE_TTL_MS - 1), 'active');
  assert.equal(codeState(record, now + CODE_TTL_MS), 'expired');
  assert.equal(codeState({ ...record, status: 'used' }, now), 'used');
});

test('session token is stored only as a hash', () => {
  const { token, tokenHash } = sessionToken();
  assert.notEqual(token, tokenHash);
  assert.equal(hashSessionToken(token), tokenHash);
});
