# كلمة المرور المؤقتة — Cloudflare Worker مجانًا

هذا هو الحل المجاني بدل Firebase Cloud Functions وBlaze. الـ Worker يعمل على خطة Cloudflare Workers المجانية، ويتواصل مع Firebase Auth وRealtime Database من جهة الخادم.

## الأمان باختصار

- كود الطالب 6 أرقام، صالح ساعة واحدة، ويُستخدم مرة واحدة.
- الكود لا يُحفظ كنص صريح؛ يُحفظ PBKDF2 hash مع salt في `passwordResets/codes/{uid}`.
- توليد كود جديد يلغي الكود السابق للطالب.
- 5 محاولات خاطئة تؤدي إلى قفل مؤقت 15 دقيقة، مع حد إضافي بحسب عنوان IP.
- جلسة تغيير كلمة المرور قصيرة (10 دقائق كحد أقصى) وتُحفظ hashed فقط.
- توليد الكود والداش بورد للإدارة فقط: الـ Worker يتحقق من Firebase ID token وتوقيعه، ثم من رقم هاتف الإدارة في `users/{uid}` أو claim باسم `admin`.
- مفتاح Firebase service account لا يوضع في المستودع أبدًا؛ يوضع في Cloudflare Secret فقط.

## خطوات النشر لمالك المشروع

> لا ترسل ملف service account أو محتواه في الشات أو GitHub. ارفعه بنفسك كـ Secret في Cloudflare.

1. أنشئ حسابًا مجانيًا على Cloudflare إذا لم يكن لديك حساب.
2. في Firebase Console لمشروع `sigma-6f162`:
   - افتح **Project settings → Service accounts**.
   - اضغط **Generate new private key** ونزّل ملف JSON. احتفظ به في مكان آمن ولا ترفعه إلى GitHub.
3. من مجلد المستودع:
   ```bash
   cd worker
   npm install
   npm test
   npx wrangler login
   ```
4. ارفع محتوى ملف service account كـ Secret. الأمر التالي يطلب لصق القيمة في الطرفية؛ الصق محتوى JSON كاملًا ثم اضغط Enter:
   ```bash
   npx wrangler secret put FIREBASE_SERVICE_ACCOUNT_JSON
   ```
   بديل من لوحة Cloudflare: **Workers & Pages → sigma-temporary-password → Settings → Variables and Secrets → Add → Secret**، والاسم `FIREBASE_SERVICE_ACCOUNT_JSON` والقيمة هي محتوى JSON كاملًا. إذا أنشأت الـ Worker من اللوحة أولًا، تأكد أن الكود المنشور هو كود هذا المجلد.
5. انشر الـ Worker:
   ```bash
   npx wrangler deploy
   ```
   سيظهر رابط مثل `https://sigma-temporary-password.<your-subdomain>.workers.dev`.
6. ضع الرابط في `index.html` في الثابت:
   ```js
   const TEMP_PASSWORD_API_URL='https://sigma-temporary-password.<your-subdomain>.workers.dev';
   ```
   ثم ادفع التعديل وانشر الموقع كالمعتاد. إذا كان الثابت فارغًا، تعرض الواجهة أن الخدمة غير مفعّلة بعد.
7. في Firebase Console، راجع قواعد Realtime Database الحالية أولًا، ثم ادمج مسار `passwordResets` من `../database.rules.password-reset.json` داخل القواعد الحالية بحيث لا يقرأ العميل الأكواد أو يعدّلها مباشرة. لا تستبدل كل القواعد بالمقتطف وحده.
8. جرّب بحساب طالب تجريبي تملكه: ولّد كودًا من لوحة الإدارة، سجّل الخروج، ثم استخدم «نسيت كلمة المرور؟» وتأكد أن الكود لا يعمل مرة ثانية وأن الاستخدام ظهر في الداش بورد.

## الإعدادات العامة

`wrangler.toml` يحتوي فقط إعدادات عامة: مشروع Firebase، رابط قاعدة البيانات، نطاقات الموقع المسموحة لـ CORS، وأرقام هواتف الإدارة. إذا تغيّر نطاق الموقع، حدّث `ALLOWED_ORIGINS`. إذا تغيّرت أرقام الإدارة، حدّث `ADMIN_PHONES` وأعد النشر.

## ملاحظة عن Firebase Functions

مجلد `../functions/` باقٍ كخيار اختياري لمن يريد Blaze لاحقًا، لكنه غير مستخدم في الحل المجاني الحالي.
