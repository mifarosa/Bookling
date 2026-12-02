import { db, deviceId } from './db.js';

export const DEFAULT_GOAL_MIN = 10;

/** Local calendar day as YYYY-MM-DD (the reader's own day, not UTC). */
export function dayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDays(key, delta) {
  const [y, m, d] = key.split('-').map(Number);
  return dayKey(new Date(y, m - 1, d + delta));
}

/** Sums the per-device log rows into one entry per day: Map(date -> { seconds, pages }). */
export function totalsByDay(rows) {
  const map = new Map();
  for (const r of rows) {
    const t = map.get(r.date) ?? { seconds: 0, pages: 0 };
    t.seconds += r.seconds || 0;
    t.pages += r.pages || 0;
    map.set(r.date, t);
  }
  return map;
}

/**
 * Consecutive days on which the goal was met. Today is allowed to still be in progress, so a streak
 * is not "broken" until a whole day has passed without reaching the goal.
 */
export function computeStreak(totals, goalSeconds, today = dayKey()) {
  const met = (key) => (totals.get(key)?.seconds ?? 0) >= goalSeconds;
  let cursor = met(today) ? today : addDays(today, -1);
  let streak = 0;
  while (met(cursor)) {
    streak++;
    cursor = addDays(cursor, -1);
  }
  return streak;
}

/** The last `n` days ending today, oldest first: [{ date, seconds, pages }]. */
export function lastDays(totals, n, today = dayKey()) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const date = addDays(today, -i);
    out.push({ date, seconds: totals.get(date)?.seconds ?? 0, pages: totals.get(date)?.pages ?? 0 });
  }
  return out;
}

/** Pages per second over the last 14 days, or 0 when there isn't enough data to say. */
export function readingPace(totals, today = dayKey()) {
  const days = lastDays(totals, 14, today);
  const seconds = days.reduce((s, d) => s + d.seconds, 0);
  const pages = days.reduce((s, d) => s + d.pages, 0);
  return seconds >= 120 && pages >= 2 ? pages / seconds : 0;
}

/** "~25 dk", "~1 sa 20 dk" — rough time left given a pace in pages/second. */
export function formatRemaining(pagesLeft, pace) {
  if (!pace || pagesLeft <= 0) return '';
  const minutes = Math.max(1, Math.round(pagesLeft / pace / 60));
  if (minutes < 60) return `~${minutes} dk`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `~${h} sa ${m} dk` : `~${h} sa`;
}

export function formatDuration(seconds) {
  const minutes = Math.round(seconds / 60);
  if (minutes < 1) return seconds >= 30 ? '1 dk' : '0 dk';
  if (minutes < 60) return `${minutes} dk`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} sa ${m} dk` : `${h} sa`;
}

export async function getGoalMinutes() {
  const row = await db.settings.get('dailyGoalMin');
  const n = Number(row?.value);
  return n > 0 ? n : DEFAULT_GOAL_MIN;
}

/** Adds reading time/pages to today's row for this device, and to the book's own total. */
export async function recordReading({ seconds = 0, pages = 0, bookId } = {}) {
  if (!seconds && !pages) return;
  const device = await deviceId();
  const date = dayKey();
  const key = `${date}|${device}`;
  await db.transaction('rw', db.readingLog, db.books, async () => {
    const row = (await db.readingLog.get(key)) ?? { key, date, device, seconds: 0, pages: 0 };
    row.seconds += seconds;
    row.pages += pages;
    await db.readingLog.put(row);
    if (bookId != null && seconds) {
      const book = await db.books.get(bookId);
      if (book) await db.books.update(bookId, { readSeconds: (book.readSeconds || 0) + seconds });
    }
  });
}

export async function loadTotals() {
  return totalsByDay(await db.readingLog.toArray());
}

/**
 * Counts only time the reader is really there: tab visible and some interaction in the last
 * `idleMs`. Flushes to the database every `flushMs` and when stopped.
 */
export function createReadingTimer(bookId, { idleMs = 90_000, tickMs = 5_000, flushMs = 15_000, onFlush } = {}) {
  let last = Date.now();
  let pending = 0;
  let pendingPages = 0;
  let sinceFlush = 0;
  let timer = null;

  const touch = () => {
    last = Date.now();
  };
  const events = ['pointerdown', 'keydown', 'scroll', 'touchstart'];

  async function flush() {
    const seconds = Math.round(pending);
    const pages = pendingPages;
    pending = 0;
    pendingPages = 0;
    sinceFlush = 0;
    if (seconds || pages) {
      await recordReading({ seconds, pages, bookId });
      onFlush?.();
    }
  }

  function tick() {
    if (document.visibilityState === 'visible' && Date.now() - last < idleMs) {
      pending += tickMs / 1000;
      sinceFlush += tickMs;
      if (sinceFlush >= flushMs) flush();
    }
  }

  const onVisibility = () => {
    if (document.visibilityState === 'hidden') flush();
    else touch();
  };

  return {
    start() {
      for (const e of events) window.addEventListener(e, touch, { passive: true });
      document.addEventListener('visibilitychange', onVisibility);
      timer = setInterval(tick, tickMs);
    },
    pageTurned() {
      pendingPages++;
      touch();
    },
    flush,
    async stop() {
      clearInterval(timer);
      for (const e of events) window.removeEventListener(e, touch);
      document.removeEventListener('visibilitychange', onVisibility);
      await flush();
    }
  };
}
