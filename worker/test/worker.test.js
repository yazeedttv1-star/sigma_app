import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CODE_TTL_MS,
  MAX_CODE_ATTEMPTS,
  codeState,
  isLocked,
  isValidPhone,
  nextAttemptState,
  normalizeCode,
  normalizePhone,
} from '../src/logic.js';
import { buildDashboard } from '../src/index.js';
import {
  base64UrlEncode,
  createCodeRecord,
  createSessionToken,
  sha256Hex,
  signServiceAccountJwt,
  verifyCode,
  verifyFirebaseIdToken,
} from '../src/crypto.js';

test('phone and code normalization', () => {
  assert.equal(normalizePhone('+20 114 775 8295'), '01147758295');
  assert.equal(normalizePhone('٠١١٤٧٧٥٨٢٩٥'), '01147758295');
  assert.equal(isValidPhone('01147758295'), true);
  assert.equal(isValidPhone('123'), false);
  assert.equal(normalizeCode('١٢٣٤٥٦'), '123456');
});

test('temporary code is hashed, valid one hour, and verifies once as a value', async () => {
  const now = 1_700_000_000_000;
  const { code, record } = await createCodeRecord({
    uid: 'student-1',
    phone: '01000000000',
    name: 'طالب تجريبي',
    createdBy: 'admin-1',
    now,
  });
  assert.match(code, /^[0-9]{6}$/);
  assert.equal(record.expiresAt, now + CODE_TTL_MS);
  assert.notEqual(record.codeHash, code);
  assert.equal(await verifyCode(record, code), true);
  assert.equal(await verifyCode(record, code === '000000' ? '000001' : '000000'), false);
  assert.equal(codeState(record, now + CODE_TTL_MS - 1), 'active');
  assert.equal(codeState(record, now + CODE_TTL_MS), 'expired');
  assert.equal(codeState({ ...record, status: 'used' }, now), 'used');
});

test('attempt limit locks after five failures', () => {
  let attempt = null;
  const now = 1_700_000_000_000;
  for (let i = 0; i < MAX_CODE_ATTEMPTS; i += 1) attempt = nextAttemptState(attempt, now + i);
  assert.equal(attempt.count, MAX_CODE_ATTEMPTS);
  assert.equal(isLocked(attempt, now + 1000), true);
});

test('reset session token is stored only as a hash', async () => {
  const { token, tokenHash } = await createSessionToken();
  assert.ok(token.length >= 40);
  assert.equal(tokenHash, await sha256Hex(token));
  assert.notEqual(tokenHash, token);
});

async function generateRsaKeyPair() {
  return crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
}

function pemFromPkcs8(buffer) {
  const base64 = Buffer.from(buffer).toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN PRIVATE KEY-----\n${base64}\n-----END PRIVATE KEY-----\n`;
}

test('service-account JWT signing works with a throwaway key', async () => {
  const pair = await generateRsaKeyPair();
  const privateKey = pemFromPkcs8(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const jwt = await signServiceAccountJwt(
    {
      client_email: 'worker@example.invalid',
      private_key: privateKey,
      token_uri: 'https://oauth2.googleapis.com/token',
    },
    ['https://www.googleapis.com/auth/firebase.database'],
    1_700_000_000,
  );
  const [header, claims, signature] = jwt.split('.');
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    pair.publicKey,
    Buffer.from(signature, 'base64url'),
    new TextEncoder().encode(`${header}.${claims}`),
  );
  assert.equal(valid, true);
  assert.equal(JSON.parse(Buffer.from(claims, 'base64url')).iss, 'worker@example.invalid');
});

test('Firebase ID token verification checks signature, audience, issuer, and expiry', async () => {
  const pair = await generateRsaKeyPair();
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  jwk.kid = 'test-key';
  jwk.alg = 'RS256';
  jwk.use = 'sig';
  const now = 1_700_000_000;
  const header = base64UrlEncode(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', kid: 'test-key' })));
  const claims = base64UrlEncode(
    new TextEncoder().encode(
      JSON.stringify({
        aud: 'sigma-test',
        iss: 'https://securetoken.google.com/sigma-test',
        sub: 'admin-uid',
        iat: now - 10,
        auth_time: now - 10,
        exp: now + 600,
      }),
    ),
  );
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    pair.privateKey,
    new TextEncoder().encode(`${header}.${claims}`),
  );
  const token = `${header}.${claims}.${base64UrlEncode(signature)}`;
  const verified = await verifyFirebaseIdToken(token, 'sigma-test', { keys: [jwk] }, now);
  assert.equal(verified.sub, 'admin-uid');
  await assert.rejects(() => verifyFirebaseIdToken(token, 'other-project', { keys: [jwk] }, now));
  await assert.rejects(() => verifyFirebaseIdToken(token, 'sigma-test', { keys: [jwk] }, now + 601));
});

test('dashboard sorts and trims usage locally and ignores malformed records', () => {
  const now = 1_700_000_000_000;
  const usageData = { bad: 'nope', alsoBad: null, nested: [] };
  for (let i = 0; i < 60; i += 1) {
    usageData[`u${i}`] = { name: `طالب ${i}`, phone: '01000000000', usedAt: now + i };
  }
  const dashboard = buildDashboard(
    {
      bad: 42,
      old: { name: 'قديم', phone: '01000000001', status: 'used', createdAt: now - 1000, usedAt: now - 500 },
      fresh: { name: 'جديد', phone: '01000000002', status: 'active', createdAt: now, expiresAt: now + 1000 },
    },
    usageData,
    now,
  );
  assert.equal(dashboard.usage.length, 50);
  assert.equal(dashboard.usage[0].usedAt, now + 59);
  assert.equal(dashboard.usage[49].usedAt, now + 10);
  assert.deepEqual(dashboard.codes.map((code) => code.name), ['جديد', 'قديم']);
  assert.deepEqual(buildDashboard('bad', 123, now), { codes: [], usage: [] });
  assert.deepEqual(buildDashboard(null, null, now), { codes: [], usage: [] });
});
