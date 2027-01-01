import {
  GENERIC_CODE_ERROR,
  MAX_CODE_ATTEMPTS,
  SESSION_TTL_MS,
  codeState,
  isLocked,
  isValidPhone,
  nextAttemptState,
  normalizeCode,
  normalizePhone,
} from './logic.js';
import {
  createCodeRecord,
  createSessionToken,
  sha256Hex,
  verifyCode,
} from './crypto.js';
import {
  HttpError,
  dbDelete,
  dbGet,
  dbPush,
  dbPut,
  dbTransact,
  lookupAuthUser,
  requireFirebaseUser,
  updateAuthPassword,
} from './firebase.js';

const DEFAULT_ADMIN_PHONES = ['01147975962', '01123543649', '01147758295'];
const DEFAULT_ALLOWED_ORIGINS = [
  'https://sigma-edu.web.app',
  'https://sigma-6f162.web.app',
  'https://sigma-6f162.firebaseapp.com',
  'https://yazeedttv1-star.github.io',
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function allowedOrigins(env) {
  const configured = String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  return configured.length ? configured : DEFAULT_ALLOWED_ORIGINS;
}

function corsHeaders(request, env) {
  const origin = request.headers.get('origin') || '';
  const headers = {
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-max-age': '86400',
    vary: 'Origin',
  };
  if (origin && allowedOrigins(env).includes(origin)) {
    headers['access-control-allow-origin'] = origin;
  }
  return headers;
}

function json(request, env, status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...corsHeaders(request, env),
    },
  });
}

async function readJson(request) {
  const length = Number(request.headers.get('content-length') || 0);
  if (length > 16384) throw new HttpError(413, 'الطلب كبير جداً.');
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, 'طلب غير صحيح.');
  }
}

function adminPhones(env) {
  const configured = String(env.ADMIN_PHONES || '')
    .split(',')
    .map(normalizePhone)
    .filter(Boolean);
  return new Set(configured.length ? configured : DEFAULT_ADMIN_PHONES);
}

async function requireAdmin(request, env) {
  const claims = await requireFirebaseUser(request, env);
  if (claims.admin === true) return claims.sub;
  const profile = await dbGet(env, `users/${claims.sub}`);
  if (!adminPhones(env).has(normalizePhone(profile?.phone || ''))) {
    throw new HttpError(403, 'هذه العملية للإدارة فقط.');
  }
  return claims.sub;
}

async function findStudent(env, { uid, phone }) {
  const authUser = await lookupAuthUser(env, {
    uid,
    email: phone ? `${phone}@sigma.user` : '',
  });
  if (!authUser?.localId) return null;
  const profile = (await dbGet(env, `users/${authUser.localId}`)) || {};
  const profilePhone = normalizePhone(profile.phone || '');
  const emailPhone = normalizePhone(String(authUser.email || '').split('@')[0]);
  const resolvedPhone = profilePhone || emailPhone;
  if (phone && resolvedPhone !== phone) return null;
  return {
    uid: authUser.localId,
    phone: resolvedPhone,
    name: profile.name || authUser.displayName || '',
  };
}

async function createTemporaryPassword(request, env) {
  const adminUid = await requireAdmin(request, env);
  const body = await readJson(request);
  const requestedUid = String(body.uid || '').trim();
  const requestedPhone = normalizePhone(body.phone || '');
  if (!requestedUid && !isValidPhone(requestedPhone)) {
    throw new HttpError(400, 'اختر حساباً أو اكتب رقم هاتف صحيحاً.');
  }
  const student = await findStudent(env, { uid: requestedUid, phone: requestedPhone });
  if (!student || !isValidPhone(student.phone)) {
    throw new HttpError(404, 'لم يتم العثور على حساب بهذا الرقم.');
  }
  // Admin/supervisor accounts are allowed too: only an admin can create a
  // code (requireAdmin above), and the code stays one-time / 1-hour.
  const { code, record } = await createCodeRecord({
    uid: student.uid,
    phone: student.phone,
    name: student.name,
    createdBy: adminUid,
  });
  // Replacing the single per-student record invalidates any previous code.
  await dbPut(env, `passwordResets/codes/${student.uid}`, record);
  await dbDelete(env, `passwordResets/attempts/${student.phone}`).catch(() => {});
  return {
    code,
    studentName: student.name,
    phone: student.phone,
    expiresAt: record.expiresAt,
  };
}

async function registerFailedAttempt(env, phone, uid, ipHash) {
  const now = Date.now();
  await dbTransact(env, `passwordResets/attempts/${phone}`, (current) =>
    nextAttemptState(current, now),
  );
  if (ipHash) {
    await dbTransact(env, `passwordResets/ipAttempts/${ipHash}`, (current) =>
      nextAttemptState(current, now),
    ).catch(() => {});
  }
  if (uid) {
    await dbTransact(env, `passwordResets/codes/${uid}`, (current) => {
      if (!current || current.status !== 'active') return undefined;
      const attempts = Number(current.attempts || 0) + 1;
      return {
        ...current,
        attempts,
        status: attempts >= MAX_CODE_ATTEMPTS ? 'locked' : 'active',
        lastFailedAt: now,
      };
    }).catch(() => {});
  }
}

async function verifyTemporaryPassword(request, env) {
  const body = await readJson(request);
  const phone = normalizePhone(body.phone || '');
  const code = normalizeCode(body.code || '');
  const ip = request.headers.get('cf-connecting-ip') || '';
  const ipHash = ip ? await sha256Hex(ip) : '';
  if (!isValidPhone(phone) || !/^[0-9]{6}$/.test(code)) {
    await sleep(350);
    throw new HttpError(400, GENERIC_CODE_ERROR);
  }
  const [attempt, ipAttempt] = await Promise.all([
    dbGet(env, `passwordResets/attempts/${phone}`),
    ipHash ? dbGet(env, `passwordResets/ipAttempts/${ipHash}`) : null,
  ]);
  if (isLocked(attempt) || isLocked(ipAttempt)) {
    await sleep(350);
    throw new HttpError(429, 'محاولات كثيرة. حاول مرة أخرى بعد قليل أو تواصل مع الإدارة.');
  }

  const student = await findStudent(env, { phone }).catch(() => null);
  const record = student ? await dbGet(env, `passwordResets/codes/${student.uid}`) : null;
  const valid = Boolean(
    student &&
      record &&
      record.phone === phone &&
      codeState(record) === 'active' &&
      (await verifyCode(record, code)),
  );
  if (!valid) {
    await registerFailedAttempt(env, phone, student?.uid || '', ipHash);
    await sleep(350);
    throw new HttpError(400, GENERIC_CODE_ERROR);
  }

  const { token, tokenHash } = await createSessionToken();
  const now = Date.now();
  const expiresAt = Math.min(now + SESSION_TTL_MS, Number(record.expiresAt));
  await dbPut(env, `passwordResets/sessions/${tokenHash}`, {
    uid: student.uid,
    phone: student.phone,
    name: student.name,
    codeId: record.codeId,
    createdAt: now,
    expiresAt,
  });
  await Promise.all([
    dbDelete(env, `passwordResets/attempts/${phone}`).catch(() => {}),
    ipHash ? dbDelete(env, `passwordResets/ipAttempts/${ipHash}`).catch(() => {}) : null,
  ]);
  return { resetToken: token, expiresAt };
}

async function completeTemporaryPasswordReset(request, env) {
  const body = await readJson(request);
  const token = String(body.resetToken || '');
  const newPassword = String(body.newPassword || '');
  if (!token || newPassword.length < 6 || newPassword.length > 128) {
    throw new HttpError(400, 'كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل.');
  }
  const tokenHash = await sha256Hex(token);
  const session = await dbGet(env, `passwordResets/sessions/${tokenHash}`);
  if (!session || Number(session.expiresAt || 0) <= Date.now()) {
    if (session) await dbDelete(env, `passwordResets/sessions/${tokenHash}`).catch(() => {});
    throw new HttpError(400, 'انتهت جلسة تغيير كلمة المرور. أدخل الكود المؤقت مرة أخرى.');
  }

  const claimId = crypto.randomUUID();
  const claim = await dbTransact(env, `passwordResets/codes/${session.uid}`, (current) => {
    if (
      !current ||
      current.codeId !== session.codeId ||
      current.phone !== session.phone ||
      codeState(current) !== 'active'
    ) {
      return undefined;
    }
    return { ...current, status: 'processing', claimId, claimedAt: Date.now() };
  });
  if (!claim.committed) throw new HttpError(400, GENERIC_CODE_ERROR);

  try {
    await updateAuthPassword(env, session.uid, newPassword);
  } catch {
    await dbTransact(env, `passwordResets/codes/${session.uid}`, (current) => {
      if (!current || current.claimId !== claimId || current.status !== 'processing') return undefined;
      const { claimId: _claimId, claimedAt: _claimedAt, ...rest } = current;
      return { ...rest, status: 'active' };
    }).catch(() => {});
    throw new HttpError(503, 'تعذر تغيير كلمة المرور الآن. حاول مرة أخرى.');
  }

  const usedAt = Date.now();
  // If this write fails the code remains "processing", so it still cannot
  // be reused after the password has changed.
  await dbTransact(env, `passwordResets/codes/${session.uid}`, (current) => {
    if (!current || current.claimId !== claimId) return undefined;
    const {
      salt: _salt,
      codeHash: _codeHash,
      claimId: _claimId,
      claimedAt: _claimedAt,
      ...rest
    } = current;
    return { ...rest, status: 'used', usedAt };
  }).catch(() => {});
  await Promise.all([
    dbDelete(env, `passwordResets/sessions/${tokenHash}`).catch(() => {}),
    dbPush(env, 'passwordResets/usage', {
      uid: session.uid,
      name: session.name || '',
      phone: session.phone,
      usedAt,
    }).catch(() => {}),
  ]);
  return { ok: true };
}

function recordValues(data) {
  if (!data || typeof data !== 'object') return [];
  return Object.values(data).filter(
    (entry) => entry && typeof entry === 'object' && !Array.isArray(entry),
  );
}

export function buildDashboard(codesData, usageData, now = Date.now()) {
  const codes = recordValues(codesData)
    .map((record) => ({
      name: record.name || '',
      phone: record.phone || '',
      status: codeState(record, now),
      createdAt: Number(record.createdAt || 0),
      expiresAt: Number(record.expiresAt || 0),
      usedAt: Number(record.usedAt || 0) || null,
      attempts: Number(record.attempts || 0),
    }))
    .sort((a, b) => Math.max(b.usedAt || 0, b.createdAt) - Math.max(a.usedAt || 0, a.createdAt))
    .slice(0, 50);
  const usage = recordValues(usageData)
    .map((entry) => ({
      name: entry.name || '',
      phone: entry.phone || '',
      usedAt: Number(entry.usedAt || 0),
    }))
    .sort((a, b) => b.usedAt - a.usedAt)
    .slice(0, 50);
  return { codes, usage };
}

async function getDashboard(request, env) {
  await requireAdmin(request, env);
  // Do not query RTDB with orderBy="usedAt": that requires a matching
  // .indexOn rule, and without it Firebase rejects the whole dashboard
  // request. Read the usage node plainly and sort/trim locally instead.
  const [codesData, usageData] = await Promise.all([
    dbGet(env, 'passwordResets/codes'),
    dbGet(env, 'passwordResets/usage'),
  ]);
  return buildDashboard(codesData, usageData);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('origin') || '';
    if (origin && !allowedOrigins(env).includes(origin)) {
      return json(request, env, 403, { error: 'غير مصرح لهذا الموقع.' });
    }
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }
    try {
      if (request.method === 'GET' && url.pathname === '/') {
        return json(request, env, 200, { ok: true, service: 'sigma-temporary-password' });
      }
      if (request.method === 'POST' && url.pathname === '/create') {
        return json(request, env, 200, await createTemporaryPassword(request, env));
      }
      if (request.method === 'POST' && url.pathname === '/verify') {
        return json(request, env, 200, await verifyTemporaryPassword(request, env));
      }
      if (request.method === 'POST' && url.pathname === '/complete') {
        return json(request, env, 200, await completeTemporaryPasswordReset(request, env));
      }
      if (request.method === 'GET' && url.pathname === '/dashboard') {
        return json(request, env, 200, await getDashboard(request, env));
      }
      return json(request, env, 404, { error: 'غير موجود.' });
    } catch (error) {
      if (error instanceof HttpError) return json(request, env, error.status, { error: error.message });
      console.error('temporary-password worker error', error?.message || 'unknown');
      return json(request, env, 503, { error: 'خدمة كلمة المرور المؤقتة غير متاحة حالياً.' });
    }
  },
};
