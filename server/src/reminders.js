import { vapidHeaders } from './vapid.js';

const WINDOW_MIN = 180; // still send up to 3h late if a run was missed, never later than that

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

/** sub: { enabled, time:'HH:MM', tz, last_sent, done_date } */
export function isDue(sub, now = new Date()) {
  if (!sub.enabled) return false;
  const { date, minutes } = localNow(sub.tz, now);
  const [h, m] = sub.time.split(':').map(Number);
  const at = h * 60 + m;
  return minutes >= at && minutes < at + WINDOW_MIN && sub.last_sent !== date && sub.done_date !== date;
}

/** Pushes to everyone whose reminder time has passed today and who has not read / been notified yet. */
export async function runReminders(db, vapid, now = new Date(), fetchFn = fetch) {
  const result = { sent: 0, removed: 0, failed: 0 };
  const subs = db.prepare('SELECT * FROM push_subs WHERE enabled = 1').all();
  for (const sub of subs) {
    if (!isDue(sub, now)) continue;
    try {
      const res = await fetchFn(sub.endpoint, { method: 'POST', headers: await vapidHeaders(sub.endpoint, vapid, now.getTime()) });
      if (res.status === 404 || res.status === 410) {
        db.prepare('DELETE FROM push_subs WHERE endpoint = ?').run(sub.endpoint); // the browser dropped it
        result.removed++;
      } else if (res.ok) {
        db.prepare('UPDATE push_subs SET last_sent = ? WHERE endpoint = ?').run(localNow(sub.tz, now).date, sub.endpoint);
        result.sent++;
      } else result.failed++;
    } catch {
      result.failed++;
    }
  }
  return result;
}
