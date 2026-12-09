# ConnectApp backend — curl উদাহরণ (test.sh)
# আগে: npm start  (অন্য টার্মিনালে)
# তারপর: bash test.sh
# NOTE: signup-এর captcha উত্তর সার্ভার কখনো দেয় না — নিচে
# প্রশ্ন দেখে নিজে হিসাব করে উত্তর দিতে হবে, তাই signup-এর
# উদাহরণে <ANSWER> জায়গায় সঠিক সংখ্যা বসান।

BASE=${BASE_URL:-http://localhost:3000}

echo "== health =="
curl -s $BASE/health; echo

echo "== captcha (signup, গুণ) =="
curl -s -X POST $BASE/auth/captcha \
  -H 'Content-Type: application/json' \
  -d '{"purpose":"signup"}'; echo

echo "== captcha (login, যোগ) =="
curl -s -X POST $BASE/auth/captcha \
  -H 'Content-Type: application/json' \
  -d '{"purpose":"login"}'; echo

echo "== /users without token (401 আশা করি) =="
curl -s $BASE/users; echo

echo "== signup (CAPTCHA_ID আর ANSWER বসিয়ে চালান) =="
echo "curl -s -X POST $BASE/auth/signup \\"
echo "  -F name='রাকিব হাসান' -F phone=01712345678 \\"
echo "  -F password='Test1234' -F gender=male \\"
echo "  -F profilePhoto=@photo.jpg -F selfie=@selfie.jpg \\"
echo "  -F captchaId=<CAPTCHA_ID> -F captchaAnswer=<ANSWER>"

echo "== login =="
echo "curl -s -X POST $BASE/auth/login \\"
echo "  -H 'Content-Type: application/json' \\"
echo "  -d '{\"phone\":\"01712345678\",\"password\":\"Test1234\",\"captchaId\":\"<CAPTCHA_ID>\",\"captchaAnswer\":\"<ANSWER>\"}'"

echo "== members (TOKEN বসিয়ে চালান) =="
echo "curl -s $BASE/users -H 'Authorization: Bearer <TOKEN>'"
