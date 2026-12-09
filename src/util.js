'use strict';
/* Shared helpers: ids, tokens, password hashing, Bengali digits, rate limits.
 * No secret is ever logged here. */

const crypto = require('node:crypto');

const BN_DIGITS = { '০': '0', '১': '1', '২': '2', '৩': '3', '৪': '4', '৫': '5', '৬': '6', '৭': '7', '৮': '8', '৯': '9' };

function toWesternDigits(s) {
  return String(s ?? '').replace(/[০-৯]/g, (d) => BN_DIGITS[d]).trim();
}
function toBengaliDigits(n) {
  return String(n).replace(/[0-9]/g, (d) => '০১২৩৪৫৬৭৮৯'[Number(d)]);
}
function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}
function newToken() {
  return crypto.randomBytes(32).toString('hex');
}
function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

const PBKDF2_ITERATIONS = 120000;
const PBKDF2_KEYLEN = 32;

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, PBKDF2_KEYLEN, 'sha256');
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}
function verifyPassword(password, saltHex, hashHex) {
  const hash = crypto.pbkdf2Sync(
    password, Buffer.from(saltHex, 'hex'), PBKDF2_ITERATIONS, PBKDF2_KEYLEN, 'sha256',
  );
  return crypto.timingSafeEqual(hash, Buffer.from(hashHex, 'hex'));
}

/* Simple in-memory sliding-window rate limiter.
 * NOTE: limits reset when the server restarts. For a multi-instance
 * deployment, move this into Redis / the database. */
class RateLimiter {
  constructor() { this.hits = new Map(); }
  check(key, limit, windowMs) {
    const now = Date.now();
    const arr = (this.hits.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= limit) return false;
    arr.push(now);
    this.hits.set(key, arr);
    return true;
  }
}

const COMMON_PASSWORDS = new Set([
  '12345678', '123456789', '1234567890', 'password', 'password1', 'qwerty123',
  '11111111', '00000000', '123123123', 'bangladesh', 'connectapp', '123456789a',
]);

function passwordError(password) {
  if (typeof password !== 'string' || password.length < 8) {
    return 'পাসওয়ার্ড অন্তত ৮ অক্ষরের হতে হবে';
  }
  if (!/\d/.test(password)) return 'পাসওয়ার্ডে অন্তত একটি সংখ্যা থাকতে হবে';
  if (COMMON_PASSWORDS.has(password.toLowerCase())) return 'এই পাসওয়ার্ডটি খুব সহজ, অন্য পাসওয়ার্ড দিন';
  return null;
}

module.exports = {
  toWesternDigits, toBengaliDigits, newId, newToken, sha256,
  hashPassword, verifyPassword, RateLimiter, passwordError,
};
