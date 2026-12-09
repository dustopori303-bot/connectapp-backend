'use strict';
/* ConnectApp Real — standalone backend (runs OUTSIDE Muse).
 *
 * Implements ~/workspace/connectapp-android/BACKEND_API.md:
 *  - POST /auth/captcha, /auth/signup, /auth/login, /auth/logout
 *  - GET  /users
 *  - GET /photos, POST /photos, GET /photos/:id, DELETE /photos/:id
 *  - POST /calls, GET /calls/incoming, POST /calls/:id/answer,
 *    POST /calls/:id/ice, GET /calls/:id, POST /calls/:id/end
 *  - POST /messages, GET /messages?with=<userId|phone> (1-to-1 text chat)
 *  - GET /health
 *
 * Security, enforced here on the server:
 *  - PBKDF2-HMAC-SHA256 (120k iterations) + per-user random salt.
 *  - Random server sessions (30-day expiry), token stored as SHA-256 hash.
 *  - One-time, purpose-bound server captcha (5-min expiry, never
 *    returns the answer). Signup = multiplication, login = addition.
 *  - 5 wrong passwords = 15-minute lockout. Success resets the counter.
 *  - Server face check at signup (see src/face.js for its honest limits).
 *  - Rate limits: 5 signup/hour/IP, 10 login/hour/account, 5 captcha/min/IP.
 *  - Photos: random filenames, max 5 MB, served only to logged-in members.
 *  - Calls: signaling only (offer/answer/ICE). Media is peer-to-peer;
 *    this server never records audio/video.
 *  - Messages: text only (max 2000 characters), 1-to-1 between two
 *    registered members. No media in messages.
 *  - No OTP / SMS. The user removed OTP — do not add it back.
 *  - No literal "100% secure" claim anywhere. No automated check can
 *    give a literal 100% guarantee.
 *
 * Run: npm install && npm start   (listens on PORT, default 3000)
 * Deploy behind HTTPS (Render / Railway / Fly.io / VPS + reverse proxy).
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');

const { db, publicUser } = require('./src/db');
const { parseMultipart } = require('./src/multipart');
const { verifyFace } = require('./src/face');
const {
  toWesternDigits, toBengaliDigits, newId, newToken, sha256,
  hashPassword, verifyPassword, RateLimiter, passwordError,
} = require('./src/util');

const PORT = Number(process.env.PORT || 3000);
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_BODY_BYTES = 12 * 1024 * 1024;
const MAX_MESSAGE_CHARS = 2000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes
const MAX_WRONG_PASSWORDS = 5;

/* Rate limits (per BACKEND_API.md). Configurable via env only so the
 * automated test suite can run against a local server; the defaults
 * are the spec values and must stay in production. */
const SIGNUP_LIMIT_PER_HOUR = Number(process.env.SIGNUP_LIMIT_PER_HOUR || 5);
const LOGIN_LIMIT_PER_HOUR = Number(process.env.LOGIN_LIMIT_PER_HOUR || 10);
const CAPTCHA_LIMIT_PER_MIN = Number(process.env.CAPTCHA_LIMIT_PER_MIN || 5);

const limiter = new RateLimiter();
const PHONE_RE = /^01[3-9]\d{8}$/;

/* ---------- small HTTP helpers ---------- */

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}
function fail(res, status, message) {
  sendJson(res, status, { message });
}
function rateLimited(res, retryAfterSeconds, message) {
  res.setHeader('Retry-After', String(retryAfterSeconds));
  fail(res, 429, message);
}
function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) { reject(new Error('বডি অনেক বড়')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const buf = await readBody(req, 256 * 1024);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw new Error('ভুল JSON'); }
}
function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string') return fwd.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

/* ---------- auth ---------- */

function createSession(userId) {
  const token = newToken();
  const now = Date.now();
  db.prepare('INSERT INTO sessions (tokenHash, userId, expiresAt, createdAt) VALUES (?,?,?,?)')
    .run(sha256(token), userId, now + SESSION_TTL_MS, now);
  return token;
}

function authUser(req) {
  const h = req.headers.authorization || '';
  const m = /^Bearer\s+(\S+)$/.exec(h);
  if (!m) return null;
  const row = db.prepare(
    'SELECT s.*, u.* FROM sessions s JOIN users u ON u.id = s.userId WHERE s.tokenHash = ?',
  ).get(sha256(m[1]));
  if (!row) return null;
  if (row.expiresAt < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE tokenHash = ?').run(sha256(m[1]));
    return null;
  }
  db.prepare('UPDATE users SET lastActive = ? WHERE id = ?').run(Date.now(), row.userId);
  return row;
}

function requireAuth(req, res) {
  const user = authUser(req);
  if (!user) { fail(res, 401, 'লগইন করুন'); return null; }
  return user;
}

/* ---------- captcha ---------- */

function makeCaptcha(purpose) {
  const id = newId('cap');
  let a, b, answer, question;
  if (purpose === 'signup') {
    a = 2 + Math.floor(Math.random() * 8); // 2..9
    b = 2 + Math.floor(Math.random() * 8);
    answer = a * b;
    question = `${toBengaliDigits(a)} × ${toBengaliDigits(b)} = ?`;
  } else {
    a = 10 + Math.floor(Math.random() * 40); // 10..49
    b = 10 + Math.floor(Math.random() * 40);
    answer = a + b;
    question = `${toBengaliDigits(a)} + ${toBengaliDigits(b)} = ?`;
  }
  const now = Date.now();
  db.prepare('INSERT INTO captchas (id, purpose, answerHash, expiresAt, used, createdAt) VALUES (?,?,?,?,0,?)')
    .run(id, purpose, sha256(String(answer)), now + 5 * 60 * 1000, now);
  return { captchaId: id, question };
}

/* Returns true only for a fresh, unused, purpose-bound captcha with the
 * right answer. The captcha is burned on the first check attempt. */
function checkCaptcha(captchaId, answer, purpose) {
  if (!captchaId || answer === undefined || answer === null || String(answer).trim() === '') return false;
  const row = db.prepare('SELECT * FROM captchas WHERE id = ?').get(String(captchaId));
  if (!row) return false;
  db.prepare('UPDATE captchas SET used = 1 WHERE id = ?').run(String(captchaId));
  if (row.used === 1 || row.purpose !== purpose || row.expiresAt < Date.now()) return false;
  const given = sha256(toWesternDigits(answer));
  const expected = Buffer.from(row.answerHash, 'hex');
  const actual = Buffer.from(given, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

/* ---------- routes ---------- */

async function handle(req, res) {
  // CORS (the Capacitor app / web demo call this from any origin)
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  try {
    if (req.method === 'GET' && pathname === '/') {
      return sendJson(res, 200, { ok: true, app: 'ConnectApp Real backend', docs: 'See README.md / BACKEND_API.md' });
    }
    if (req.method === 'GET' && pathname === '/health') {
      const provider = (process.env.FACE_PROVIDER || 'local').toLowerCase();
      return sendJson(res, 200, {
        ok: true,
        faceProvider: provider,
        faceMode: provider === 'openai'
          ? 'vision face-match, confidence >= 85'
          : 'local image check only — NOT a face-match (see README)',
      });
    }

    /* --- captcha --- */
    if (req.method === 'POST' && pathname === '/auth/captcha') {
      if (!limiter.check(`captcha:${clientIp(req)}`, CAPTCHA_LIMIT_PER_MIN, 60 * 1000)) {
        return rateLimited(res, 60, 'অনেক বেশি চেষ্টা হয়েছে, একটু পরে আবার চেষ্টা করুন');
      }
      const body = await readJson(req);
      const purpose = body.purpose === 'login' ? 'login' : body.purpose === 'signup' ? 'signup' : null;
      if (!purpose) return fail(res, 400, 'ক্যাপচার ধরন ভুল');
      return sendJson(res, 200, makeCaptcha(purpose));
    }

    /* --- signup --- */
    if (req.method === 'POST' && pathname === '/auth/signup') {
      if (!limiter.check(`signup:${clientIp(req)}`, SIGNUP_LIMIT_PER_HOUR, 60 * 60 * 1000)) {
        return rateLimited(res, 3600, 'অনেক বেশি চেষ্টা হয়েছে, এক ঘণ্টা পরে আবার চেষ্টা করুন');
      }
      const ct = req.headers['content-type'] || '';
      if (!ct.includes('multipart/form-data')) return fail(res, 400, 'ছবিসহ ফর্ম পাঠাতে হবে');
      const buf = await readBody(req, MAX_BODY_BYTES);
      let fields, files;
      try { ({ fields, files } = parseMultipart(buf, ct, MAX_FILE_BYTES)); }
      catch (e) { return fail(res, 400, e.message || 'ফর্মটি পড়া যায়নি'); }

      // (1) Captcha first, as in the spec.
      if (!checkCaptcha(fields.captchaId, fields.captchaAnswer, 'signup')) {
        return fail(res, 401, 'মানুষ যাচাইয়ের উত্তর মেলেনি');
      }
      // (2) Input validation.
      const name = (fields.name || '').trim();
      const phone = (fields.phone || '').trim();
      const password = fields.password || '';
      const gender = fields.gender;
      if (!name || name.length < 2 || name.length > 60) return fail(res, 400, 'সঠিক নাম দিন');
      if (!PHONE_RE.test(phone)) return fail(res, 400, 'সঠিক মোবাইল নাম্বার দিন (01XXXXXXXXX)');
      const pwErr = passwordError(password);
      if (pwErr) return fail(res, 400, pwErr);
      if (gender !== 'male' && gender !== 'female') return fail(res, 400, 'জেন্ডার দেওয়া বাধ্যতামূলক');
      if (!files.profilePhoto || !files.selfie) {
        return fail(res, 400, 'প্রোফাইল ছবি আর লাইভ সেলফি দুটোই দিতে হবে');
      }
      if (db.prepare('SELECT id FROM users WHERE phone = ?').get(phone)) {
        return fail(res, 409, 'এই মোবাইল নাম্বার দিয়ে already অ্যাকাউন্ট আছে');
      }
      // (3) Server face check (threshold 85 when a vision provider is set).
      let face;
      try {
        face = await verifyFace(files.profilePhoto.data, files.selfie.data);
      } catch (e) {
        console.error('face check error:', e.message);
        return fail(res, 500, 'মুখ যাচাইয়ের সার্ভারে সমস্যা হয়েছে, পরে আবার চেষ্টা করুন');
      }
      if (!face.ok) {
        return fail(res, 422, face.reason || 'দুটি ছবিতেই আসল মানুষের মুখ স্পষ্ট থাকতে হবে');
      }
      // (4)+(5) Hash password, create user. Face images are NOT stored.
      const { salt, hash } = hashPassword(password);
      const now = Date.now();
      const userId = newId('u');
      db.prepare(
        'INSERT INTO users (id, name, phone, passwordHash, passwordSalt, gender, faceVerified, faceConfidence, faceMode, failedLoginCount, lockedUntil, lastActive, createdAt) VALUES (?,?,?,?,?,?,1,?,?,0,NULL,?,?)',
      ).run(userId, name, phone, hash, salt, gender, face.confidence ?? null, face.mode, now, now);
      // (6) Session.
      const token = createSession(userId);
      return sendJson(res, 200, {
        sessionToken: token,
        user: { id: userId, name, phone, gender, faceVerified: true },
      });
    }

    /* --- login --- */
    if (req.method === 'POST' && pathname === '/auth/login') {
      const body = await readJson(req);
      const phone = String(body.phone || '').trim();
      const password = String(body.password || '');
      if (!limiter.check(`login:${phone || clientIp(req)}`, LOGIN_LIMIT_PER_HOUR, 60 * 60 * 1000)) {
        return rateLimited(res, 3600, 'অনেক বেশি চেষ্টা হয়েছে, এক ঘণ্টা পরে আবার চেষ্টা করুন');
      }
      if (!checkCaptcha(body.captchaId, body.captchaAnswer, 'login')) {
        return fail(res, 401, 'মানুষ যাচাইয়ের উত্তর মেলেনি');
      }
      const user = db.prepare('SELECT * FROM users WHERE phone = ?').get(phone);
      // Do not reveal whether the phone exists: same generic error either way.
      if (!user) {
        hashPassword('dummy-password-for-timing');
        return fail(res, 401, 'পাসওয়ার্ড মেলেনি');
      }
      if (user.lockedUntil && user.lockedUntil > Date.now()) {
        return fail(res, 423, 'অনেকবার ভুল পাসওয়ার্ড দেওয়া হয়েছে, ১৫ মিনিট পরে আবার চেষ্টা করুন');
      }
      if (!verifyPassword(password, user.passwordSalt, user.passwordHash)) {
        const failed = user.failedLoginCount + 1;
        if (failed >= MAX_WRONG_PASSWORDS) {
          db.prepare('UPDATE users SET failedLoginCount = ?, lockedUntil = ? WHERE id = ?')
            .run(failed, Date.now() + LOCKOUT_MS, user.id);
          return fail(res, 423, 'অনেকবার ভুল পাসওয়ার্ড দেওয়া হয়েছে, ১৫ মিনিট পরে আবার চেষ্টা করুন');
        }
        db.prepare('UPDATE users SET failedLoginCount = ? WHERE id = ?').run(failed, user.id);
        return fail(res, 401, 'পাসওয়ার্ড মেলেনি');
      }
      db.prepare('UPDATE users SET failedLoginCount = 0, lockedUntil = NULL, lastActive = ? WHERE id = ?')
        .run(Date.now(), user.id);
      const token = createSession(user.id);
      return sendJson(res, 200, {
        sessionToken: token,
        user: { id: user.id, name: user.name, phone: user.phone, gender: user.gender, faceVerified: user.faceVerified === 1 },
      });
    }

    /* --- logout --- */
    if (req.method === 'POST' && pathname === '/auth/logout') {
      const user = requireAuth(req, res);
      if (!user) return;
      const h = req.headers.authorization || '';
      const token = /^Bearer\s+(\S+)$/.exec(h)[1];
      db.prepare('DELETE FROM sessions WHERE tokenHash = ?').run(sha256(token));
      return sendJson(res, 200, { ok: true });
    }

    /* --- members --- */
    if (req.method === 'GET' && pathname === '/users') {
      const user = requireAuth(req, res);
      if (!user) return;
      const q = (url.searchParams.get('q') || '').trim();
      const rows = q
        ? db.prepare('SELECT * FROM users WHERE name LIKE ? ORDER BY lastActive DESC LIMIT 100').all(`%${q}%`)
        : db.prepare('SELECT * FROM users ORDER BY lastActive DESC LIMIT 100').all();
      return sendJson(res, 200, rows.map((r) => publicUser(r)));
    }

    /* --- photos: list --- */
    if (req.method === 'GET' && pathname === '/photos') {
      const user = requireAuth(req, res);
      if (!user) return;
      const rows = db.prepare(
        'SELECT p.*, u.name AS authorName FROM photos p JOIN users u ON u.id = p.authorId ORDER BY p.createdAt DESC LIMIT 100',
      ).all();
      return sendJson(res, 200, rows.map((r) => ({
        id: r.id,
        authorName: r.authorName,
        url: `/photos/${r.id}`,
        createdAt: new Date(r.createdAt).toISOString(),
      })));
    }

    /* --- photos: upload --- */
    if (req.method === 'POST' && pathname === '/photos') {
      const user = requireAuth(req, res);
      if (!user) return;
      const ct = req.headers['content-type'] || '';
      if (!ct.includes('multipart/form-data')) return fail(res, 400, 'ছবিসহ ফর্ম পাঠাতে হবে');
      const buf = await readBody(req, MAX_BODY_BYTES);
      let files;
      try { ({ files } = parseMultipart(buf, ct, MAX_FILE_BYTES)); }
      catch (e) { return fail(res, 400, e.message || 'ফর্মটি পড়া যায়নি'); }
      const photo = files.photo;
      if (!photo) return fail(res, 400, 'ছবি দিন');
      let meta;
      try { meta = await sharp(photo.data).metadata(); } catch { return fail(res, 400, 'ছবির ফাইলটি পড়া যায়নি'); }
      if (!['jpeg', 'png', 'webp'].includes(meta.format)) return fail(res, 400, 'শুধু JPG, PNG বা WebP ছবি চলবে');
      const ext = meta.format === 'jpeg' ? 'jpg' : meta.format;
      const id = newId('p');
      const filename = `${id}.${ext}`;
      fs.writeFileSync(path.join(UPLOAD_DIR, filename), photo.data);
      const now = Date.now();
      db.prepare('INSERT INTO photos (id, authorId, filename, mime, createdAt) VALUES (?,?,?,?,?)')
        .run(id, user.userId, filename, photo.mime, now);
      return sendJson(res, 201, {
        id, authorName: user.name, url: `/photos/${id}`, createdAt: new Date(now).toISOString(),
      });
    }

    /* --- photos: serve one / delete one --- */
    const photoMatch = /^\/photos\/([^/]+)$/.exec(pathname);
    if (photoMatch) {
      const id = photoMatch[1];
      if (req.method === 'GET') {
        const user = requireAuth(req, res);
        if (!user) return;
        const row = db.prepare('SELECT * FROM photos WHERE id = ?').get(id);
        if (!row) return fail(res, 404, 'ছবিটি পাওয়া যায়নি');
        const filePath = path.join(UPLOAD_DIR, path.basename(row.filename));
        if (!fs.existsSync(filePath)) return fail(res, 404, 'ছবিটি পাওয়া যায়নি');
        res.writeHead(200, { 'Content-Type': row.mime, 'Content-Length': fs.statSync(filePath).size });
        fs.createReadStream(filePath).pipe(res);
        return;
      }
      if (req.method === 'DELETE') {
        const user = requireAuth(req, res);
        if (!user) return;
        const row = db.prepare('SELECT * FROM photos WHERE id = ?').get(id);
        if (!row) return fail(res, 404, 'ছবিটি পাওয়া যায়নি');
        if (row.authorId !== user.userId) return fail(res, 403, 'শুধু যে পোস্ট করেছে সেই মুছতে পারবে');
        db.prepare('DELETE FROM photos WHERE id = ?').run(id);
        try { fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(row.filename))); } catch { /* already gone */ }
        return sendJson(res, 200, { ok: true });
      }
    }

    /* --- messages: send (text only, 1-to-1) --- */
    if (req.method === 'POST' && pathname === '/messages') {
      const user = requireAuth(req, res);
      if (!user) return;
      const body = await readJson(req);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) return fail(res, 400, 'মেসেজ খালি পাঠানো যাবে না');
      if (text.length > MAX_MESSAGE_CHARS) return fail(res, 400, 'মেসেজ সর্বোচ্চ ২০০০ অক্ষরের হতে পারে');
      // Receiver: user id (toUserId / to) or phone number (toPhone).
      const toUserId = body.toUserId || body.to || null;
      const toPhone = body.toPhone || null;
      const receiver = toUserId
        ? db.prepare('SELECT id FROM users WHERE id = ?').get(String(toUserId))
        : toPhone
          ? db.prepare('SELECT id FROM users WHERE phone = ?').get(String(toPhone).trim())
          : null;
      if (!receiver) return fail(res, 404, 'যাকে মেসেজ পাঠাচ্ছেন তাকে পাওয়া যায়নি');
      if (receiver.id === user.userId) return fail(res, 400, 'নিজেকে মেসেজ পাঠানো যাবে না');
      const id = newId('m');
      const now = Date.now();
      db.prepare('INSERT INTO messages (id, senderId, receiverId, text, createdAt) VALUES (?,?,?,?,?)')
        .run(id, user.userId, receiver.id, text, now);
      return sendJson(res, 201, {
        id, senderId: user.userId, receiverId: receiver.id,
        text, createdAt: new Date(now).toISOString(), mine: true,
      });
    }

    /* --- messages: conversation history with one member --- */
    if (req.method === 'GET' && pathname === '/messages') {
      const user = requireAuth(req, res);
      if (!user) return;
      const withParam = (url.searchParams.get('with') || '').trim();
      if (!withParam) return fail(res, 400, 'কার সাথে কথা দেখতে চান তা দিন');
      const other = db.prepare('SELECT id FROM users WHERE id = ?').get(withParam)
        || db.prepare('SELECT id FROM users WHERE phone = ?').get(withParam);
      if (!other) return fail(res, 404, 'যার সাথে কথা দেখতে চান তাকে পাওয়া যায়নি');
      if (other.id === user.userId) return fail(res, 400, 'নিজের সাথে কথা দেখা যাবে না');
      const rows = db.prepare(
        `SELECT * FROM messages
         WHERE (senderId = ? AND receiverId = ?) OR (senderId = ? AND receiverId = ?)
         ORDER BY createdAt ASC, id ASC LIMIT 200`,
      ).all(user.userId, other.id, other.id, user.userId);
      return sendJson(res, 200, rows.map((r) => ({
        id: r.id, senderId: r.senderId, receiverId: r.receiverId,
        text: r.text, createdAt: new Date(r.createdAt).toISOString(),
        mine: r.senderId === user.userId,
      })));
    }

    /* --- calls: create --- */
    if (req.method === 'POST' && pathname === '/calls') {
      const user = requireAuth(req, res);
      if (!user) return;
      const body = await readJson(req);
      if (!body.calleeId || !['audio', 'video'].includes(body.type) || !body.offer || typeof body.offer !== 'object') {
        return fail(res, 400, 'কল শুরু করার তথ্য ঠিক নয়');
      }
      if (body.calleeId === user.userId) return fail(res, 400, 'নিজেকে কল দেওয়া যাবে না');
      const callee = db.prepare('SELECT id FROM users WHERE id = ?').get(body.calleeId);
      if (!callee) return fail(res, 404, 'যাকে কল দিচ্ছেন তাকে পাওয়া যায়নি');
      const id = newId('c');
      db.prepare('INSERT INTO calls (id, callerId, calleeId, type, status, offer, answer, createdAt) VALUES (?,?,?,?,?,?,NULL,?)')
        .run(id, user.userId, body.calleeId, body.type, 'ringing', JSON.stringify(body.offer), Date.now());
      return sendJson(res, 201, { callId: id, status: 'ringing' });
    }

    /* --- calls: incoming --- */
    if (req.method === 'GET' && pathname === '/calls/incoming') {
      const user = requireAuth(req, res);
      if (!user) return;
      const rows = db.prepare(
        `SELECT c.*, u.name AS callerName FROM calls c JOIN users u ON u.id = c.callerId
         WHERE c.calleeId = ? AND c.status = 'ringing' ORDER BY c.createdAt DESC`,
      ).all(user.userId);
      return sendJson(res, 200, rows.map((r) => ({
        callId: r.id, callerId: r.callerId, callerName: r.callerName,
        type: r.type, offer: JSON.parse(r.offer || 'null'),
      })));
    }

    /* --- calls: one call (answer / ice / get / end) --- */
    const callMatch = /^\/calls\/([^/]+)(?:\/(answer|ice|end))?$/.exec(pathname);
    if (callMatch) {
      const callId = callMatch[1];
      const action = callMatch[2] || null;
      const user = requireAuth(req, res);
      if (!user) return;
      const call = db.prepare('SELECT * FROM calls WHERE id = ?').get(callId);
      if (!call) return fail(res, 404, 'কলটি পাওয়া যায়নি');
      const isParticipant = call.callerId === user.userId || call.calleeId === user.userId;
      if (!isParticipant) return fail(res, 403, 'এই কলে আপনার অনুমতি নেই');

      if (req.method === 'POST' && action === 'answer') {
        if (call.calleeId !== user.userId) return fail(res, 403, 'শুধু যাকে কল দেওয়া হয়েছে সেই ধরতে পারবে');
        if (call.status !== 'ringing') return fail(res, 400, 'কলটি আর রিং হচ্ছে না');
        const body = await readJson(req);
        if (!body.answer || typeof body.answer !== 'object') return fail(res, 400, 'উত্তর ঠিক নয়');
        db.prepare("UPDATE calls SET status = 'active', answer = ? WHERE id = ?")
          .run(JSON.stringify(body.answer), callId);
        return sendJson(res, 200, { status: 'active' });
      }
      if (req.method === 'POST' && action === 'ice') {
        const body = await readJson(req);
        if (!body.candidate || typeof body.candidate !== 'object') return fail(res, 400, 'ICE তথ্য ঠিক নয়');
        db.prepare('INSERT INTO ice_candidates (callId, fromUserId, candidate, createdAt) VALUES (?,?,?,?)')
          .run(callId, user.userId, JSON.stringify(body.candidate), Date.now());
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && action === 'end') {
        db.prepare("UPDATE calls SET status = 'ended' WHERE id = ?").run(callId);
        return sendJson(res, 200, { status: 'ended' });
      }
      if (req.method === 'GET' && !action) {
        const ice = db.prepare('SELECT fromUserId, candidate, createdAt FROM ice_candidates WHERE callId = ? ORDER BY createdAt ASC').all(callId);
        return sendJson(res, 200, {
          callId: call.id, callerId: call.callerId, calleeId: call.calleeId,
          type: call.type, status: call.status,
          offer: call.offer ? JSON.parse(call.offer) : null,
          answer: call.answer ? JSON.parse(call.answer) : null,
          ice: ice.map((r) => ({ fromUserId: r.fromUserId, candidate: JSON.parse(r.candidate), createdAt: new Date(r.createdAt).toISOString() })),
        });
      }
      return fail(res, 404, 'পাওয়া যায়নি');
    }

    return fail(res, 404, 'পাওয়া যায়নি');
  } catch (e) {
    console.error('request error:', e.message);
    if (!res.headersSent) fail(res, 500, 'সার্ভারে সমস্যা হয়েছে, পরে আবার চেষ্টা করুন');
  }
}

const server = http.createServer(handle);
server.listen(PORT, () => {
  const provider = (process.env.FACE_PROVIDER || 'local').toLowerCase();
  console.log(`ConnectApp backend listening on port ${PORT}`);
  console.log(`Face provider: ${provider}${provider === 'local' ? ' (local image check only — NOT a face-match; set FACE_PROVIDER=openai + OPENAI_API_KEY for vision face-match)' : ' (vision face-match, confidence >= 85)'}`);
});
