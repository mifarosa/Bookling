import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const SESSION_DAYS = 90;

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const [kind, saltB64, keyB64] = String(stored).split('$');
  if (kind !== 'scrypt' || !saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, 'base64');
  const actual = await scryptAsync(password, Buffer.from(saltB64, 'base64'), expected.length);
  return timingSafeEqual(actual, expected);
}

let dummy;
/** Burns the same time as a real check, so "no such user" is not distinguishable from "wrong password". */
export async function fakeVerify(password) {
  dummy ??= await hashPassword('not-a-real-password');
  await verifyPassword(password, dummy);
}

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export function createSession(db, userId, now = Date.now()) {
  const token = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
    sha256(token),
    userId,
    now,
    now + SESSION_DAYS * 86_400_000
  );
  return token;
}

export function userForToken(db, token, now = Date.now()) {
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT u.id, u.email FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`
    )
    .get(sha256(token), now);
  return row ? { id: Number(row.id), email: row.email } : null;
}

export function revokeSession(db, token) {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

/** Fixed-window failure counter, in memory (fine for one process). */
export function createLimiter({ max, windowMs }) {
  const hits = new Map();
  const live = (key, now) => {
    const h = hits.get(key);
    if (!h || h.resetAt <= now) {
      hits.delete(key);
      return null;
    }
    return h;
  };
  return {
    blocked: (key, now = Date.now()) => (live(key, now)?.count ?? 0) >= max,
    fail(key, now = Date.now()) {
      if (hits.size > 10_000) for (const k of hits.keys()) live(k, now);
      const h = live(key, now) ?? { count: 0, resetAt: now + windowMs };
      h.count++;
      hits.set(key, h);
    },
    reset: (key) => hits.delete(key)
  };
}
