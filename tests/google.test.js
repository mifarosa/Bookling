import { beforeEach, describe, expect, it } from 'vitest';
import { applyState, emptyState, exportState, fingerprint, mergeStates } from '../src/lib/sync.js';
import { decodeBase64Url, findAttachments, header, importKey } from '../src/lib/gmail.js';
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
      notes: [{ bookUid: 'x', pageIndex: 0, paragraphIndex: 0, text: 'n', updatedAt: 1 }]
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

describe('gmail helpers', () => {
  it('finds epub/txt attachments in nested MIME parts and ignores others', () => {
    const payload = {
      headers: [{ name: 'Subject', value: 'Kitap' }],
      parts: [
        { mimeType: 'text/plain', filename: '', body: { size: 3 } },
        {
          mimeType: 'multipart/mixed',
          parts: [
            { filename: 'Emma.EPUB', mimeType: 'application/epub+zip', body: { attachmentId: 'a1', size: 9 } },
            { filename: 'photo.jpg', mimeType: 'image/jpeg', body: { attachmentId: 'a2', size: 1 } },
            { filename: 'notes.txt', mimeType: 'text/plain', body: { attachmentId: 'a3', size: 2 } }
          ]
        }
      ]
    };
    expect(findAttachments(payload).map((a) => a.attachmentId)).toEqual(['a1', 'a3']);
    expect(header(payload, 'subject')).toBe('Kitap');
    expect(importKey('m1', 'Emma.EPUB')).toBe('m1:Emma.EPUB');
  });

  it('decodes base64url with and without padding', () => {
    const bytes = decodeBase64Url('SGVsbG8_-_8'); // "Hello?>\xff" style url-safe chars
    expect(Array.from(decodeBase64Url('SGk'))).toEqual([72, 105]);
    expect(bytes.length).toBeGreaterThan(0);
  });
});
