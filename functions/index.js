const crypto = require('node:crypto');
const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getDatabase } = require('firebase-admin/database');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const logger = require('firebase-functions/logger');
const {
  SESSION_TTL_MS,
  MAX_CODE_ATTEMPTS,
  ATTEMPT_WINDOW_MS,
  LOCK_MS,
  normalizePhone,
  isValidPhone,
  createCodeRecord,
  verifyCode,
  codeState,
  sessionToken,
  hashSessionToken,
} = require('./lib/resetLogic');

initializeApp();

const db = getDatabase();
const auth = getAuth();
// Keep in sync with ADMIN_PHONES in index.html. The check below is done
// server-side against the caller's users/{uid} record, never client input.
const ADMIN_PHONES = new Set(['01147975962', '01123543649', '01147758295']);
const GENERIC_CODE_ERROR = 'رقم الهاتف أو الكود المؤقت غير صحيح أو انتهت صلاحيته. تواصل مع الإدارة إذا استمرت المشكلة.';
const callableOptions = {
  region: 'us-central1',
  maxInstances: 10,
  timeoutSeconds: 30,
  memory: '256MiB',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function requireAdmin(request) {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'يجب تسجيل الدخول أولاً.');
  if (request.auth.token?.admin === true) return uid;
  const snap = await db.ref(`users/${uid}`).once('value');
  const user = snap.val() || {};
  if (!ADMIN_PHONES.has(normalizePhone(user.phone || ''))) {
    throw new HttpsError('permission-denied', 'هذه العملية للإدارة فقط.');
  }
  return uid;
}

async function findStudent({ uid, phone }) {
  let authUser = null;
  if (uid) {
    authUser = await auth.getUser(String(uid)).catch(() => null);
  } else if (phone) {
    authUser = await auth.getUserByEmail(`${phone}@sigma.user`).catch(() => null);
  }
  if (!authUser) return null;
  const snap = await db.ref(`users/${authUser.uid}`).once('value');
  const profile = snap.val() || {};
  const profilePhone = normalizePhone(profile.phone || '');
  const emailPhone = normalizePhone(String(authUser.email || '').split('@')[0]);
  const resolvedPhone = profilePhone || emailPhone;
  if (phone && resolvedPhone !== phone) return null;
  return {
    uid: authUser.uid,
    phone: resolvedPhone,
    name: profile.name || authUser.displayName || '',
    profile,
  };
}

exports.createTemporaryPassword = onCall(callableOptions, async (request) => {
  const adminUid = await requireAdmin(request);
  const requestedUid = String(request.data?.uid || '').trim();
  const requestedPhone = normalizePhone(request.data?.phone || '');
  if (!requestedUid && !isValidPhone(requestedPhone)) {
    throw new HttpsError('invalid-argument', 'اختر طالباً أو اكتب رقم هاتف صحيحاً.');
  }

  const student = await findStudent({ uid: requestedUid, phone: requestedPhone });
  if (!student || !isValidPhone(student.phone)) {
    throw new HttpsError('not-found', 'لم يتم العثور على حساب طالب بهذا الرقم.');
  }
  if (ADMIN_PHONES.has(student.phone)) {
    throw new HttpsError('failed-precondition', 'لا يمكن إنشاء كلمة مرور مؤقتة لحساب إدارة.');
  }

  const { code, record } = createCodeRecord({
    uid: student.uid,
    phone: student.phone,
    name: student.name,
    createdBy: adminUid,
  });

  // Replacing the single per-student record atomically invalidates any
  // previous active code. Clear the phone attempt lock so a newly issued
  // code is usable even after earlier guessing attempts.
  await Promise.all([
    db.ref(`passwordResets/codes/${student.uid}`).set(record),
    db.ref(`passwordResets/attempts/${student.phone}`).remove(),
  ]);

  return {
    code,
    studentName: student.name,
    phone: student.phone,
    expiresAt: record.expiresAt,
  };
});

async function registerFailedAttempt(phone, uid) {
  const now = Date.now();
  await db.ref(`passwordResets/attempts/${phone}`).transaction((current) => {
    const cur = current || {};
    const inWindow = now - Number(cur.windowStart || 0) < ATTEMPT_WINDOW_MS;
    const count = inWindow ? Number(cur.count || 0) + 1 : 1;
    return {
      count,
      windowStart: inWindow ? Number(cur.windowStart) : now,
      lastAttemptAt: now,
      lockedUntil: count >= MAX_CODE_ATTEMPTS ? now + LOCK_MS : Number(cur.lockedUntil || 0),
    };
  });
  if (uid) {
    await db.ref(`passwordResets/codes/${uid}`).transaction((current) => {
      if (!current || current.status !== 'active') return current;
      const attempts = Number(current.attempts || 0) + 1;
      return {
        ...current,
        attempts,
        status: attempts >= MAX_CODE_ATTEMPTS ? 'locked' : 'active',
        lastFailedAt: now,
      };
    });
  }
}

exports.verifyTemporaryPassword = onCall(callableOptions, async (request) => {
  const phone = normalizePhone(request.data?.phone || '');
  const code = String(request.data?.code || '').replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660)).trim();
  if (!isValidPhone(phone) || !/^[0-9]{6}$/.test(code)) {
    await sleep(350);
    throw new HttpsError('invalid-argument', GENERIC_CODE_ERROR);
  }

  const attemptSnap = await db.ref(`passwordResets/attempts/${phone}`).once('value');
  const attempt = attemptSnap.val() || {};
  if (Number(attempt.lockedUntil || 0) > Date.now()) {
    await sleep(350);
    throw new HttpsError('resource-exhausted', 'محاولات كثيرة. حاول مرة أخرى بعد قليل أو تواصل مع الإدارة.');
  }

  const student = await findStudent({ phone });
  const recordSnap = student
    ? await db.ref(`passwordResets/codes/${student.uid}`).once('value')
    : null;
  const record = recordSnap?.val() || null;
  const valid = Boolean(
    student &&
    record &&
    record.phone === phone &&
    codeState(record) === 'active' &&
    verifyCode(record, code)
  );

  if (!valid) {
    await registerFailedAttempt(phone, student?.uid || '');
    await sleep(350);
    throw new HttpsError('invalid-argument', GENERIC_CODE_ERROR);
  }

  const { token, tokenHash } = sessionToken();
  const now = Date.now();
  const expiresAt = Math.min(now + SESSION_TTL_MS, Number(record.expiresAt));
  await db.ref(`passwordResets/sessions/${tokenHash}`).set({
    uid: student.uid,
    phone: student.phone,
    name: student.name,
    codeId: record.codeId,
    createdAt: now,
    expiresAt,
  });
  await db.ref(`passwordResets/attempts/${phone}`).remove().catch(() => {});

  return { resetToken: token, expiresAt };
});

exports.completeTemporaryPasswordReset = onCall(callableOptions, async (request) => {
  const token = String(request.data?.resetToken || '');
  const newPassword = String(request.data?.newPassword || '');
  if (!token || newPassword.length < 6 || newPassword.length > 128) {
    throw new HttpsError('invalid-argument', 'كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل.');
  }

  const tokenHash = hashSessionToken(token);
  const sessionSnap = await db.ref(`passwordResets/sessions/${tokenHash}`).once('value');
  const session = sessionSnap.val();
  if (!session || Number(session.expiresAt || 0) <= Date.now()) {
    if (session) await db.ref(`passwordResets/sessions/${tokenHash}`).remove().catch(() => {});
    throw new HttpsError('failed-precondition', 'انتهت جلسة تغيير كلمة المرور. أدخل الكود المؤقت مرة أخرى.');
  }

  const claimId = crypto.randomUUID();
  const claim = await db.ref(`passwordResets/codes/${session.uid}`).transaction((current) => {
    if (
      !current ||
      current.codeId !== session.codeId ||
      current.phone !== session.phone ||
      codeState(current) !== 'active'
    ) return undefined;
    return { ...current, status: 'processing', claimId, claimedAt: Date.now() };
  });
  if (!claim.committed) {
    throw new HttpsError('failed-precondition', GENERIC_CODE_ERROR);
  }

  try {
    await auth.updateUser(session.uid, { password: newPassword });
    await auth.revokeRefreshTokens(session.uid).catch(() => {});
  } catch (error) {
    // Password was not changed, so release the claim and let the student
    // retry within the code/session lifetime.
    await db.ref(`passwordResets/codes/${session.uid}`).transaction((current) => {
      if (!current || current.claimId !== claimId || current.status !== 'processing') return current;
      const { claimId: _claimId, claimedAt: _claimedAt, ...rest } = current;
      return { ...rest, status: 'active' };
    }).catch(() => {});
    logger.error('Temporary password update failed', { uid: session.uid, code: error?.code || 'unknown' });
    throw new HttpsError('internal', 'تعذر تغيير كلمة المرور الآن. حاول مرة أخرى.');
  }

  const usedAt = Date.now();
  // The code stays in "processing" if this final write fails, so it still
  // cannot be reused after the password has changed.
  await db.ref(`passwordResets/codes/${session.uid}`).transaction((current) => {
    if (!current || current.claimId !== claimId) return current;
    const { salt: _salt, codeHash: _codeHash, claimId: _claimId, claimedAt: _claimedAt, ...rest } = current;
    return { ...rest, status: 'used', usedAt };
  }).catch((error) => logger.error('Failed to mark reset code used', { uid: session.uid, error: String(error) }));

  await Promise.all([
    db.ref(`passwordResets/sessions/${tokenHash}`).remove().catch(() => {}),
    db.ref('passwordResets/usage').push({
      uid: session.uid,
      name: session.name || '',
      phone: session.phone,
      usedAt,
    }).catch((error) => logger.error('Failed to log reset usage', { uid: session.uid, error: String(error) })),
  ]);

  return { ok: true };
});

exports.getTemporaryPasswordDashboard = onCall(callableOptions, async (request) => {
  await requireAdmin(request);
  const [codesSnap, usageSnap] = await Promise.all([
    db.ref('passwordResets/codes').once('value'),
    db.ref('passwordResets/usage').orderByChild('usedAt').limitToLast(50).once('value'),
  ]);
  const now = Date.now();
  const codes = Object.values(codesSnap.val() || {})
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
  const usage = Object.values(usageSnap.val() || {})
    .map((entry) => ({
      name: entry.name || '',
      phone: entry.phone || '',
      usedAt: Number(entry.usedAt || 0),
    }))
    .sort((a, b) => b.usedAt - a.usedAt);
  return { codes, usage };
});
