# ConnectApp Real — Standalone Backend

Runs **outside Muse**. Implements `~/workspace/connectapp-android/BACKEND_API.md`
exactly, so the Capacitor APK can point `API_BASE` at it.

**No OTP / SMS.** The user removed OTP — do not add it back.

**No "100% secure" claim.** No automated check can give a literal 100%
guarantee, and this README does not make one.

## মুখ যাচাই (Face verification) — সীমাবদ্ধতা, সত্যি করে

| Mode | কী করে | কী করে না |
|---|---|---|
| `FACE_PROVIDER=local` (default, কোনো API key লাগে না) | দুটো ছবিই আসল, নষ্ট-না-হওয়া, ফাঁকা-না-হওয়া JPG/PNG/WebP কি না যাচাই করে। ফাঁকা সাদা ছবি বাতিল হয়। | ছবিতে আসল মানুষের মুখ আছে কি না, দুটো মুখ একই মানুষের কি না, আর জেন্ডার মিলছে কি না — এগুলো যাচাই করতে **পারে না**। ছবির ছবি, কুকুরের ছবি, ল্যান্ডস্কেপ — ফাঁকা না হলে পাস করবে। |
| `FACE_PROVIDER=openai` + `OPENAI_API_KEY` | Vision মডেল দিয়ে যাচাই: দুটোতেই মুখ আছে কি না, একই মানুষ কি না, confidence ≥ 85 হলে তবেই পাস। | তাও 100% গ্যারান্টি দিতে পারে না। জেন্ডার যাচাইয়ের দাবি কোনো মোডেই করা হয় না — জেন্ডার নিজের দেওয়া তথ্য, বাধ্যতামূলক। |

Production-এ আসল মুখ-মিল যাচাই চাইলে `FACE_PROVIDER=openai` আর একটি
OpenAI API key লাগবে (platform.openai.com)। Key ছাড়া `openai` মোডে
signup 500 দিয়ে ব্যর্থ হবে — ভুল করে চালু হয়ে যাবে না।

## চালানো (Run locally)

```bash
cd connectapp-backend
npm install
cp .env.example .env   # প্রয়োজনে FACE_PROVIDER / OPENAI_API_KEY বসান
npm start              # http://localhost:3000
```

Health check: `curl http://localhost:3000/health` — এতে কোন face mode
চলছে তাও দেখাবে।

## Deploy করা (public HTTPS URL পেতে)

এই কোড শুধু সার্ভার। Public URL পেতে hosting লাগবে — এখানে কোনো
hosting অ্যাকাউন্ট বানানো হয়নি, কারণ ব্যবহারকারীর অ্যাকাউন্ট ছাড়া
সেটা করা যায় না।

1. **Render** (সহজ): render.com → New → Web Service → এই ফোল্ডারটির
   Git repo দিন → Build Command: `npm install` → Start Command:
   `npm start`। Environment-এ `FACE_PROVIDER` আর (চাইলে)
   `OPENAI_API_KEY` বসান। Render বিনামূল্যের tier-এ HTTPS URL দেয়।
2. **Railway / Fly.io**: একইভাবে — repo দিন, `npm install` + `npm start`,
   `PORT` ওরা নিজেরা বসায়।
3. **VPS** (নিজের সার্ভার): Node 22+ বসান, এই ফোল্ডার কপি করুন,
   `npm install`, `npm start` (বা pm2 দিয়ে চালান), আর Nginx দিয়ে
   HTTPS (Let's Encrypt) বসান।

Deploy-এর পর APK-তে `www/app.js`-এ `API_BASE` বসান:
`const API_BASE = 'https://আপনার-backend-url';` তারপর APK আবার বানান।

**ডেটা নোট:** SQLite ফাইল `data/connectapp.db`-তে থাকে আর ছবি
`uploads/`-এ থাকে। Render-এর ফ্রি tier-এ redeploy হলে ডিস্কের ডেটা
মুছে যেতে পারে — স্থায়ী ব্যবহারের জন্য paid disk / object storage
ব্যবহার করুন।

## নিরাপত্তা (Security)

- পাসওয়ার্ড: PBKDF2-HMAC-SHA256, 120,000 iteration, per-user salt।
  শুধু salt + hash থাকে, পাসওয়ার্ড কখনো plain text-এ থাকে না, লগ হয় না।
- সেশন: 32-byte random টোকেন, SHA-256 hash করে DB-তে রাখা হয়,
  মেয়াদ 30 দিন। Logout করলে সার্ভার থেকে মুছে যায়।
- ক্যাপচা: একবারের, 5 মিনিটের মেয়াদ, purpose-bound (signup = গুণ,
  login = যোগ), উত্তর কখনো ক্লায়েন্টকে দেওয়া হয় না।
- লকআউট: 5 বার ভুল পাসওয়ার্ড → 15 মিনিট লক। সফল লগইনে কাউন্টার রিসেট।
- Rate limit: signup 5/ঘণ্টা/IP, login 10/ঘণ্টা/অ্যাকাউন্ট,
  captcha 5/মিনিট/IP।
- মুখের ছবি: signup-এর সময় মেমোরিতে যাচাই করে ফেলে দেওয়া হয় —
  ডিস্কে বা ডেটাবেসে রাখা হয় না।
- অন্যের ফোন নাম্বার, পাসওয়ার্ড hash/salt কখনো API দিয়ে দেওয়া হয় না।

## API সংক্ষেপ

| Endpoint | কাজ |
|---|---|
| `POST /auth/captcha` | `{purpose: "signup"\|"login"}` → `{captchaId, question}` |
| `POST /auth/signup` | multipart: name, phone, password, gender, profilePhoto, selfie, captchaId, captchaAnswer |
| `POST /auth/login` | `{phone, password, captchaId, captchaAnswer}` |
| `POST /auth/logout` | Bearer token |
| `GET /users?q=` | সদস্য তালিকা (Bearer) |
| `GET /photos`, `POST /photos`, `GET /photos/:id`, `DELETE /photos/:id` | ফটো ফিড |
| `POST /calls`, `GET /calls/incoming`, `POST /calls/:id/answer`, `POST /calls/:id/ice`, `GET /calls/:id`, `POST /calls/:id/end` | WebRTC signaling (শুধু signaling, মিডিয়া peer-to-peer, রেকর্ড হয় না) |
| `POST /messages` | টেক্সট মেসেজ পাঠানো (Bearer): `{toUserId, text}` — শুধু টেক্সট, সর্বোচ্চ ২০০০ অক্ষর |
| `GET /messages?with=<userId অথবা phone>` | একজনের সাথে কথার ইতিহাস (Bearer), পুরনো মেসেজ আগে |

সব error: `{ "message": "<বাংলা বার্তা>" }`।

## Test করা

```bash
npm start          # এক টার্মিনালে
node test.js       # আরেক টার্মিনালে — captcha, ভুল captcha, ফাঁকা ছবি
                   # বাতিল, সফল signup, /users 401 সহ সব পরীক্ষা করে
```

বিস্তারিত curl উদাহরণ: `test.sh` দেখুন।
