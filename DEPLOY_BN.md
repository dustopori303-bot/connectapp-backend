# ConnectApp Backend — Render / Railway-তে বসানোর ধাপ (বাংলা)

আগে Railway Free দিয়ে শুরু করা ভালো। তবে একটা জরুরি সংশোধন: Railway-তেও Volume না বসালে ডেটা থাকে না — redeploy হলে অ্যাকাউন্ট আর ছবি মুছে যাবে। তাই নিচের ৩(ক) ধাপটা প্রথম সাইনআপের আগেই করতে হবে। Render Free-তে ডেটা মুছে যেতে পারে, কারণ সেখানে স্থায়ী disk শুধু paid প্ল্যানে মেলে।

## ১. অ্যাকাউন্ট খুলুন
- Railway: railway.com-এ যান, Sign up করুন (GitHub / Google / ইমেইল দিয়ে)। ফ্রি প্ল্যানে কার্ড লাগে না।
- Render হলে: render.com-এ একইভাবে অ্যাকাউন্ট খুলুন।

## ২. কোড GitHub-এ তুলুন
- GitHub-এ নতুন repository বানান, নাম যেমন `connectapp-backend`
- এই ফোল্ডারের ফাইলগুলো (node_modules, data, uploads বাদে) ওই repo-তে আপলোড করুন
- ফোন থেকে GitHub অ্যাপ দিয়ে ফাইল আপলোড করা যায়, কম্পিউটার থাকলে সহজ হয়

## ৩. Railway-তে Deploy করুন
1. Railway-তে New Project → Deploy from GitHub repo → `connectapp-backend` বেছে নিন
2. Variables-এ বসান:
   - `FACE_PROVIDER` = `local`
   - `NODE_ENV` = `production`
   - `DATA_DIR` = `/data/data`
   - `UPLOAD_DIR` = `/data/uploads`
3. **Volume বসান — প্রথম সাইনআপের আগেই, নইলে অ্যাকাউন্ট মুছে যাবে:**
   - সার্ভিসে গিয়ে Add Volume (বা তিন ডট মেনু → Add Volume) চাপুন
   - Mount path: `/data`, Size: 1 GB দিয়ে শুরু করুন
   - একটাই Volume লাগবে, কারণ ডেটাবেস (`/data/data`) আর ছবি (`/data/uploads`) দুটোই ওই এক Volume-এর ভেতরে থাকবে
   - Volume বসানোর পর আবার Deploy করুন
4. Deploy শেষ হলে Settings → Generate Domain-এ চাপ দিন
5. পাবলিক লিংক পাবেন, যেমন `https://connectapp-backend-production.up.railway.app`
6. `/health` খুলে দেখুন — ঠিক থাকলে `{"ok":true}` দেখাবে
7. **পরীক্ষা:** একটা অ্যাকাউন্ট খুলুন, তারপর Railway-তে Redeploy করুন, আবার লগইন করে দেখুন অ্যাকাউন্টটা আছে কি না। থাকলে Volume ঠিকমতো কাজ করছে।

Render হলে: New → Web Service → GitHub repo বেছে নিন, Build Command `npm install`, Start Command `npm start`, একই Variables বসান।

## ৪. APK-তে লিংক বসান
Deploy-এর লিংকটা আমাকে দিন। আমি `www/app.js`-এ `API_BASE` বসিয়ে APK আবার বানিয়ে দেবো। তখন ফোনে সাইনআপ, লগইন, ছবি আর কল চলবে।

## মনে রাখবেন
- Railway Free ঘুমিয়ে যায় (৫-১০ মিনিট না চললে), প্রথমবার খুলতে একটু দেরি হতে পারে। নিয়মিত চালাতে Hobby $5/মাস লাগে।
- Render Free-তে SQLite/ছবি মুছে যেতে পারে — স্থায়ী ব্যবহারের জন্য paid disk লাগে। Railway-তেও Volume ছাড়া একই ঝুঁকি, তাই Volume ছাড়া deploy করবেন না।
- Volume-ও ব্যাকআপ নয় — গুরুত্বপূর্ণ অ্যাকাউন্ট/ছবির আলাদা ব্যাকআপ রাখা ভালো।
- পাসওয়ার্ড বা API key কাউকে পাঠাবেন না, git-এও রাখবেন না।
