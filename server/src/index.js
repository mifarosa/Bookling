import { vapidHeaders } from './vapid.js';

/**
 * Bookling reminder server (Cloudflare Worker + KV + cron).
 *
 *   GET  /vapid        -> { publicKey }                       (the app needs it to subscribe)
 *   POST /subscribe    { subscription, time:'HH:MM', tz }     (create or update; also re-enables)
 *   POST /unsubscribe  { endpoint }                           (the user cancelled: stop notifying)
 *   POST /done         { endpoint, date:'YYYY-MM-DD' }        (goal met today: skip today's reminder)
 *
 * A cron trigger runs `runReminders` every few minutes and pushes to everyone whose reminder time
 * has passed today, unless they already read or were already notified.
 * The server never sees what you read; it only stores a push endpoint, a time and a time zone.
 */

const WINDOW_MIN = 180; // still send up to 3h late if a cron run was missed, never later than that
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function localNow(tz, now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value])
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

export function isDue(sub, now = new Date()) {
  if (!sub.enabled) return false;
  const { date, minutes } = localNow(sub.tz, now);
  const [h, m] = sub.time.split(':').map(Number);
  const at = h * 60 + m;
  return minutes >= at && minutes < at + WINDOW_MIN && sub.lastSent !== date && sub.doneDate !== date;
}

async function keyFor(endpoint) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return 'sub:' + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function validTz(tz) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return typeof tz === 'string' && tz.length < 64;
  } catch {
    return false;
  }
}

const validEndpoint = (e) => typeof e === 'string' && e.length < 1000 && /^https:\/\//.test(e);

// The schedule fields are also written as KV metadata, which `list` returns for free. The cron run
// then reads (and pays for) only the subscriptions that are actually due, instead of every one of
// them every 10 minutes. The endpoint stays in the value: it can be longer than metadata allows.
const schedule = ({ time, tz, enabled, lastSent, doneDate }) => ({ time, tz, enabled, lastSent, doneDate });

const save = (env, key, sub) => env.SUBS.put(key, JSON.stringify(sub), { metadata: schedule(sub) });

export async function runReminders(env, now = new Date(), fetchFn = fetch) {
  const config = {
    publicKey: env.VAPID_PUBLIC_KEY,
    privateJwk: JSON.parse(env.VAPID_PRIVATE_JWK),
    subject: env.VAPID_SUBJECT
  };
  const result = { sent: 0, removed: 0, failed: 0 };
  let cursor;
  do {
    const page = await env.SUBS.list({ prefix: 'sub:', cursor });
    for (const { name, metadata } of page.keys) {
      // Entries written before metadata existed have none: read those to decide.
      if (metadata && !isDue(metadata, now)) continue;
      const sub = await env.SUBS.get(name, 'json');
      if (!sub || !isDue(sub, now)) continue;
      try {
        const res = await fetchFn(sub.endpoint, { method: 'POST', headers: await vapidHeaders(sub.endpoint, config, now.getTime()) });
        if (res.status === 404 || res.status === 410) {
          await env.SUBS.delete(name); // the browser dropped the subscription
          result.removed++;
        } else if (res.ok) {
          sub.lastSent = localNow(sub.tz, now).date;
          await save(env, name, sub);
          result.sent++;
        } else result.failed++;
      } catch {
        result.failed++;
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return result;
}

function cors(env, request) {
  const origin = request.headers.get('Origin') || '';
  const allowed = env.ALLOWED_ORIGIN || '*';
  const ok = allowed === '*' || origin === allowed;
  return {
    'Access-Control-Allow-Origin': ok ? (allowed === '*' ? '*' : origin) : 'null',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400'
  };
}

export async function handle(request, env) {
  const headers = cors(env, request);
  const reply = (body, status = 200) =>
    new Response(body == null ? null : JSON.stringify(body), {
      status,
      headers: { ...headers, ...(body == null ? {} : { 'Content-Type': 'application/json' }) }
    });

  if (request.method === 'OPTIONS') return reply(null, 204);
  const { pathname } = new URL(request.url);

  if (request.method === 'GET' && pathname === '/vapid') return reply({ publicKey: env.VAPID_PUBLIC_KEY });
  if (request.method !== 'POST') return reply({ error: 'not found' }, 404);

  let body;
  try {
    body = await request.json();
  } catch {
    return reply({ error: 'bad json' }, 400);
  }

  if (pathname === '/subscribe') {
    const endpoint = body?.subscription?.endpoint;
    if (!validEndpoint(endpoint) || !TIME_RE.test(body.time ?? '') || !validTz(body.tz)) {
      return reply({ error: 'invalid subscription' }, 400);
    }
    const key = await keyFor(endpoint);
    const prev = await env.SUBS.get(key, 'json');
    // Changing the time today should be allowed to fire today, so keep lastSent only if the time is unchanged.
    const keep = prev && prev.time === body.time && prev.tz === body.tz ? prev : {};
    await save(env, key, { endpoint, time: body.time, tz: body.tz, enabled: true, lastSent: keep.lastSent, doneDate: keep.doneDate });
    return reply({ ok: true });
  }

  if (pathname === '/unsubscribe') {
    if (!validEndpoint(body?.endpoint)) return reply({ error: 'invalid endpoint' }, 400);
    await env.SUBS.delete(await keyFor(body.endpoint));
    return reply({ ok: true });
  }

  if (pathname === '/done') {
    if (!validEndpoint(body?.endpoint) || !DATE_RE.test(body.date ?? '')) return reply({ error: 'invalid' }, 400);
    const key = await keyFor(body.endpoint);
    const sub = await env.SUBS.get(key, 'json');
    if (sub) await save(env, key, { ...sub, doneDate: body.date });
    return reply({ ok: true });
  }

  return reply({ error: 'not found' }, 404);
}

export default {
  fetch: (request, env) => handle(request, env),
  scheduled: (_event, env, ctx) => ctx.waitUntil(runReminders(env))
};
