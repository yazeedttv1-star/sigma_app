import { CODE_TTL_MS } from './logic.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const PBKDF2_ITERATIONS = 60000;

export function base64UrlEncode(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlDecode(value) {
  const normalized = String(value).replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function hex(bytes) {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function randomBytes(length) {
  return crypto.getRandomValues(new Uint8Array(length));
}

export function randomCode() {
  // Rejection sampling avoids modulo bias for the 000000-999999 range.
  const limit = Math.floor(0x100000000 / 1000000) * 1000000;
  const buffer = new Uint32Array(1);
  do {
    crypto.getRandomValues(buffer);
  } while (buffer[0] >= limit);
  return String(buffer[0] % 1000000).padStart(6, '0');
}

export async function hashCode(code, saltHex) {
  const salt = Uint8Array.from(saltHex.match(/.{2}/g) || [], (pair) => parseInt(pair, 16));
  const key = await crypto.subtle.importKey('raw', encoder.encode(String(code)), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS },
    key,
    256,
  );
  return hex(bits);
}

export async function createCodeRecord({ uid, phone, name, createdBy, now = Date.now() }) {
  const code = randomCode();
  const salt = hex(randomBytes(16));
  const record = {
    codeId: crypto.randomUUID(),
    uid,
    phone,
    name: name || '',
    salt,
    codeHash: await hashCode(code, salt),
    hashAlgorithm: 'PBKDF2-SHA256',
    hashIterations: PBKDF2_ITERATIONS,
    status: 'active',
    attempts: 0,
    createdAt: now,
    expiresAt: now + CODE_TTL_MS,
    createdBy,
  };
  return { code, record };
}

function timingSafeEqualHex(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

export async function verifyCode(record, code) {
  if (!record?.salt || !record?.codeHash || !/^[0-9]{6}$/.test(String(code || ''))) return false;
  return timingSafeEqualHex(await hashCode(code, record.salt), record.codeHash);
}

export async function sha256Hex(value) {
  return hex(await crypto.subtle.digest('SHA-256', encoder.encode(String(value))));
}

export async function createSessionToken() {
  const token = base64UrlEncode(randomBytes(32));
  return { token, tokenHash: await sha256Hex(token) };
}

function pemToArrayBuffer(pem) {
  const base64 = String(pem)
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s/g, '');
  const binary = atob(base64);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0)).buffer;
}

export async function signServiceAccountJwt(serviceAccount, scopes, nowSeconds = Math.floor(Date.now() / 1000)) {
  const header = { alg: 'RS256', typ: 'JWT' };
  const claims = {
    iss: serviceAccount.client_email,
    scope: scopes.join(' '),
    aud: serviceAccount.token_uri || 'https://oauth2.googleapis.com/token',
    iat: nowSeconds,
    exp: nowSeconds + 3600,
  };
  const unsigned = `${base64UrlEncode(encoder.encode(JSON.stringify(header)))}.${base64UrlEncode(
    encoder.encode(JSON.stringify(claims)),
  )}`;
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToArrayBuffer(serviceAccount.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(unsigned));
  return `${unsigned}.${base64UrlEncode(signature)}`;
}

export function parseJwt(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('invalid_jwt');
  return {
    header: JSON.parse(decoder.decode(base64UrlDecode(parts[0]))),
    claims: JSON.parse(decoder.decode(base64UrlDecode(parts[1]))),
    signingInput: `${parts[0]}.${parts[1]}`,
    signature: base64UrlDecode(parts[2]),
  };
}

export async function verifyFirebaseIdToken(token, projectId, jwks, nowSeconds = Math.floor(Date.now() / 1000)) {
  const { header, claims, signingInput, signature } = parseJwt(token);
  if (header.alg !== 'RS256' || !header.kid) throw new Error('invalid_id_token');
  const jwk = (jwks?.keys || []).find((key) => key.kid === header.kid);
  if (!jwk) throw new Error('unknown_id_token_key');
  const key = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const validSignature = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    signature,
    encoder.encode(signingInput),
  );
  if (!validSignature) throw new Error('invalid_id_token_signature');
  if (claims.aud !== projectId) throw new Error('invalid_id_token_audience');
  if (claims.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error('invalid_id_token_issuer');
  }
  if (!claims.sub || Number(claims.exp || 0) <= nowSeconds || Number(claims.iat || 0) > nowSeconds + 300) {
    throw new Error('expired_id_token');
  }
  if (claims.auth_time && Number(claims.auth_time) > nowSeconds + 300) {
    throw new Error('invalid_id_token_auth_time');
  }
  return claims;
}
