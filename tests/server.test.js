import { describe, expect, it } from 'vitest';
import { handle, isDue, localNow, runReminders } from '../server/src/index.js';
import { b64u, vapidHeaders } from '../server/src/vapid.js';
import { urlBase64ToUint8Array } from '../src/lib/reminder.js';

class FakeKV {
  map = new Map();
  meta = new Map();
  reads = 0;
  async get(k, type) {
    this.reads++;
    const v = this.map.get(k);
    return v == null ? null : type === 'json' ? JSON.parse(v) : v;
  }
  async put(k, v, opts) {
    this.map.set(k, v);
    if (opts?.metadata) this.meta.set(k, opts.metadata);
    else this.meta.delete(k);
  }
  async delete(k) { this.map.delete(k); this.meta.delete(k); }
  async list({ prefix }) {
    const keys = [...this.map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name, metadata: this.meta.get(name) }));
    return { keys, list_complete: true };
  }
}

async function makeEnv() {
  const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  return {
    env: {
      SUBS: new FakeKV(),
      ALLOWED_ORIGIN: 'https://app.example',
      VAPID_SUBJECT: 'mailto:test@example.com',
      VAPID_PUBLIC_KEY: b64u(await crypto.subtle.exportKey('raw', publicKey)),
      VAPID_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', privateKey))
    },
    publicKey
  };
}

const call = (env, path, body, method = 'POST') =>
  handle(new Request('https://srv.example' + path, { method, headers: { Origin: 'https://app.example', 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body) }), env);
const sub = (endpoint = 'https://push.example/abc') => ({ endpoint, keys: {} });

describe('time zones and due check', () => {
  it('converts to the subscriber’s local day/time', () => {
    // 2026-05-01T21:30Z is already 00:30 on May 2nd in Istanbul (UTC+3).
    expect(localNow('Europe/Istanbul', new Date('2026-05-01T21:30:00Z'))).toEqual({ date: '2026-05-02', minutes: 30 });
  });
  it('is due after the time, once a day, inside the window, unless done', () => {
    const s = { enabled: true, time: '20:00', tz: 'UTC' };
    const at = (h, m = 0) => new Date(Date.UTC(2026, 4, 1, h, m));
    expect(isDue(s, at(19, 59))).toBe(false);
    expect(isDue(s, at(20, 0))).toBe(true);
    expect(isDue(s, at(23, 30))).toBe(false); // missed by more than 3h: skip rather than wake someone late
    expect(isDue({ ...s, lastSent: '2026-05-01' }, at(20, 10))).toBe(false);
    expect(isDue({ ...s, doneDate: '2026-05-01' }, at(20, 10))).toBe(false);
    expect(isDue({ ...s, enabled: false }, at(20, 10))).toBe(false);
  });
});

describe('VAPID', () => {
  it('signs a JWT the public key verifies', async () => {
    const { env, publicKey } = await makeEnv();
    const h = await vapidHeaders('https://push.example/abc', { publicKey: env.VAPID_PUBLIC_KEY, privateJwk: JSON.parse(env.VAPID_PRIVATE_JWK), subject: env.VAPID_SUBJECT });
    const [, jwt, k] = h.Authorization.match(/^vapid t=(.+), k=(.+)$/);
    expect(k).toBe(env.VAPID_PUBLIC_KEY);
    const [head, payload, sig] = jwt.split('.');
    const bytes = Uint8Array.from(atob(sig.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, bytes, new TextEncoder().encode(`${head}.${payload}`));
    expect(ok).toBe(true);
    expect(JSON.parse(atob(payload)).aud).toBe('https://push.example');
  });
  it('the app decodes the server’s public key to 65 raw bytes', async () => {
    const { env } = await makeEnv();
    expect(urlBase64ToUint8Array(env.VAPID_PUBLIC_KEY)).toHaveLength(65);
  });
});

describe('reminder server', () => {
  it('subscribe → due run pushes once; done skips; unsubscribe cancels', async () => {
    const { env } = await makeEnv();
    const sent = [];
    const fetchOk = async (url, init) => (sent.push({ url, init }), new Response(null, { status: 201 }));
    const now = new Date(Date.UTC(2026, 4, 1, 20, 5));

    expect((await call(env, '/subscribe', { subscription: sub(), time: '20:00', tz: 'UTC' })).status).toBe(200);
    expect(await runReminders(env, now, fetchOk)).toMatchObject({ sent: 1 });
    expect(sent[0].init.headers.Authorization).toMatch(/^vapid /);
    expect(await runReminders(env, now, fetchOk)).toMatchObject({ sent: 0 }); // not twice the same day

    // New day, but the app reported the goal met: skipped.
    await call(env, '/done', { endpoint: sub().endpoint, date: '2026-05-02' });
    const next = new Date(Date.UTC(2026, 4, 2, 20, 5));
    expect(await runReminders(env, next, fetchOk)).toMatchObject({ sent: 0 });

    // User cancels in the app → nothing is ever sent again.
    await call(env, '/unsubscribe', { endpoint: sub().endpoint });
    expect(env.SUBS.map.size).toBe(0);
    expect(await runReminders(env, new Date(Date.UTC(2026, 4, 3, 20, 5)), fetchOk)).toMatchObject({ sent: 0 });
  });

  it('reads only the subscriptions that are due (schedule kept in KV metadata)', async () => {
    const { env } = await makeEnv();
    const fetchOk = async () => new Response(null, { status: 201 });
    for (let i = 0; i < 5; i++) {
      await call(env, '/subscribe', { subscription: sub(`https://push.example/${i}`), time: i === 0 ? '20:00' : '08:00', tz: 'UTC' });
    }
    env.SUBS.reads = 0;
    const r = await runReminders(env, new Date(Date.UTC(2026, 4, 1, 20, 5)), fetchOk);
    expect(r.sent).toBe(1);
    expect(env.SUBS.reads).toBe(1); // the four not-due ones were skipped from the list alone

    // An entry stored before metadata existed is still handled.
    const key = [...env.SUBS.map.keys()][1];
    env.SUBS.meta.delete(key);
    await env.SUBS.put(key, JSON.stringify({ ...JSON.parse(env.SUBS.map.get(key)), time: '20:00' }));
    expect(await runReminders(env, new Date(Date.UTC(2026, 4, 1, 20, 6)), fetchOk)).toMatchObject({ sent: 1 });
  });

  it('drops subscriptions the push service says are gone (410)', async () => {
    const { env } = await makeEnv();
    await call(env, '/subscribe', { subscription: sub(), time: '20:00', tz: 'UTC' });
    const r = await runReminders(env, new Date(Date.UTC(2026, 4, 1, 20, 1)), async () => new Response(null, { status: 410 }));
    expect(r.removed).toBe(1);
    expect(env.SUBS.map.size).toBe(0);
  });

  it('validates input and exposes the public key with CORS for the app origin only', async () => {
    const { env } = await makeEnv();
    expect((await call(env, '/subscribe', { subscription: { endpoint: 'http://insecure' }, time: '20:00', tz: 'UTC' })).status).toBe(400);
    expect((await call(env, '/subscribe', { subscription: sub(), time: '25:00', tz: 'UTC' })).status).toBe(400);
    expect((await call(env, '/subscribe', { subscription: sub(), time: '20:00', tz: 'Nope/Zone' })).status).toBe(400);
    // happy-dom's Request forbids setting Origin, so use a minimal stand-in for the CORS check.
    const withOrigin = (origin) => ({ method: 'GET', url: 'https://srv.example/vapid', headers: { get: (n) => (n === 'Origin' ? origin : null) } });
    const res = await handle(withOrigin('https://app.example'), env);
    expect((await res.json()).publicKey).toBe(env.VAPID_PUBLIC_KEY);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example');
    expect((await handle(withOrigin('https://evil.example'), env)).headers.get('Access-Control-Allow-Origin')).toBe('null');
  });

  it('re-subscribing with a new time can fire again the same day', async () => {
    const { env } = await makeEnv();
    const ok = async () => new Response(null, { status: 201 });
    await call(env, '/subscribe', { subscription: sub(), time: '08:00', tz: 'UTC' });
    await runReminders(env, new Date(Date.UTC(2026, 4, 1, 8, 5)), ok);
    await call(env, '/subscribe', { subscription: sub(), time: '20:00', tz: 'UTC' });
    expect(await runReminders(env, new Date(Date.UTC(2026, 4, 1, 20, 5)), ok)).toMatchObject({ sent: 1 });
  });
});
