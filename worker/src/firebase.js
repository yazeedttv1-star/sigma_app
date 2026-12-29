import { signServiceAccountJwt, verifyFirebaseIdToken } from './crypto.js';

const OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/firebase.database',
  'https://www.googleapis.com/auth/identitytoolkit',
  'https://www.googleapis.com/auth/userinfo.email',
];

let cachedAccessToken = null;
let cachedAccessTokenExpiresAt = 0;
let cachedJwks = null;
let cachedJwksExpiresAt = 0;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function parseServiceAccount(env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    throw new HttpError(503, 'خدمة كلمة المرور المؤقتة غير مفعّلة بعد.');
  }
  try {
    const account = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
    if (!account.client_email || !account.private_key) throw new Error('missing_fields');
    return account;
  } catch {
    throw new HttpError(503, 'خدمة كلمة المرور المؤقتة غير مفعّلة بعد.');
  }
}

async function getAccessToken(env) {
  const now = Date.now();
  if (cachedAccessToken && cachedAccessTokenExpiresAt > now + 60_000) return cachedAccessToken;
  const account = parseServiceAccount(env);
  const assertion = await signServiceAccountJwt(account, OAUTH_SCOPES);
  const response = await fetch(account.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    throw new HttpError(503, 'خدمة كلمة المرور المؤقتة غير متاحة حالياً.');
  }
  cachedAccessToken = data.access_token;
  cachedAccessTokenExpiresAt = now + Number(data.expires_in || 3600) * 1000;
  return cachedAccessToken;
}

function databaseUrl(env, path, query = {}) {
  const base = String(env.FIREBASE_DATABASE_URL || '').replace(/\/$/, '');
  if (!base) throw new HttpError(503, 'خدمة كلمة المرور المؤقتة غير مفعّلة بعد.');
  const encodedPath = path.split('/').filter(Boolean).map(encodeURIComponent).join('/');
  const url = new URL(`${base}/${encodedPath}.json`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return url;
}

async function firebaseFetch(env, url, options = {}) {
  const token = await getAccessToken(env);
  return fetch(url, {
    ...options,
    headers: {
      authorization: `Bearer ${token}`,
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });
}

export async function dbGet(env, path, query) {
  const response = await firebaseFetch(env, databaseUrl(env, path, query));
  if (!response.ok) throw new HttpError(503, 'خدمة كلمة المرور المؤقتة غير متاحة حالياً.');
  return response.json();
}

export async function dbGetWithEtag(env, path) {
  const response = await firebaseFetch(env, databaseUrl(env, path), {
    headers: { 'x-firebase-etag': 'true' },
  });
  if (!response.ok) throw new HttpError(503, 'خدمة كلمة المرور المؤقتة غير متاحة حالياً.');
  return { value: await response.json(), etag: response.headers.get('etag') };
}

export async function dbPut(env, path, value, etag) {
  const response = await firebaseFetch(env, databaseUrl(env, path), {
    method: 'PUT',
    headers: etag ? { 'if-match': etag } : {},
    body: JSON.stringify(value),
  });
  if (response.status === 412) return { committed: false, value: await response.json().catch(() => null) };
  if (!response.ok) throw new HttpError(503, 'خدمة كلمة المرور المؤقتة غير متاحة حالياً.');
  return { committed: true, value: await response.json().catch(() => value) };
}

export async function dbDelete(env, path) {
  const response = await firebaseFetch(env, databaseUrl(env, path), { method: 'DELETE' });
  if (!response.ok) throw new HttpError(503, 'خدمة كلمة المرور المؤقتة غير متاحة حالياً.');
}

export async function dbPush(env, path, value) {
  const response = await firebaseFetch(env, databaseUrl(env, path), {
    method: 'POST',
    body: JSON.stringify(value),
  });
  if (!response.ok) throw new HttpError(503, 'خدمة كلمة المرور المؤقتة غير متاحة حالياً.');
  return response.json();
}

// Optimistic transaction using RTDB ETags. The updater may return
// undefined to abort without writing.
export async function dbTransact(env, path, updater, maxRetries = 5) {
  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    const { value, etag } = await dbGetWithEtag(env, path);
    const next = updater(value);
    if (next === undefined) return { committed: false, value };
    const result = await dbPut(env, path, next, etag);
    if (result.committed) return { committed: true, value: next };
  }
  throw new HttpError(503, 'خدمة كلمة المرور المؤقتة مشغولة حالياً. حاول مرة أخرى.');
}

async function identityToolkit(env, method, body) {
  const projectId = env.FIREBASE_PROJECT_ID;
  if (!projectId) throw new HttpError(503, 'خدمة كلمة المرور المؤقتة غير مفعّلة بعد.');
  const response = await firebaseFetch(
    env,
    `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/accounts:${method}`,
    { method: 'POST', body: JSON.stringify(body) },
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new HttpError(response.status === 404 ? 404 : 503, 'تعذر الوصول إلى حساب الطالب.');
    error.firebaseStatus = response.status;
    throw error;
  }
  return data;
}

export async function lookupAuthUser(env, { uid, email }) {
  const body = uid ? { localId: [String(uid)] } : { email: [String(email)] };
  try {
    const data = await identityToolkit(env, 'lookup', body);
    return data.users?.[0] || null;
  } catch (error) {
    if (error.firebaseStatus === 404) return null;
    throw error;
  }
}

export async function updateAuthPassword(env, uid, newPassword) {
  await identityToolkit(env, 'update', {
    localId: uid,
    password: newPassword,
    // validSince revokes refresh tokens issued before this moment.
    validSince: String(Math.floor(Date.now() / 1000)),
  });
}

async function getGoogleJwks() {
  const now = Date.now();
  if (cachedJwks && cachedJwksExpiresAt > now) return cachedJwks;
  const response = await fetch(
    'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com',
  );
  if (!response.ok) throw new HttpError(503, 'تعذر التحقق من تسجيل الدخول حالياً.');
  cachedJwks = await response.json();
  const maxAge = Number((response.headers.get('cache-control') || '').match(/max-age=(\d+)/)?.[1] || 3600);
  cachedJwksExpiresAt = now + maxAge * 1000;
  return cachedJwks;
}

export async function requireFirebaseUser(request, env) {
  const authorization = request.headers.get('authorization') || '';
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) throw new HttpError(401, 'يجب تسجيل الدخول أولاً.');
  try {
    return await verifyFirebaseIdToken(match[1], env.FIREBASE_PROJECT_ID, await getGoogleJwks());
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(401, 'انتهت جلسة تسجيل الدخول. سجّل دخولك مرة أخرى.');
  }
}
