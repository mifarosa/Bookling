import { db } from './db.js';
import { dayKey, getGoalMinutes, loadTotals } from './habits.js';

/**
 * Daily reading reminder, delivered by Web Push from the Bookling reminder server (see /server), so
 * it works with the app closed. The app only ever tells the server three things:
 *   subscribe (endpoint + reminder time + time zone), unsubscribe (cancelled), done (goal met today).
 */

export function pushSupported() {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in globalThis && typeof Notification !== 'undefined';
}

export function hasBuiltInServer() {
  return !!import.meta.env?.VITE_PUSH_SERVER;
}

export async function getServerUrl() {
  const v = import.meta.env?.VITE_PUSH_SERVER || (await db.settings.get('pushServer'))?.value || '';
  return v.replace(/\/+$/, '');
}

export async function setServerUrl(value) {
  await db.settings.put({ key: 'pushServer', value: value.trim() });
}

export async function getReminder() {
  const [on, time] = await Promise.all([db.settings.get('reminderOn'), db.settings.get('reminderTime')]);
  return { enabled: !!on?.value, time: time?.value || '20:00' };
}

/** True when `now` is at/after `HH:MM` today. */
export function isPastTime(time, now = new Date()) {
  const [h, m] = time.split(':').map(Number);
  return now.getHours() * 60 + now.getMinutes() >= h * 60 + (m || 0);
}

export function urlBase64ToUint8Array(b64) {
  const s = (b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(s);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function post(path, body) {
  const server = await getServerUrl();
  if (!server) throw new Error('Hatırlatma sunucusunun adresi girilmemiş.');
  let res;
  try {
    res = await fetch(server + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch {
    throw new Error('Hatırlatma sunucusuna ulaşılamadı (çevrimdışı olabilirsin).');
  }
  if (!res.ok) throw new Error(`Hatırlatma sunucusu hata döndürdü (${res.status}).`);
}

/** Turns the reminder on (or updates its time). Throws a user-readable Error on failure. */
export async function enableReminder(time) {
  if (!pushSupported()) throw new Error('Bu tarayıcı bildirimleri desteklemiyor. iPhone\'da uygulamayı önce ana ekrana ekle.');
  const server = await getServerUrl();
  if (!server) throw new Error('Önce hatırlatma sunucusunun adresini gir.');

  const perm = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
  if (perm !== 'granted') throw new Error('Bildirim izni verilmedi. Tarayıcı ayarlarından izin verebilirsin.');

  let publicKey;
  try {
    publicKey = (await (await fetch(server + '/vapid')).json()).publicKey;
  } catch {
    throw new Error('Hatırlatma sunucusuna ulaşılamadı.');
  }
  const reg = await navigator.serviceWorker.ready;
  const sub =
    (await reg.pushManager.getSubscription()) ??
    (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) }));

  await post('/subscribe', { subscription: sub.toJSON(), time, tz: Intl.DateTimeFormat().resolvedOptions().timeZone });
  await db.settings.bulkPut([
    { key: 'reminderOn', value: true },
    { key: 'reminderTime', value: time },
    { key: 'reminderEndpoint', value: sub.endpoint }
  ]);
}

/**
 * Cancels the reminder and tells the server to stop notifying. If the server can't be reached the
 * cancellation is remembered and retried on the next app start, so a cancelled reminder never lingers.
 */
export async function disableReminder() {
  const endpoint = (await db.settings.get('reminderEndpoint'))?.value;
  await db.settings.put({ key: 'reminderOn', value: false });
  if (endpoint) await db.settings.put({ key: 'reminderCancelPending', value: endpoint });
  try {
    const reg = await navigator.serviceWorker?.getRegistration?.();
    await (await reg?.pushManager?.getSubscription())?.unsubscribe();
  } catch {
    // The local subscription is just a courtesy; the server-side cancel is what matters.
  }
  await flushPendingCancel();
}

async function flushPendingCancel() {
  const pending = (await db.settings.get('reminderCancelPending'))?.value;
  if (!pending) return true;
  try {
    await post('/unsubscribe', { endpoint: pending });
    await db.settings.delete('reminderCancelPending');
    await db.settings.delete('reminderEndpoint');
    return true;
  } catch {
    return false;
  }
}

/** Tells the server today's goal is met, so it skips today's reminder. Safe to call often. */
export async function reportDoneIfMet() {
  try {
    const { enabled } = await getReminder();
    if (!enabled) return;
    const today = dayKey();
    if ((await db.settings.get('doneReportedDate'))?.value === today) return;
    const [goal, totals] = await Promise.all([getGoalMinutes(), loadTotals()]);
    if ((totals.get(today)?.seconds ?? 0) < goal * 60) return;
    const endpoint = (await db.settings.get('reminderEndpoint'))?.value;
    if (!endpoint) return;
    await post('/done', { endpoint, date: today });
    await db.settings.put({ key: 'doneReportedDate', value: today });
  } catch {
    // Offline: the next flush tries again.
  }
}

/**
 * Run at app start. If the user revoked notification permission (or the browser dropped the push
 * subscription) the reminder is turned off *and the server is told to cancel*. Returns a notice to
 * show the user, or ''.
 */
export async function reconcileReminder() {
  await flushPendingCancel();
  const { enabled, time } = await getReminder();
  if (!enabled) return '';
  const lost = async (why) => {
    await disableReminder();
    return `Günlük hatırlatma kapatıldı: ${why} Sunucuya da iptal bildirildi. İstersen Ayarlar'dan yeniden aç.`;
  };
  if (!pushSupported() || Notification.permission !== 'granted') return lost('bildirim izni kaldırılmış.');
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return lost('tarayıcı bildirim aboneliğini silmiş.');
  const stored = (await db.settings.get('reminderEndpoint'))?.value;
  if (sub.endpoint !== stored) {
    try {
      await enableReminder(time); // the browser rotated the endpoint: re-register it
    } catch {
      // Will retry on the next start.
    }
  }
  return '';
}

/** Minutes of today's goal still to go (0 when met). */
export async function minutesLeftToday() {
  const [goal, totals] = await Promise.all([getGoalMinutes(), loadTotals()]);
  return Math.max(0, Math.ceil(goal - (totals.get(dayKey())?.seconds ?? 0) / 60));
}
