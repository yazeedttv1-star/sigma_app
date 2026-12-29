# كلمة المرور المؤقتة — نشر وتشغيل

## ما تم تنفيذه

- `functions/index.js`: أربع Callable Functions (Gen 2):
  - `createTemporaryPassword`: للإدارة فقط، تولّد كودًا من 6 أرقام صالحًا ساعة واحدة ومرة واحدة.
  - `verifyTemporaryPassword`: تتحقق من رقم الهاتف والكود مع حد محاولات وقفل مؤقت، ثم تصدر جلسة قصيرة (10 دقائق كحد أقصى ولا تتجاوز انتهاء الكود).
  - `completeTemporaryPasswordReset`: تستهلك الكود ذريًا، تغيّر كلمة مرور Firebase Auth عبر Admin SDK، وتسجل الاستخدام.
  - `getTemporaryPasswordDashboard`: للإدارة فقط، تعرض سجل الاستخدام وحالة الأكواد دون الكود أو hash/salt.
- الأكواد لا تُحفظ كنص صريح؛ تُحفظ بصورة scrypt hash مع salt في `passwordResets/codes/{uid}`.
- توليد كود جديد لطالب يلغي أي كود نشط سابق له.
- الواجهة في `index.html`: خانة «كلمة مرور مؤقتة» بدل خانة التحكم في السلسلة في لوحة الإدارة، و«نسيت كلمة المرور؟» في تسجيل الدخول.

## خطوات النشر لمالك مشروع Firebase

> Cloud Functions تتطلب عادةً خطة Blaze. لا تنشر قواعد Realtime Database من هذا المستودع قبل مراجعة القواعد الحالية في Firebase Console.

1. افتح Firebase Console لمشروع `sigma-6f162` وتأكد أن الخطة Blaze مفعّلة.
2. من مجلد المستودع:
   ```bash
   cd functions && npm install && npm test && cd ..
   firebase login
   firebase use sigma-6f162
   firebase deploy --only functions
   ```
3. إذا طلب Firebase تفعيل APIs (Cloud Functions / Cloud Build / Artifact Registry)، وافق على تفعيلها ثم أعد أمر النشر.
4. بعد نجاح النشر، جرّب بحساب طالب تجريبي تملكه: ولّد كودًا من لوحة الإدارة، ثم سجّل الخروج واستخدم «نسيت كلمة المرور؟».

## مقترح قواعد Realtime Database (دمج فقط، لا استبدال أعمى)

أضف هذا المسار داخل قواعدك الحالية بحيث لا يستطيع العميل قراءة أو تعديل الأكواد/الجلسات/السجل مباشرة. الدوال تستخدم Admin SDK وتتجاوز القواعد:

```json
{
  "rules": {
    "passwordResets": {
      ".read": false,
      ".write": false
    }
  }
}
```

هذا المقتطف موجود أيضًا في `database.rules.password-reset.json` كمرجع جزئي فقط، و`firebase.json` لا يشير إليه حتى لا يُنشر بالخطأ فوق قواعد الإنتاج الحالية.
