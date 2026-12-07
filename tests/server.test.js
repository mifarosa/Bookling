// @vitest-environment node
import { describe, expect, it, beforeEach } from 'vitest';
import { createApp } from '../server/src/app.js';
import { openDb } from '../server/src/db.js';
import { ensureVapid, vapidHeaders } from '../server/src/vapid.js';
import { isDue, runReminders } from '../server/src/reminders.js';

async function setup(config = {}, fetchFn) {
  const db = openDb(':memory:');
  const vapid = await ensureVapid(db, 'mailto:t@example.com');
  const app = createApp({ db, vapid, config, fetchFn });
  let n = 0;
  const call = async (method, path, { token, body, headers = {}, raw } = {}) => {
    const res = await app.handle({
      method,
      path,
      ip: '1.1.1.' + (n++ % 200),
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: raw ?? Buffer.from(body === undefined ? '' : JSON.stringify(body))
    });
    const text = Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body || '');
    return { ...res, text, json: () => JSON.parse(text.toString('utf8')) };
  };
  const signup = async (email = 'a@b.co', password = 'password1') => {
    const r = await call('POST', '/auth/register', { body: { email, password } });
    return r.json().token;
  };
  return { db, vapid, app, call, signup };
}

describe('accounts', () => {
  let s;
  beforeEach(async () => (s = await setup()));

  it('registers, logs in, rejects bad passwords, logs out', async () => {
    const reg = await s.call('POST', '/auth/register', { body: { email: 'A@B.co', password: 'password1' } });
    expect(reg.status).toBe(201);
    expect((await s.call('POST', '/auth/register', { body: { email: 'a@b.co', password: 'password1' } })).status).toBe(409);
    expect((await s.call('POST', '/auth/login', { body: { email: 'a@b.co', password: 'nope-nope' } })).status).toBe(401);
    const login = await s.call('POST', '/auth/login', { body: { email: 'a@b.co', password: 'password1' } });
    expect(login.status).toBe(200);
    const token = login.json().token;
    expect((await s.call('GET', '/me', { token })).json().user.email).toBe('A@B.co');
    await s.call('POST', '/auth/logout', { token });
    expect((await s.call('GET', '/me', { token })).status).toBe(401);
  });

  it('validates input and never stores the password in clear', async () => {
    expect((await s.call('POST', '/auth/register', { body: { email: 'x', password: 'password1' } })).status).toBe(400);
    expect((await s.call('POST', '/auth/register', { body: { email: 'a@b.co', password: 'short' } })).status).toBe(400);
    await s.signup();
    expect(s.db.prepare('SELECT pass FROM users').get().pass).toMatch(/^scrypt\$/);
  });

  it('rate limits repeated failed logins', async () => {
    await s.signup();
    const same = { ip: '9.9.9.9', headers: {} };
    let last;
    for (let i = 0; i < 11; i++) {
      last = await s.app.handle({ method: 'POST', path: '/auth/login', ...same, body: Buffer.from(JSON.stringify({ email: 'a@b.co', password: 'wrongwrong' })) });
    }
    expect(last.status).toBe(429);
  });

  it('can close registration or require an invite code', async () => {
    const closed = await setup({ allowRegistration: false });
    expect((await closed.call('POST', '/auth/register', { body: { email: 'a@b.co', password: 'password1' } })).status).toBe(403);
    const invite = await setup({ inviteCode: 'secret' });
    expect((await invite.call('POST', '/auth/register', { body: { email: 'a@b.co', password: 'password1' } })).status).toBe(403);
    expect((await invite.call('POST', '/auth/register', { body: { email: 'a@b.co', password: 'password1', invite: 'secret' } })).status).toBe(201);
  });

  it('requires a token for data routes', async () => {
    expect((await s.call('GET', '/sync/state')).status).toBe(401);
    expect((await s.call('GET', '/books')).status).toBe(401);
  });

  it('answers CORS preflight for the allowed origin only', async () => {
    const t = await setup({ allowedOrigin: 'https://app.example' });
    const ok = await t.call('OPTIONS', '/me', { headers: { origin: 'https://app.example' } });
    expect(ok.status).toBe(204);
    expect(ok.headers['Access-Control-Allow-Origin']).toBe('https://app.example');
    const bad = await t.call('OPTIONS', '/me', { headers: { origin: 'https://evil.example' } });
    expect(bad.headers['Access-Control-Allow-Origin']).toBe('null');
  });
});

describe('sync state', () => {
  it('versions the document and reports conflicts with the current copy', async () => {
    const s = await setup();
    const token = await s.signup();
    expect((await s.call('GET', '/sync/state', { token })).json()).toEqual({ rev: 0, state: null });
    expect((await s.call('PUT', '/sync/state', { token, body: { baseRev: 0, state: { a: 1 } } })).json().rev).toBe(1);
    const stale = await s.call('PUT', '/sync/state', { token, body: { baseRev: 0, state: { a: 2 } } });
    expect(stale.status).toBe(409);
    expect(stale.json()).toEqual({ rev: 1, state: { a: 1 } });
    expect((await s.call('PUT', '/sync/state', { token, body: { baseRev: 1, state: { a: 3 } } })).json().rev).toBe(2);
    expect((await s.call('GET', '/sync/state', { token })).json().state).toEqual({ a: 3 });
  });

  it('keeps users apart', async () => {
    const s = await setup();
    const a = await s.signup('a@b.co');
    const b = await s.signup('c@d.co');
    await s.call('PUT', '/sync/state', { token: a, body: { baseRev: 0, state: { mine: true } } });
    expect((await s.call('GET', '/sync/state', { token: b })).json()).toEqual({ rev: 0, state: null });
  });
});

describe('books', () => {
  it('stores, lists, returns (with its encoding) and deletes a book', async () => {
    const s = await setup();
    const token = await s.signup();
    const payload = Buffer.from('gzip-bytes-stand-in');
    expect((await s.call('PUT', '/books/abc-123', { token, raw: payload, headers: { 'content-encoding': 'gzip' } })).status).toBe(200);
    const list = (await s.call('GET', '/books', { token })).json().books;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ uid: 'abc-123', bytes: payload.length });
    const got = await s.call('GET', '/books/abc-123', { token });
    expect(got.text.equals(payload)).toBe(true);
    expect(got.headers['Content-Encoding']).toBe('gzip');
    await s.call('DELETE', '/books/abc-123', { token });
    expect((await s.call('GET', '/books/abc-123', { token })).status).toBe(404);
  });

  it('enforces the per-user quota, counting a replaced book only once', async () => {
    const s = await setup({ quotaBytes: 100 });
    const token = await s.signup();
    expect((await s.call('PUT', '/books/one', { token, raw: Buffer.alloc(60) })).status).toBe(200);
    expect((await s.call('PUT', '/books/two', { token, raw: Buffer.alloc(60) })).status).toBe(413);
    expect((await s.call('PUT', '/books/one', { token, raw: Buffer.alloc(90) })).status).toBe(200);
    expect((await s.call('GET', '/me', { token })).json().user.usedBytes).toBe(90);
  });

  it("does not expose one user's book to another", async () => {
    const s = await setup();
    const a = await s.signup('a@b.co');
    const b = await s.signup('c@d.co');
    await s.call('PUT', '/books/one', { token: a, raw: Buffer.alloc(5) });
    expect((await s.call('GET', '/books/one', { token: b })).status).toBe(404);
    expect((await s.call('GET', '/books', { token: b })).json().books).toEqual([]);
  });

  it('rejects odd ids and oversize books', async () => {
    const s = await setup({ maxBookBytes: 10 });
    const token = await s.signup();
    expect((await s.call('PUT', '/books/' + encodeURIComponent('../x'), { token, raw: Buffer.alloc(3) })).status).toBe(400);
    expect((await s.call('PUT', '/books/big', { token, raw: Buffer.alloc(11) })).status).toBe(413);
  });
});

describe('reminders', () => {
  const sub = (o = {}) => ({ enabled: 1, time: '20:00', tz: 'UTC', last_sent: null, done_date: null, ...o });

  it('is due only inside the window, once a day, and not after the goal is met', () => {
    const at = (h, m = 0) => new Date(Date.UTC(2026, 0, 5, h, m));
    expect(isDue(sub(), at(19, 59))).toBe(false);
    expect(isDue(sub(), at(20, 0))).toBe(true);
    expect(isDue(sub(), at(22, 59))).toBe(true);
    expect(isDue(sub(), at(23, 0))).toBe(false);
    expect(isDue(sub({ last_sent: '2026-01-05' }), at(20, 5))).toBe(false);
    expect(isDue(sub({ done_date: '2026-01-05' }), at(20, 5))).toBe(false);
    expect(isDue(sub({ enabled: 0 }), at(20, 5))).toBe(false);
  });

  it('signs a VAPID header', async () => {
    const s = await setup();
    const h = await vapidHeaders('https://push.example/abc', s.vapid, 1_700_000_000_000);
    expect(h.Authorization).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);
  });

  it('subscribes per user, sends once, honours /done and /unsubscribe, drops dead endpoints', async () => {
    const s = await setup();
    const token = await s.signup();
    const subscription = { endpoint: 'https://push.example/one' };
    expect((await s.call('POST', '/push/subscribe', { token, body: { subscription, time: '20:00', tz: 'UTC' } })).status).toBe(200);
    expect((await s.call('POST', '/push/subscribe', { token, body: { subscription: { endpoint: 'http://x' }, time: '20:00', tz: 'UTC' } })).status).toBe(400);

    const calls = [];
    const ok = async (url) => (calls.push(url), { ok: true, status: 201 });
    const now = new Date(Date.UTC(2026, 0, 5, 20, 5));
    expect(await runReminders(s.db, s.vapid, now, ok)).toMatchObject({ sent: 1 });
    expect(await runReminders(s.db, s.vapid, now, ok)).toMatchObject({ sent: 0 }); // once a day
    expect(calls).toEqual(['https://push.example/one']);

    // goal met -> skipped; another user cannot mark it
    const other = await s.signup('c@d.co');
    s.db.prepare('UPDATE push_subs SET last_sent = NULL').run();
    await s.call('POST', '/push/done', { token: other, body: { endpoint: subscription.endpoint, date: '2026-01-05' } });
    expect(await runReminders(s.db, s.vapid, now, ok)).toMatchObject({ sent: 1 });
    s.db.prepare('UPDATE push_subs SET last_sent = NULL').run();
    await s.call('POST', '/push/done', { token, body: { endpoint: subscription.endpoint, date: '2026-01-05' } });
    expect(await runReminders(s.db, s.vapid, now, ok)).toMatchObject({ sent: 0 });

    // gone -> removed
    s.db.prepare('UPDATE push_subs SET last_sent = NULL, done_date = NULL').run();
    expect(await runReminders(s.db, s.vapid, now, async () => ({ ok: false, status: 410 }))).toMatchObject({ removed: 1 });
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM push_subs').get().n).toBe(0);

    // unsubscribe
    await s.call('POST', '/push/subscribe', { token, body: { subscription, time: '20:00', tz: 'UTC' } });
    await s.call('POST', '/push/unsubscribe', { token, body: { endpoint: subscription.endpoint } });
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM push_subs').get().n).toBe(0);
  });
});

describe('catalog', () => {
  const gutendex = {
    results: [
      { id: 1342, title: 'Pride and Prejudice', authors: [{ name: 'Austen, Jane' }], languages: ['en'], download_count: 9, formats: { 'application/epub+zip': 'x', 'image/jpeg': 'c.jpg' } },
      { id: 2, title: 'No epub', authors: [], languages: ['en'], formats: {} }
    ]
  };
  const fake = (calls) => async (url) => {
    calls.push(String(url));
    if (String(url).includes('gutendex')) return new Response(JSON.stringify(gutendex), { status: 200 });
    return new Response(Buffer.from('PK-epub'), { status: 200 });
  };

  it('needs a login, lists only books that have an EPUB, and caches the answer', async () => {
    const calls = [];
    const s = await setup({}, fake(calls));
    expect((await s.call('GET', '/catalog/search?q=austen')).status).toBe(401);
    const token = await s.signup();
    const r = (await s.call('GET', '/catalog/search?q=austen&lang=en', { token })).json();
    expect(r.results).toEqual([{ id: 1342, title: 'Pride and Prejudice', authors: ['Austen, Jane'], languages: ['en'], downloads: 9, cover: 'c.jpg' }]);
    await s.call('GET', '/catalog/search?q=austen&lang=en', { token });
    expect(calls.filter((u) => u.includes('gutendex'))).toHaveLength(1);
  });

  it('hands over an EPUB for a numeric id only', async () => {
    const s = await setup({}, fake([]));
    const token = await s.signup();
    const ok = await s.call('GET', '/catalog/epub/1342', { token });
    expect(ok.status).toBe(200);
    expect(ok.text.toString()).toBe('PK-epub');
    expect((await s.call('GET', '/catalog/epub/abc', { token })).status).toBe(404);
  });

  it('answers 502 when the catalog is down', async () => {
    const s = await setup({}, async () => new Response('', { status: 503 }));
    const token = await s.signup();
    expect((await s.call('GET', '/catalog/search?q=dickens', { token })).status).toBe(502);
  });
});

describe('book transfers', () => {
  const put = (s, token, uid, query = '') => s.call('PUT', `/books/${uid}${query}`, { token, raw: Buffer.from('pages') });

  it('relays a book: wanted by one device, uploaded by another, deleted once received', async () => {
    const s = await setup();
    const token = await s.signup();
    await s.call('PUT', '/transfers', { token, body: { device: 'phone', uids: ['b1'] } });
    expect((await s.call('GET', '/transfers?device=laptop', { token })).json().wanted).toEqual(['b1']);
    expect((await s.call('GET', '/transfers?device=phone', { token })).json().wanted).toEqual([]); // not its own request

    await put(s, token, 'b1');
    const listed = (await s.call('GET', '/books', { token })).json().books[0];
    expect(listed.expiresAt).toBeGreaterThan(Date.now());

    await s.call('POST', '/books/b1/received', { token, body: { device: 'phone' } });
    expect((await s.call('GET', '/books', { token })).json().books).toEqual([]);
    expect((await s.call('GET', '/transfers?device=laptop', { token })).json().wanted).toEqual([]);
  });

  it('keeps the copy until every asking device has it', async () => {
    const s = await setup();
    const token = await s.signup();
    await s.call('PUT', '/transfers', { token, body: { device: 'a', uids: ['b1'] } });
    await s.call('PUT', '/transfers', { token, body: { device: 'b', uids: ['b1'] } });
    await put(s, token, 'b1');
    await s.call('POST', '/books/b1/received', { token, body: { device: 'a' } });
    expect((await s.call('GET', '/books', { token })).json().books).toHaveLength(1);
    await s.call('POST', '/books/b1/received', { token, body: { device: 'b' } });
    expect((await s.call('GET', '/books', { token })).json().books).toHaveLength(0);
  });

  it('deletes a transfer copy nobody picked up, but leaves the request open', async () => {
    let t = 1_000_000;
    const db = openDb(':memory:');
    const app = createApp({ db, vapid: await ensureVapid(db, 'mailto:t@example.com'), config: { transferHours: 1 }, now: () => t });
    const call = (m, p, o = {}) =>
      app.handle({ method: m, path: p, ip: '1.1.1.1', headers: { ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) }, body: Buffer.from(o.raw ?? (o.body ? JSON.stringify(o.body) : '')) });
    const token = JSON.parse((await call('POST', '/auth/register', { body: { email: 'a@b.co', password: 'password1' } })).body).token;
    await call('PUT', '/transfers', { token, body: { device: 'phone', uids: ['b1'] } });
    await call('PUT', '/books/b1', { token, raw: 'pages' });
    t += 2 * 3_600_000;
    expect(JSON.parse((await call('GET', '/books', { token })).body).books).toEqual([]);
    expect(JSON.parse((await call('GET', '/transfers?device=laptop', { token })).body).wanted).toEqual(['b1']);
  });

  it('never deletes a backup copy on receipt', async () => {
    const s = await setup();
    const token = await s.signup();
    await s.call('PUT', '/transfers', { token, body: { device: 'phone', uids: ['b1'] } });
    await put(s, token, 'b1', '?keep=1');
    expect((await s.call('GET', '/books', { token })).json().books[0].expiresAt).toBeNull();
    await s.call('POST', '/books/b1/received', { token, body: { device: 'phone' } });
    expect((await s.call('GET', '/books', { token })).json().books).toHaveLength(1);
  });

  it('validates a wanted list', async () => {
    const s = await setup();
    const token = await s.signup();
    expect((await s.call('PUT', '/transfers', { token, body: { device: '', uids: [] } })).status).toBe(400);
    expect((await s.call('PUT', '/transfers', { token, body: { device: 'x', uids: 'nope' } })).status).toBe(400);
  });
});
