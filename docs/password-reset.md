# كلمة المرور المؤقتة — الحل المجاني

يزيد رفض ترقية Firebase إلى Blaze، لذلك الحل المعتمد هو **Cloudflare Worker على الخطة المجانية** بدل Firebase Cloud Functions.

## ما تم تنفيذه

- الواجهة في `index.html` كما هي: خانة «كلمة مرور مؤقتة» بدل خانة التحكم في السلسلة في لوحة الإدارة، داش بورد «مين استخدمها؟»، و«نسيت كلمة المرور؟» في تسجيل الدخول، وأيقونة واتساب فوق SIGMA AI.
- الواجهة تستدعي الـ Worker عبر ثابت واحد:
  ```js
  const TEMP_PASSWORD_API_URL='https://sigma-temp-password.yazeedttv1.workers.dev';
  ```
  إذا كان فارغًا تظهر رسالة أن الخدمة غير مفعّلة بعد. بعد نشر الـ Worker يوضع رابطه هنا فقط.
- `worker/` يحتوي كود Cloudflare Worker:
  - `POST /create`: للإدارة فقط. يتحقق من Firebase ID token وتوقيعه وصلاحية الإدارة، ثم يولّد كودًا من 6 أرقام صالحًا ساعة واحدة ومرة واحدة.
  - `POST /verify`: يتحقق من رقم الهاتف والكود مع حد محاولات وقفل مؤقت، ثم يصدر جلسة قصيرة hashed.
  - `POST /complete`: يستهلك الكود ذريًا عبر RTDB ETag، يغيّر كلمة مرور Firebase Auth عبر Identity Toolkit Admin API، يلغي refresh tokens القديمة، ويسجل الاستخدام.
  - `GET /dashboard`: للإدارة فقط، يعرض سجل الاستخدام وحالة الأكواد دون الكود أو hash/salt.
- الأكواد تُحفظ PBKDF2 hash مع salt في `passwordResets/codes/{uid}`، لا كنص صريح.
- CORS مقيد بنطاقات سيجما المعروفة في `worker/wrangler.toml`.
- مفتاح Firebase service account يوضع في Cloudflare Secret باسم `FIREBASE_SERVICE_ACCOUNT_JSON` فقط، ولا يوضع في المستودع أو الشات.

## خطوات النشر المجاني

الخطوات الكاملة في `worker/README.md`. باختصار:

1. إنشاء حساب Cloudflare مجاني.
2. إنشاء Firebase service account key من **Firebase Console → Project settings → Service accounts**، دون إرساله في الشات أو رفعه إلى GitHub.
3. من مجلد `worker`: تثبيت الحزم، تسجيل دخول Wrangler، رفع المفتاح كـ Secret، ثم `npx wrangler deploy`.
4. وضع رابط Worker المنشور في `TEMP_PASSWORD_API_URL` داخل `index.html` ودفع/نشر الموقع.
5. مراجعة قواعد Realtime Database الحالية في Firebase Console، ثم دمج مسار `passwordResets` من `database.rules.password-reset.json` داخلها. لا تستبدل كل القواعد بالمقتطف وحده.
6. التجربة بحساب طالب تجريبي يملكه مالك المشروع.

حتى يتم نشر الـ Worker ووضع رابطه، الميزة غير مفعّلة فعليًا في الإنتاج رغم جاهزية الكود والواجهة.

## خيار Firebase Functions القديم

مجلد `functions/` باقٍ كخيار اختياري إذا تقرر استخدام Blaze لاحقًا، لكنه غير مستخدم في الحل المجاني الحالي ولا يحتاج نشرًا.
