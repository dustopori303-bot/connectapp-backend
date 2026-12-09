'use strict';
/* Automated local tests for the ConnectApp backend.
 *
 * Usage:  npm test
 * By default it starts its OWN server on port 3101 with an isolated
 * throwaway database (./data-test) and relaxed rate limits, runs the
 * checks, then stops the server and deletes the test data.
 * To test an already-running server instead:  BASE_URL=http://localhost:3000 node test.js
 * (in that mode the server's own rate limits apply — the suite makes
 * ~10 captcha + ~6 signup requests, so it may hit the 5/min and
 * 5/hour spec limits; that is the server working as specified).
 *
 * Test images are built with sharp:
 *   - a solid white PNG  -> must be REJECTED (422, blank image)
 *   - a noisy gradient PNG -> passes the LOCAL image check (not a face
 *     check — see README; in local mode the server cannot verify a face)
 * Prints PASS/FAIL per check and exits non-zero on any failure. */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');

const EXTERNAL_BASE = process.env.BASE_URL || null;
const BASE = EXTERNAL_BASE || 'http://localhost:3101';
let passed = 0;
let failed = 0;
function check(name, ok, extra = '') {
  if (ok) { passed++; console.log(`PASS  ${name}`); }
  else { failed++; console.log(`FAIL  ${name} ${extra}`); }
}
async function j(res) { try { return await res.json(); } catch { return {}; } }

async function makeWhitePng() {
  return sharp({ create: { width: 400, height: 400, channels: 3, background: { r: 255, g: 255, b: 255 } } })
    .png().toBuffer();
}
async function makeNoisyPng() {
  const w = 400, h = 400, ch = 3;
  const raw = Buffer.alloc(w * h * ch);
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % 256; };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * ch;
      raw[i] = (x * 255 / w + rnd() / 4) & 255;
      raw[i + 1] = (y * 255 / h + rnd() / 4) & 255;
      raw[i + 2] = rnd();
    }
  }
  return sharp(raw, { raw: { width: w, height: h, channels: ch } }).png().toBuffer();
}

async function getCaptcha(purpose) {
  const res = await fetch(`${BASE}/auth/captcha`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ purpose }),
  });
  const data = await j(res);
  return { res, data };
}

/* The captcha question is in Bengali digits, e.g. "৮ × ৪ = ?".
 * Solve it from the question text (test-only: the answer is never
 * returned by the server). */
function solveCaptcha(question) {
  const bn = { '০': '0', '১': '1', '২': '2', '৩': '3', '৪': '4', '৫': '5', '৬': '6', '৭': '7', '৮': '8', '৯': '9' };
  const western = String(question).replace(/[০-৯]/g, (d) => bn[d]);
  const m = /(\d+)\s*([×+])\s*(\d+)/.exec(western);
  if (!m) return null;
  return m[2] === '×' ? Number(m[1]) * Number(m[3]) : Number(m[1]) + Number(m[3]);
}

async function signupWithCaptcha({ phone, image, answerOverride = null, password }) {
  const captcha = await getCaptcha('signup');
  const answer = answerOverride !== null ? answerOverride : solveCaptcha(captcha.data.question);
  const form = new FormData();
  form.append('name', 'পরীক্ষা ব্যবহারকারী');
  form.append('phone', phone);
  form.append('password', password || 'Test1234');
  form.append('gender', 'male');
  form.append('profilePhoto', new Blob([image], { type: 'image/png' }), 'profile.png');
  form.append('selfie', new Blob([image], { type: 'image/png' }), 'selfie.png');
  form.append('captchaId', captcha.data.captchaId);
  form.append('captchaAnswer', String(answer));
  return fetch(`${BASE}/auth/signup`, { method: 'POST', body: form });
}

async function loginWithCaptcha({ phone, password, answerOverride = null }) {
  const captcha = await getCaptcha('login');
  const answer = answerOverride !== null ? answerOverride : solveCaptcha(captcha.data.question);
  return fetch(`${BASE}/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, password, captchaId: captcha.data.captchaId, captchaAnswer: String(answer) }),
  });
}

async function runTests() {
  const white = await makeWhitePng();
  const noisy = await makeNoisyPng();

  // 1. Health
  let res = await fetch(`${BASE}/health`);
  let data = await j(res);
  check('GET /health returns 200 + faceProvider', res.status === 200 && !!data.faceProvider, JSON.stringify(data));

  // 2. Captcha: signup uses multiplication, login uses addition; no answer leaked
  let cap = await getCaptcha('signup');
  check('POST /auth/captcha signup returns question, no answer', cap.res.status === 200 && cap.data.question && cap.data.question.includes('×') && !('answer' in cap.data), JSON.stringify(cap.data));
  const loginCap = await getCaptcha('login');
  check('POST /auth/captcha login uses addition', loginCap.res.status === 200 && loginCap.data.question.includes('+'), JSON.stringify(loginCap.data));

  // 3. Captcha is one-time: same captcha used twice -> second fails
  const cap2 = await getCaptcha('signup');
  const ans2 = solveCaptcha(cap2.data.question);
  const form2 = new FormData();
  form2.append('name', 'পরীক্ষা ব্যবহারকারী');
  form2.append('phone', '01711111111');
  form2.append('password', 'Test1234');
  form2.append('gender', 'male');
  form2.append('profilePhoto', new Blob([noisy], { type: 'image/png' }), 'profile.png');
  form2.append('selfie', new Blob([noisy], { type: 'image/png' }), 'selfie.png');
  form2.append('captchaId', cap2.data.captchaId);
  form2.append('captchaAnswer', String(ans2));
  const firstUse = await fetch(`${BASE}/auth/signup`, { method: 'POST', body: form2 });
  const firstData = await j(firstUse);
  check('signup with correct captcha creates account', firstUse.status === 200 && !!firstData.sessionToken, `${firstUse.status} ${JSON.stringify(firstData)}`);
  const token = firstData.sessionToken;
  const me = firstData.user;
  const replay = await fetch(`${BASE}/auth/signup`, { method: 'POST', body: form2 });
  check('captcha replay is rejected (401)', replay.status === 401, `${replay.status}`);

  // 4. Faceless / white image -> 422
  res = await signupWithCaptcha({ phone: '01722222222', image: white });
  data = await j(res);
  check('signup with blank white images rejected (422)', res.status === 422, `${res.status} ${JSON.stringify(data)}`);

  // 5. Wrong captcha on login -> 401
  res = await loginWithCaptcha({ phone: '01711111111', password: 'Test1234', answerOverride: '999999' });
  data = await j(res);
  check('login with wrong captcha rejected (401)', res.status === 401, `${res.status} ${JSON.stringify(data)}`);

  // 6. Login with correct captcha + wrong password -> 401 (does not reveal phone existence)
  res = await loginWithCaptcha({ phone: '01711111111', password: 'Wrong9999' });
  check('login with wrong password rejected (401)', res.status === 401, `${res.status}`);

  // 7. Login with correct credentials -> 200
  res = await loginWithCaptcha({ phone: '01711111111', password: 'Test1234' });
  data = await j(res);
  check('login with correct credentials succeeds', res.status === 200 && !!data.sessionToken, `${res.status} ${JSON.stringify(data)}`);

  // 8. GET /users without token -> 401; with token -> 200, no phone numbers
  res = await fetch(`${BASE}/users`);
  check('GET /users without token is 401', res.status === 401, `${res.status}`);
  res = await fetch(`${BASE}/users`, { headers: { Authorization: `Bearer ${token}` } });
  data = await j(res);
  const noPhones = Array.isArray(data) && data.every((u) => !('phone' in u) && !('passwordHash' in u));
  check('GET /users with token lists members, no phones/hashes', res.status === 200 && noPhones && data.some((u) => u.id === me.id), `${res.status} ${JSON.stringify(data)}`);

  // 9. Duplicate phone -> 409
  res = await signupWithCaptcha({ phone: '01711111111', image: noisy });
  check('signup with existing phone rejected (409)', res.status === 409, `${res.status}`);

  // 10. Weak password -> 400
  res = await signupWithCaptcha({ phone: '01733333333', image: noisy, password: 'short' });
  check('signup with weak password rejected (400)', res.status === 400, `${res.status}`);

  // 11. Photo upload + list + delete
  const pform = new FormData();
  pform.append('photo', new Blob([noisy], { type: 'image/png' }), 'feed.png');
  res = await fetch(`${BASE}/photos`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: pform });
  data = await j(res);
  check('POST /photos creates a photo (201)', res.status === 201 && !!data.id, `${res.status} ${JSON.stringify(data)}`);
  const photoId = data.id;
  res = await fetch(`${BASE}/photos`, { headers: { Authorization: `Bearer ${token}` } });
  data = await j(res);
  check('GET /photos lists the uploaded photo', res.status === 200 && Array.isArray(data) && data.some((p) => p.id === photoId), `${res.status}`);
  res = await fetch(`${BASE}/photos/${photoId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
  check('DELETE /photos/:id by author succeeds', res.status === 200, `${res.status}`);

  // 12. Calls signaling: create + incoming + answer + ice + get + end
  const sig2 = await signupWithCaptcha({ phone: '01744444444', image: noisy });
  const user2 = await j(sig2);
  check('second user signup succeeds', sig2.status === 200 && !!user2.sessionToken, `${sig2.status}`);
  res = await fetch(`${BASE}/calls`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ calleeId: user2.user.id, type: 'video', offer: { type: 'offer', sdp: 'v=0 fake' } }),
  });
  data = await j(res);
  check('POST /calls creates ringing call (201)', res.status === 201 && !!data.callId, `${res.status} ${JSON.stringify(data)}`);
  const callId = data.callId;
  res = await fetch(`${BASE}/calls/incoming`, { headers: { Authorization: `Bearer ${user2.sessionToken}` } });
  data = await j(res);
  check('GET /calls/incoming shows the call to callee', res.status === 200 && Array.isArray(data) && data.some((c) => c.callId === callId), `${res.status} ${JSON.stringify(data)}`);
  res = await fetch(`${BASE}/calls/${callId}/answer`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user2.sessionToken}` },
    body: JSON.stringify({ answer: { type: 'answer', sdp: 'v=0 fake-answer' } }),
  });
  check('POST /calls/:id/answer works', res.status === 200, `${res.status}`);
  res = await fetch(`${BASE}/calls/${callId}/ice`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ candidate: { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 } }),
  });
  check('POST /calls/:id/ice works', res.status === 200, `${res.status}`);
  res = await fetch(`${BASE}/calls/${callId}`, { headers: { Authorization: `Bearer ${token}` } });
  data = await j(res);
  check('GET /calls/:id returns answer + ice', res.status === 200 && data.status === 'active' && data.answer && data.ice.length === 1, `${res.status} ${JSON.stringify(data)}`);
  res = await fetch(`${BASE}/calls/${callId}/end`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  data = await j(res);
  check('POST /calls/:id/end works', res.status === 200 && data.status === 'ended', `${res.status}`);

  // 12b. Messages: send + list between two users, validation, auth
  res = await fetch(`${BASE}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ toUserId: user2.user.id, text: 'সালাম, কেমন আছেন?' }),
  });
  data = await j(res);
  check('POST /messages sends text (201)', res.status === 201 && !!data.id && data.text === 'সালাম, কেমন আছেন?', `${res.status} ${JSON.stringify(data)}`);
  const msgId = data.id;
  res = await fetch(`${BASE}/messages?with=${user2.user.id}`, { headers: { Authorization: `Bearer ${token}` } });
  data = await j(res);
  check('GET /messages?with= lists sent message (mine=true)', res.status === 200 && Array.isArray(data) && data.some((m) => m.id === msgId && m.mine === true), `${res.status} ${JSON.stringify(data)}`);
  res = await fetch(`${BASE}/messages?with=01711111111`, { headers: { Authorization: `Bearer ${user2.sessionToken}` } });
  data = await j(res);
  check('GET /messages?with=<phone> shows same message to receiver (mine=false)', res.status === 200 && Array.isArray(data) && data.some((m) => m.id === msgId && m.mine === false), `${res.status} ${JSON.stringify(data)}`);
  res = await fetch(`${BASE}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user2.sessionToken}` },
    body: JSON.stringify({ toUserId: me.id, text: 'ভালো আছি, আপনি?' }),
  });
  check('receiver can reply (201)', res.status === 201, `${res.status}`);
  res = await fetch(`${BASE}/messages?with=${user2.user.id}`, { headers: { Authorization: `Bearer ${token}` } });
  data = await j(res);
  check('conversation has both messages, oldest first', res.status === 200 && data.length === 2 && data[0].id === msgId && data[1].mine === false, `${res.status} ${JSON.stringify(data)}`);
  res = await fetch(`${BASE}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ toUserId: user2.user.id, text: '   ' }),
  });
  check('POST /messages empty text rejected (400)', res.status === 400, `${res.status}`);
  res = await fetch(`${BASE}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ toUserId: user2.user.id, text: 'x'.repeat(2001) }),
  });
  check('POST /messages over 2000 chars rejected (400)', res.status === 400, `${res.status}`);
  res = await fetch(`${BASE}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ toUserId: 'u_does_not_exist', text: 'হ্যালো' }),
  });
  check('POST /messages unknown receiver rejected (404)', res.status === 404, `${res.status}`);
  res = await fetch(`${BASE}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ toUserId: me.id, text: 'নিজেকে' }),
  });
  check('POST /messages to self rejected (400)', res.status === 400, `${res.status}`);
  res = await fetch(`${BASE}/messages?with=${user2.user.id}`);
  check('GET /messages without token is 401', res.status === 401, `${res.status}`);
  res = await fetch(`${BASE}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ toUserId: user2.user.id, text: 'হ্যালো' }),
  });
  check('POST /messages without token is 401', res.status === 401, `${res.status}`);

  // 13. Logout invalidates the session
  res = await fetch(`${BASE}/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  check('POST /auth/logout succeeds', res.status === 200, `${res.status}`);
  res = await fetch(`${BASE}/users`, { headers: { Authorization: `Bearer ${token}` } });
  check('token no longer works after logout (401)', res.status === 401, `${res.status}`);

  console.log(`\n${passed} passed, ${failed} failed`);
  return failed;
}

async function waitForHealth(url, tries = 50) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(`${url}/health`);
      if (r.status === 200) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

(async () => {
  let child = null;
  let code = 1;
  try {
    if (!EXTERNAL_BASE) {
      // Start an isolated test server: throwaway DB + relaxed rate limits.
      for (const d of ['data-test', 'uploads-test']) {
        fs.rmSync(path.join(__dirname, d), { recursive: true, force: true });
      }
      child = spawn('node', ['server.js'], {
        cwd: __dirname,
        env: {
          ...process.env, PORT: '3101',
          DATA_DIR: path.join(__dirname, 'data-test'),
          UPLOAD_DIR: path.join(__dirname, 'uploads-test'),
          SIGNUP_LIMIT_PER_HOUR: '1000',
          LOGIN_LIMIT_PER_HOUR: '1000',
          CAPTCHA_LIMIT_PER_MIN: '1000',
        },
        stdio: 'ignore',
      });
      if (!(await waitForHealth(BASE))) {
        console.error('TEST SETUP FAILED: test server did not start');
        process.exit(1);
      }
    }
    code = (await runTests()) ? 1 : 0;
  } catch (e) {
    console.error('TEST CRASH:', e);
    code = 1;
  } finally {
    if (child) {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!EXTERNAL_BASE) {
      for (const d of ['data-test', 'uploads-test']) {
        fs.rmSync(path.join(__dirname, d), { recursive: true, force: true });
      }
    }
  }
  process.exit(code);
})();
