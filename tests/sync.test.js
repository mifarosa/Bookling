import { beforeEach, describe, expect, it } from 'vitest';
import { applyState, emptyState, exportState, fingerprint, mergeStates } from '../src/lib/sync.js';
import { db, deleteBook, ensureSeedData, forgetTerm, saveTerm } from '../src/lib/db.js';

const term = (lang, text, updatedAt, extra = {}) => ({ lang, text, status: 1, translation: '', updatedAt, ...extra });
const book = (uid, over = {}) => ({ uid, title: uid, lang: 'English', pageCount: 5, currentPage: 0, lastOpenedAt: 1, ...over });

describe('mergeStates', () => {
  it('takes the newest edit per term and keeps both sides’ unique terms', () => {
    const a = { ...emptyState(), terms: [term('English', 'cat', 10, { translation: 'kedi' }), term('English', 'dog', 5)] };
    const b = { ...emptyState(), terms: [term('English', 'cat', 20, { translation: 'pisi' }), term('English', 'bird', 1)] };
    const m = mergeStates(a, b);
    expect(m.terms.find((t) => t.text === 'cat').translation).toBe('pisi');
    expect(m.terms.map((t) => t.text).sort()).toEqual(['bird', 'cat', 'dog']);
  });

  it('lets a later deletion beat an older edit, but a newer edit beat the deletion', () => {
    const a = { ...emptyState(), deletedTerms: { 'English|cat': 50 } };
    const b = { ...emptyState(), terms: [term('English', 'cat', 40), term('English', 'dog', 60)] };
    a.deletedTerms['English|dog'] = 50;
    const m = mergeStates(a, b);
    expect(m.terms.map((t) => t.text)).toEqual(['dog']);
  });

  it('follows progress of the device that opened the book last; counters never shrink', () => {
    const a = { ...emptyState(), books: [book('x', { currentPage: 2, lastOpenedAt: 100, readSeconds: 50 })] };
    const b = { ...emptyState(), books: [book('x', { currentPage: 4, lastOpenedAt: 200, readSeconds: 30, finishedAt: 300 })] };
    const m = mergeStates(a, b).books[0];
    expect(m.currentPage).toBe(4);
    expect(m.readSeconds).toBe(50);
    expect(m.finishedAt).toBe(300);
  });

  it('drops deleted books and their notes', () => {
    const a = { ...emptyState(), deletedBookUids: ['x'] };
    const b = {
      ...emptyState(),
      books: [book('x'), book('y')],
      notes: [{ uid: 'n1', bookUid: 'x', pageIndex: 0, paragraphIndex: 0, text: 'n', updatedAt: 1 }]
    };
    const m = mergeStates(a, b);
    expect(m.books.map((x) => x.uid)).toEqual(['y']);
    expect(m.notes).toEqual([]);
  });

  it('keeps per-device reading rows apart and merges by max', () => {
    const a = { ...emptyState(), readingLog: [{ key: 'd1|A', date: 'd1', seconds: 60, pages: 1 }] };
    const b = {
      ...emptyState(),
      readingLog: [{ key: 'd1|A', date: 'd1', seconds: 90, pages: 1 }, { key: 'd1|B', date: 'd1', seconds: 30, pages: 2 }]
    };
    const m = mergeStates(a, b).readingLog;
    expect(m).toHaveLength(2);
    expect(m.find((r) => r.key === 'd1|A').seconds).toBe(90);
  });

  it('is idempotent and order-independent', () => {
    const a = { ...emptyState(), terms: [term('English', 'cat', 10)], books: [book('x')] };
    const b = { ...emptyState(), terms: [term('English', 'dog', 5)], books: [book('y')] };
    expect(fingerprint(mergeStates(a, b))).toBe(fingerprint(mergeStates(b, a)));
    const once = mergeStates(a, b);
    expect(fingerprint(mergeStates(once, b))).toBe(fingerprint(once));
  });
});

describe('highlights', () => {
  const hl = (uid, updatedAt, over = {}) => ({ uid, bookUid: 'x', pageIndex: 0, paragraphIndex: 0, kind: 'word', quote: 'q', text: '', updatedAt, ...over });

  it('keeps several per paragraph, newest edit wins, deletions stick', () => {
    const a = { ...emptyState(), books: [book('x')], notes: [hl('a', 1), hl('b', 5, { text: 'old' })] };
    const b = { ...emptyState(), books: [book('x')], notes: [hl('b', 9, { text: 'new' }), hl('c', 2)], deletedNotes: ['a'] };
    const m = mergeStates(a, b);
    expect(m.notes.map((n) => n.uid).sort()).toEqual(['b', 'c']);
    expect(m.notes.find((n) => n.uid === 'b').text).toBe('new');
    expect(fingerprint(mergeStates(m, a))).toBe(fingerprint(m));
  });
});

describe('local database round trip', () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
    await ensureSeedData();
  });

  it('exports, then applies terms from another device and reports books that need downloading', async () => {
    const en = (await db.languages.toArray()).find((l) => l.name === 'English');
    await saveTerm(en.id, 'hello', { status: 3, translation: 'merhaba' });

    const remote = {
      ...emptyState(),
      languages: [{ name: 'English', code: 'en', translateTo: 'tr', rightToLeft: false }],
      terms: [term('English', 'world', Date.now() + 1000, { translation: 'dünya' })],
      books: [book('remote-book')]
    };
    const merged = mergeStates(await exportState(), remote);
    const missing = await applyState(merged);

    expect(missing.map((b) => b.uid)).toEqual(['remote-book']);
    const words = (await db.terms.toArray()).map((t) => t.text).sort();
    expect(words).toEqual(['hello', 'world']);
  });

  it('does not resurrect a forgotten term or a deleted book', async () => {
    const en = (await db.languages.toArray()).find((l) => l.name === 'English');
    const row = await saveTerm(en.id, 'cat', { status: 2 });
    const bookId = await db.books.add({ uid: 'b1', title: 'T', languageId: en.id, pageCount: 1, currentPage: 0 });

    const before = await exportState(); // what "Drive" still has
    await forgetTerm(row.id);
    await deleteBook(bookId);

    const merged = mergeStates(await exportState(), before);
    expect(merged.terms).toEqual([]);
    expect(merged.books).toEqual([]);
    await applyState(merged);
    expect(await db.terms.count()).toBe(0);
  });
});
