import { beforeEach, describe, expect, it } from 'vitest';
import { db, ensureSeedData } from '../src/lib/db.js';
import {
  addDays,
  computeStreak,
  dayKey,
  formatDuration,
  formatRemaining,
  lastDays,
  loadTotals,
  readingPace,
  recordReading,
  totalsByDay
} from '../src/lib/habits.js';
import { isPastTime } from '../src/lib/reminder.js';

const G = 600; // 10 minute goal

const totals = (entries) => new Map(Object.entries(entries).map(([k, s]) => [k, { seconds: s, pages: 0 }]));

describe('day helpers', () => {
  it('formats local days and steps across month boundaries', () => {
    expect(dayKey(new Date(2026, 0, 5))).toBe('2026-01-05');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
  it('sums per-device rows into days', () => {
    const t = totalsByDay([
      { date: '2026-05-01', seconds: 100, pages: 1 },
      { date: '2026-05-01', seconds: 50, pages: 2 }
    ]);
    expect(t.get('2026-05-01')).toEqual({ seconds: 150, pages: 3 });
  });
});

describe('streak', () => {
  it('counts consecutive goal-meeting days ending today', () => {
    const t = totals({ '2026-05-03': 700, '2026-05-02': 600, '2026-05-01': 900 });
    expect(computeStreak(t, G, '2026-05-03')).toBe(3);
  });
  it("keeps yesterday's streak alive while today is still in progress", () => {
    const t = totals({ '2026-05-03': 60, '2026-05-02': 700, '2026-05-01': 700 });
    expect(computeStreak(t, G, '2026-05-03')).toBe(2);
  });
  it('breaks after a missed day', () => {
    const t = totals({ '2026-05-03': 700, '2026-05-01': 700 });
    expect(computeStreak(t, G, '2026-05-03')).toBe(1);
    expect(computeStreak(totals({ '2026-05-01': 700 }), G, '2026-05-03')).toBe(0);
  });
});

describe('weekly view and pace', () => {
  it('returns the last n days oldest first, filling gaps', () => {
    const days = lastDays(totals({ '2026-05-03': 300 }), 3, '2026-05-03');
    expect(days.map((d) => d.date)).toEqual(['2026-05-01', '2026-05-02', '2026-05-03']);
    expect(days.map((d) => d.seconds)).toEqual([0, 0, 300]);
  });
  it('needs enough data before estimating pace', () => {
    expect(readingPace(new Map([['2026-05-03', { seconds: 60, pages: 1 }]]), '2026-05-03')).toBe(0);
    const pace = readingPace(new Map([['2026-05-03', { seconds: 600, pages: 5 }]]), '2026-05-03');
    expect(formatRemaining(10, pace)).toBe('~20 dk');
    expect(formatRemaining(0, pace)).toBe('');
  });
  it('formats durations', () => {
    expect(formatDuration(10)).toBe('0 dk');
    expect(formatDuration(25 * 60)).toBe('25 dk');
    expect(formatDuration(80 * 60)).toBe('1 sa 20 dk');
    expect(formatRemaining(130, 1 / 60)).toBe('~2 sa 10 dk');
  });
});

describe('recording', () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
    await ensureSeedData();
  });
  it('accumulates today for this device and on the book', async () => {
    const lang = (await db.languages.toArray())[0];
    const bookId = await db.books.add({ uid: 'b1', title: 'T', languageId: lang.id, pageCount: 1, currentPage: 0 });
    await recordReading({ seconds: 30, pages: 1, bookId });
    await recordReading({ seconds: 45, bookId });
    const t = await loadTotals();
    expect(t.get(dayKey())).toEqual({ seconds: 75, pages: 1 });
    expect((await db.books.get(bookId)).readSeconds).toBe(75);
    expect(await db.readingLog.count()).toBe(1);
  });
});

describe('reminder time', () => {
  it('compares against HH:MM', () => {
    expect(isPastTime('20:00', new Date(2026, 4, 1, 19, 59))).toBe(false);
    expect(isPastTime('20:00', new Date(2026, 4, 1, 20, 0))).toBe(true);
    expect(isPastTime('08:30', new Date(2026, 4, 1, 21, 0))).toBe(true);
  });
});
