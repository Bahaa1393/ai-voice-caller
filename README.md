# جهة اتصال ذكية بالصوت (Twilio + OpenAI Realtime API)

المشروع ده عبارة عن سيرفر Node.js بيربط رقم تليفون من **Twilio** بموديل **OpenAI Realtime API** (`gpt-realtime-2.1`) عشان أول ما ترن على الرقم يرد عليك بالصوت باللهجة المصرية وتتكلموا مع بعض في الوقت الفعلي، مع دعم **المقاطعة الطبيعية** (لو قاطعته وأنت بتتكلم بيسكت ويسمعك).

## الملفات
- `index.js`: السيرفر الرئيسي (Fastify + WebSocket bridge بين Twilio و OpenAI).
- `.env.example`: نموذج الإعدادات (المفتاح، الموديل، الصوت، الشخصية، ورسالة الترحيب).
- `package.json`: المكتبات والأوامر.

## المتطلبات
1. **Node.js 18** أو أحدث.
2. حساب **OpenAI** فيه رصيد ومفتاح API بيدعم Realtime API.
3. حساب **Twilio** ورقم تليفون بيدعم المكالمات الصوتية (Voice).
4. **ngrok** للتجربة من جهازك (أو ترفع السيرفر على استضافة زي Railway / Render / Fly.io عشان يشتغل طول الوقت).

> **ملاحظة مهمة لمصر:** أرقام مصر المحلية مش متاحة بشكل مباشر في أغلب خدمات زي Twilio، فغالبًا هتحجز رقم أمريكي أو دولي بيدعم الصوت. الاتصال عليه من موبايلك هيتحسب كمكالمة دولية حسب باقتك (أو تقدر تستخدم تطبيقات اتصال عبر الإنترنت زي Skype/VoIP أرخص).

## خطوات التشغيل

### 1. تثبيت المكتبات
```bash
npm install
```

### 2. إعداد ملف `.env`
انسخ ملف الإعدادات:
```bash
cp .env.example .env
```
وافتح `.env` وحط مفتاحك:
```env
OPENAI_API_KEY=sk-...
OPENAI_REALTIME_MODEL=gpt-realtime-2.1
OPENAI_VOICE=marin
PORT=5050
```
- **لتقليل التكلفة:** تقدر تغيّر الموديل إلى `gpt-realtime-2.1-mini`.
- **الأصوات المتاحة:** `alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse`, `marin`, `cedar`.

### 3. تشغيل السيرفر
```bash
npm start
```
تقدر تتأكد إنه شغال بفتح: `http://localhost:5050/`

### 4. إتاحة السيرفر للإنترنت (للتجربة بـ ngrok)
في تيرمينال تاني شغّل:
```bash
ngrok http 5050
```
هيديك رابط بالشكل ده:
```text
https://xxxx-xx-xx.ngrok-free.app
```

### 5. ربط رقم Twilio بالسيرفر
1. ادخل على **Twilio Console** → **Phone Numbers** → **Manage** → **Active numbers**.
2. اضغط على رقمك.
3. في قسم **Voice Configuration**، عند **A call comes in**:
   - اختار **Webhook**
   - حط الرابط بتاعك + `/incoming-call`، مثال:
     ```text
     https://xxxx-xx-xx.ngrok-free.app/incoming-call
     ```
   - الطريقة: `HTTP POST`
4. اضغط **Save configuration**.

### 6. سجّل الرقم على موبايلك واتصل!
سجّل رقم Twilio في جهات الاتصال على موبايلك بالاسم اللي تحبه، ورن عليه — هيرد عليك فورًا بالترحيب المصري وتقدروا تتكلموا عادي.

## ملاحظة عن الأمان والتشغيل الدائم
- بلاش ترفع ملف `.env` أو مفتاح `OPENAI_API_KEY` على GitHub (ملف `.gitignore` بيمنع ده بالفعل).
- للاستخدام الدائم من غير ما تسيب جهازك شغال، ارفع المشروع على استضافة تدعم WebSockets (زي Railway أو Render أو Fly.io أو VPS)، وحط نفس المتغيرات الموجودة في `.env` في إعدادات الاستضافة، وبعدين حدّث رابط الـ Webhook في Twilio بالرابط الجديد.
