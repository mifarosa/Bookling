import { createLimiter, createSession, fakeVerify, hashPassword, revokeSession, userForToken, verifyPassword } from './auth.js';
import { purgeExpiredBooks, usageOf } from './db.js';
import { fetchEpub, searchCatalog } from './catalog.js';

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UID_RE = /^[\w-]{1,64}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const MB = 1024 * 1024;

export const defaults = {
  allowedOrigin: '*',
  allowRegistration: true,
  inviteCode: '',
  quotaBytes: 200 * MB,
  maxBookBytes: 60 * MB,
  maxStateBytes: 8 * MB,
  transferHours: 24 // how long a book waits on the server for the device that wants it
};

/**
 * Pure request handler: `handle({ method, path, headers, body, ip })` -> `{ status, headers, body }`.
 * `headers` keys are lower-case, `body` is a Buffer. Keeping HTTP out of here makes it easy to test.
 */
export function createApp({ db, vapid, config: overrides = {}, now = () => Date.now(), fetchFn = fetch }) {
  const config = { ...defaults, ...overrides };
  const loginLimiter = createLimiter({ max: 10, windowMs: 15 * 60_000 });
  const registerLimiter = createLimiter({ max: 20, windowMs: 60 * 60_000 });

  const corsHeaders = (req) => {
    const origin = req.headers.origin || '';
    const any = config.allowedOrigin === '*';
    const ok = any || origin === config.allowedOrigin;
    return {
      'Access-Control-Allow-Origin': ok ? (any ? '*' : origin) : 'null',
      Vary: 'Origin',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, Content-Encoding',
      'Access-Control-Max-Age': '86400'
    };
  };

  const json = (status, data, extra = {}) => ({
    status,
    headers: { 'Content-Type': 'application/json', ...extra },
    body: JSON.stringify(data)
  });
  const err = (status, message, extra) => json(status, { error: message }, extra);

  const parseJson = (req) => {
    try {
      return JSON.parse(req.body.toString('utf8'));
    } catch {
      return undefined;
    }
  };

  const publicUser = (user) => ({ email: user.email, usedBytes: usageOf(db, user.id), quotaBytes: config.quotaBytes });

  async function register(req) {
    if (!config.allowRegistration) return err(403, 'Kayıt kapalı.');
    if (registerLimiter.blocked(req.ip)) return err(429, 'Çok fazla deneme. Biraz sonra tekrar dene.');
    const b = parseJson(req);
    const email = String(b?.email ?? '').trim();
    const password = String(b?.password ?? '');
    if (config.inviteCode && b?.invite !== config.inviteCode) {
      registerLimiter.fail(req.ip, now());
      return err(403, 'Davet kodu yanlış.');
    }
    if (!EMAIL_RE.test(email)) return err(400, 'Geçerli bir e-posta gir.');
    if (password.length < 8 || password.length > 200) return err(400, 'Parola en az 8 karakter olmalı.');
    registerLimiter.fail(req.ip, now()); // counts every attempt, successful or not
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) return err(409, 'Bu e-posta zaten kayıtlı.');
    const info = db
      .prepare('INSERT INTO users (email, pass, created_at) VALUES (?, ?, ?)')
      .run(email, await hashPassword(password), now());
    const id = Number(info.lastInsertRowid);
    const token = createSession(db, id, now());
    return json(201, { token, user: publicUser({ id, email }) });
  }

  async function login(req) {
    const b = parseJson(req);
    const email = String(b?.email ?? '').trim();
    const password = String(b?.password ?? '');
    const key = `${req.ip}|${email.toLowerCase()}`;
    if (loginLimiter.blocked(key, now())) return err(429, 'Çok fazla hatalı deneme. 15 dakika sonra tekrar dene.');
    const row = db.prepare('SELECT id, email, pass FROM users WHERE email = ?').get(email);
    const ok = row ? await verifyPassword(password, row.pass) : (await fakeVerify(password), false);
    if (!ok) {
      loginLimiter.fail(key, now());
      return err(401, 'E-posta veya parola yanlış.');
    }
    loginLimiter.reset(key);
    const user = { id: Number(row.id), email: row.email };
    return json(200, { token: createSession(db, user.id, now()), user: publicUser(user) });
  }

  function putState(user, req) {
    if (req.body.length > config.maxStateBytes) return err(413, 'Veri çok büyük.');
    const b = parseJson(req);
    if (!b || typeof b.state !== 'object' || b.state === null || !Number.isInteger(b.baseRev)) return err(400, 'Geçersiz istek.');
    const cur = db.prepare('SELECT rev, data FROM states WHERE user_id = ?').get(user.id);
    const curRev = cur ? Number(cur.rev) : 0;
    if (b.baseRev !== curRev) return json(409, { rev: curRev, state: cur ? JSON.parse(Buffer.from(cur.data).toString('utf8')) : null });
    const data = Buffer.from(JSON.stringify(b.state));
    const oldBytes = cur ? Buffer.from(cur.data).length : 0;
    if (usageOf(db, user.id) - oldBytes + data.length > config.quotaBytes) return err(413, 'Depolama kotan dolu.');
    db.prepare(
      `INSERT INTO states (user_id, rev, data, bytes, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET rev = excluded.rev, data = excluded.data, bytes = excluded.bytes, updated_at = excluded.updated_at`
    ).run(user.id, curRev + 1, data, data.length, now());
    return json(200, { rev: curRev + 1 });
  }

  function putBook(user, uid, req, keep) {
    if (!req.body.length) return err(400, 'Boş kitap.');
    if (req.body.length > config.maxBookBytes) return err(413, 'Bu kitap sunucu için çok büyük.');
    const enc = req.headers['content-encoding'] === 'gzip' ? 'gzip' : 'identity';
    const old = db.prepare('SELECT bytes FROM books WHERE user_id = ? AND uid = ?').get(user.id, uid);
    if (usageOf(db, user.id) - Number(old?.bytes ?? 0) + req.body.length > config.quotaBytes) {
      return err(413, 'Depolama kotan dolu; bir kitabı silip tekrar dene.');
    }
    db.prepare(
      `INSERT INTO books (user_id, uid, enc, data, bytes, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, uid) DO UPDATE SET enc = excluded.enc, data = excluded.data, bytes = excluded.bytes,
         updated_at = excluded.updated_at, expires_at = excluded.expires_at`
    ).run(user.id, uid, enc, req.body, req.body.length, now(), keep ? null : now() + config.transferHours * 3_600_000);
    return json(200, { ok: true });
  }

  function subscribe(user, req) {
    const b = parseJson(req);
    const endpoint = b?.subscription?.endpoint;
    let tzOk = false;
    try {
      new Intl.DateTimeFormat('en', { timeZone: b?.tz });
      tzOk = typeof b.tz === 'string' && b.tz.length < 64;
    } catch {}
    if (typeof endpoint !== 'string' || endpoint.length > 1000 || !/^https:\/\//.test(endpoint) || !TIME_RE.test(b.time ?? '') || !tzOk) {
      return err(400, 'Geçersiz abonelik.');
    }
    const prev = db.prepare('SELECT * FROM push_subs WHERE endpoint = ?').get(endpoint);
    // Changing the time today should be allowed to fire today, so keep last_sent only if nothing changed.
    const keep = prev && prev.user_id === user.id && prev.time === b.time && prev.tz === b.tz ? prev : {};
    db.prepare(
      `INSERT INTO push_subs (endpoint, user_id, time, tz, enabled, last_sent, done_date) VALUES (?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, time = excluded.time, tz = excluded.tz, enabled = 1,
         last_sent = excluded.last_sent, done_date = excluded.done_date`
    ).run(endpoint, user.id, b.time, b.tz, keep.last_sent ?? null, keep.done_date ?? null);
    return json(200, { ok: true });
  }

  async function route(req, url) {
    const { method } = req;
    const path = url.pathname;

    if (method === 'GET' && path === '/health') return json(200, { ok: true });
    if (method === 'GET' && path === '/vapid') return json(200, { publicKey: vapid.publicKey });
    if (method === 'GET' && path === '/config') {
      return json(200, { registration: config.allowRegistration, invite: !!config.inviteCode, quotaBytes: config.quotaBytes });
    }
    if (method === 'POST' && path === '/auth/register') return register(req);
    if (method === 'POST' && path === '/auth/login') return login(req);

    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const user = userForToken(db, token, now());
    if (!user) return err(401, 'Giriş yapman gerekiyor.');

    if (method === 'POST' && path === '/auth/logout') {
      revokeSession(db, token);
      return json(200, { ok: true });
    }
    if (method === 'GET' && path === '/me') return json(200, { user: publicUser(user) });

    if (path === '/sync/state') {
      if (method === 'GET') {
        const cur = db.prepare('SELECT rev, data FROM states WHERE user_id = ?').get(user.id);
        return json(200, cur ? { rev: Number(cur.rev), state: JSON.parse(Buffer.from(cur.data).toString('utf8')) } : { rev: 0, state: null });
      }
      if (method === 'PUT') return putState(user, req);
    }

    if (method === 'GET' && path === '/books') {
      purgeExpiredBooks(db, now());
      const rows = db.prepare('SELECT uid, bytes, updated_at, expires_at FROM books WHERE user_id = ?').all(user.id);
      return json(200, {
        books: rows.map((r) => ({
          uid: r.uid,
          bytes: Number(r.bytes),
          updatedAt: Number(r.updated_at),
          expiresAt: r.expires_at == null ? null : Number(r.expires_at)
        }))
      });
    }

    // Book transfers between a user's own devices: a device asks for books it lacks, the device that has
    // them uploads a short-lived copy, and the copy is deleted as soon as the asking device has it.
    if (path === '/transfers') {
      const device = String(url.searchParams.get('device') ?? '');
      if (method === 'GET') {
        const rows = db
          .prepare('SELECT DISTINCT uid FROM wanted WHERE user_id = ? AND device != ?')
          .all(user.id, device);
        return json(200, { wanted: rows.map((r) => r.uid) });
      }
      if (method === 'PUT') {
        const b = parseJson(req);
        if (!b || typeof b.device !== 'string' || !b.device || b.device.length > 64 || !Array.isArray(b.uids) || b.uids.length > 500) {
          return err(400, 'Geçersiz istek.');
        }
        const uids = [...new Set(b.uids.filter((u) => typeof u === 'string' && UID_RE.test(u)))];
        db.prepare('DELETE FROM wanted WHERE user_id = ? AND device = ?').run(user.id, b.device);
        const add = db.prepare('INSERT INTO wanted (user_id, uid, device, requested_at) VALUES (?, ?, ?, ?)');
        for (const uid of uids) add.run(user.id, uid, b.device, now());
        return json(200, { ok: true });
      }
    }
    const rm = /^\/books\/([^/]+)\/received$/.exec(path);
    if (method === 'POST' && rm) {
      const uid = decodeURIComponent(rm[1]);
      const b = parseJson(req);
      if (!UID_RE.test(uid) || typeof b?.device !== 'string') return err(400, 'Geçersiz istek.');
      db.prepare('DELETE FROM wanted WHERE user_id = ? AND uid = ? AND device = ?').run(user.id, uid, b.device);
      const waiting = db.prepare('SELECT 1 FROM wanted WHERE user_id = ? AND uid = ?').get(user.id, uid);
      // A transfer copy has done its job once no device is waiting for it; backups stay.
      if (!waiting) db.prepare('DELETE FROM books WHERE user_id = ? AND uid = ? AND expires_at IS NOT NULL').run(user.id, uid);
      return json(200, { ok: true });
    }
    const m = /^\/books\/([^/]+)$/.exec(path);
    if (m) {
      const uid = decodeURIComponent(m[1]);
      if (!UID_RE.test(uid)) return err(400, 'Geçersiz kitap kimliği.');
      if (method === 'PUT') return putBook(user, uid, req, url.searchParams.get('keep') === '1');
      if (method === 'GET') {
        purgeExpiredBooks(db, now());
        const row = db.prepare('SELECT enc, data FROM books WHERE user_id = ? AND uid = ?').get(user.id, uid);
        if (!row) return err(404, 'Kitap bulunamadı.');
        return {
          status: 200,
          headers: { 'Content-Type': 'application/json', ...(row.enc === 'gzip' ? { 'Content-Encoding': 'gzip' } : {}) },
          body: Buffer.from(row.data)
        };
      }
      if (method === 'DELETE') {
        db.prepare('DELETE FROM books WHERE user_id = ? AND uid = ?').run(user.id, uid);
        db.prepare('DELETE FROM wanted WHERE user_id = ? AND uid = ?').run(user.id, uid);
        return json(200, { ok: true });
      }
    }

    if (method === 'GET' && path === '/catalog/search') {
      try {
        return json(200, { results: await searchCatalog(url.searchParams.get('q'), url.searchParams.get('lang'), fetchFn, now()) });
      } catch {
        return err(502, 'Katalog şu an yanıt vermiyor; birazdan tekrar dene.');
      }
    }
    const cm = /^\/catalog\/epub\/(\d{1,8})$/.exec(path);
    if (method === 'GET' && cm) {
      try {
        return { status: 200, headers: { 'Content-Type': 'application/epub+zip' }, body: await fetchEpub(cm[1], fetchFn) };
      } catch {
        return err(502, 'Kitap indirilemedi; birazdan tekrar dene.');
      }
    }

    if (method === 'POST' && path === '/push/subscribe') return subscribe(user, req);
    if (method === 'POST' && path === '/push/unsubscribe') {
      const b = parseJson(req);
      if (typeof b?.endpoint !== 'string') return err(400, 'Geçersiz istek.');
      db.prepare('DELETE FROM push_subs WHERE endpoint = ? AND user_id = ?').run(b.endpoint, user.id);
      return json(200, { ok: true });
    }
    if (method === 'POST' && path === '/push/done') {
      const b = parseJson(req);
      if (typeof b?.endpoint !== 'string' || !DATE_RE.test(b.date ?? '')) return err(400, 'Geçersiz istek.');
      db.prepare('UPDATE push_subs SET done_date = ? WHERE endpoint = ? AND user_id = ?').run(b.date, b.endpoint, user.id);
      return json(200, { ok: true });
    }
    return err(404, 'Bulunamadı.');
  }

  return {
    async handle(req) {
      const cors = corsHeaders(req);
      if (req.method === 'OPTIONS') return { status: 204, headers: cors, body: '' };
      let res;
      try {
        res = await route(req, new URL(req.path, 'http://x'));
      } catch (e) {
        console.error(e);
        res = err(500, 'Sunucu hatası.');
      }
      return { ...res, headers: { ...cors, 'Cache-Control': 'no-store', ...res.headers } };
    }
  };
}
