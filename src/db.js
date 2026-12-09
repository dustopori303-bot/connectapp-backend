'use strict';
/* SQLite storage (node:sqlite, built into Node 22+). No external DB needed.
 * Passwords are stored ONLY as PBKDF2 salt+hash. Session tokens are stored
 * ONLY as SHA-256 hashes. Face images are NEVER stored — they are checked
 * in memory at signup and then discarded (see src/face.js). */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'connectapp.db'));
db.exec('PRAGMA journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,
  passwordHash TEXT NOT NULL,
  passwordSalt TEXT NOT NULL,
  gender TEXT NOT NULL CHECK (gender IN ('male','female')),
  faceVerified INTEGER NOT NULL DEFAULT 0,
  faceConfidence INTEGER,
  faceMode TEXT,
  failedLoginCount INTEGER NOT NULL DEFAULT 0,
  lockedUntil INTEGER,
  lastActive INTEGER NOT NULL,
  createdAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_users_phone ON users(phone);

CREATE TABLE IF NOT EXISTS sessions (
  tokenHash TEXT PRIMARY KEY,
  userId TEXT NOT NULL REFERENCES users(id),
  expiresAt INTEGER NOT NULL,
  createdAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(userId);

CREATE TABLE IF NOT EXISTS captchas (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('signup','login')),
  answerHash TEXT NOT NULL,
  expiresAt INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  createdAt INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS photos (
  id TEXT PRIMARY KEY,
  authorId TEXT NOT NULL REFERENCES users(id),
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  createdAt INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS calls (
  id TEXT PRIMARY KEY,
  callerId TEXT NOT NULL REFERENCES users(id),
  calleeId TEXT NOT NULL REFERENCES users(id),
  type TEXT NOT NULL CHECK (type IN ('audio','video')),
  status TEXT NOT NULL DEFAULT 'ringing',
  offer TEXT,
  answer TEXT,
  createdAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_calls_callee ON calls(calleeId, status);

CREATE TABLE IF NOT EXISTS ice_candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  callId TEXT NOT NULL REFERENCES calls(id),
  fromUserId TEXT NOT NULL REFERENCES users(id),
  candidate TEXT NOT NULL,
  createdAt INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  senderId TEXT NOT NULL REFERENCES users(id),
  receiverId TEXT NOT NULL REFERENCES users(id),
  text TEXT NOT NULL,
  createdAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(senderId, receiverId, createdAt);
`);

function publicUser(row, now = Date.now()) {
  return {
    id: row.id,
    name: row.name,
    gender: row.gender,
    online: now - row.lastActive < 5 * 60 * 1000,
    lastActive: new Date(row.lastActive).toISOString(),
    faceVerified: row.faceVerified === 1,
  };
}

module.exports = { db, publicUser };
