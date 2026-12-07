import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id         INTEGER PRIMARY KEY,
  email      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
-- One JSON document per user (terms, progress, notes, reading log), versioned for conflict detection.
CREATE TABLE IF NOT EXISTS states (
  user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  rev        INTEGER NOT NULL,
  data       BLOB NOT NULL,
  bytes      INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- A book's pages, stored exactly as the client sent them (gzip or plain JSON).
CREATE TABLE IF NOT EXISTS books (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  uid        TEXT NOT NULL,
  enc        TEXT NOT NULL,
  data       BLOB NOT NULL,
  bytes      INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, uid)
);
-- Which device is waiting for which book (see /transfers): the device that has the file uploads it, once.
CREATE TABLE IF NOT EXISTS wanted (
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  uid          TEXT NOT NULL,
  device       TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, uid, device)
);
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint  TEXT PRIMARY KEY,
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  time      TEXT NOT NULL,
  tz        TEXT NOT NULL,
  enabled   INTEGER NOT NULL DEFAULT 1,
  last_sent TEXT,
  done_date TEXT
);
CREATE INDEX IF NOT EXISTS push_user ON push_subs(user_id);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  // expires_at: NULL = kept as a backup; a time = a transfer copy that is deleted once received or when it expires.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('books') WHERE name = 'expires_at'").get()) {
    db.exec('ALTER TABLE books ADD COLUMN expires_at INTEGER');
  }
  return db;
}

/** Removes transfer copies nobody picked up in time. Returns how many were deleted. */
export function purgeExpiredBooks(db, now = Date.now()) {
  return Number(db.prepare('DELETE FROM books WHERE expires_at IS NOT NULL AND expires_at <= ?').run(now).changes);
}

/** Bytes a user occupies (books + sync state) — what the quota is measured against. */
export function usageOf(db, userId) {
  const books = db.prepare('SELECT COALESCE(SUM(bytes), 0) AS n FROM books WHERE user_id = ?').get(userId).n;
  const state = db.prepare('SELECT COALESCE(SUM(bytes), 0) AS n FROM states WHERE user_id = ?').get(userId).n;
  return Number(books) + Number(state);
}
