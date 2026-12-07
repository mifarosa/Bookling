import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearResumeAnchor,
  db,
  deleteBook,
  addHighlight,
  formatHighlight,
  removeHighlight,
  updateHighlightNote,
  ensureSeedData,
  highlightsForBook,
  setResumeAnchor
} from '../src/lib/db.js';

beforeEach(async () => {
  await db.delete();
  await db.open();
  await ensureSeedData();
});

async function makeBook() {
  const language = await db.languages.toArray().then((l) => l[0]);
  const bookId = await db.books.add({
    title: 'Test Book',
    author: '',
    languageId: language.id,
    pageCount: 2,
    wordCount: 10,
    currentPage: 0,
    resumeAnchor: null,
    chapters: [],
    createdAt: Date.now(),
    lastOpenedAt: Date.now()
  });
  await db.pages.bulkAdd([
    { bookId, index: 0, paragraphs: ['Hello world.'] },
    { bookId, index: 1, paragraphs: ['Bye now.'] }
  ]);
  return bookId;
}

describe('resume anchor', () => {
  it('sets and clears the reader bookmark on a book', async () => {
    const bookId = await makeBook();
    await setResumeAnchor(bookId, 1, 3);
    expect((await db.books.get(bookId)).resumeAnchor).toEqual({ page: 1, paragraph: 3 });

    await clearResumeAnchor(bookId);
    expect((await db.books.get(bookId)).resumeAnchor).toBeNull();
  });
});

describe('highlights', () => {
  const at = (kind, quote, extra = {}) => ({ pageIndex: 0, paragraphIndex: 0, kind, quote, ...extra });

  it('keeps several highlights in one paragraph and does not duplicate the same quote', async () => {
    const bookId = await makeBook();
    const a = await addHighlight(bookId, at('word', 'ancient'));
    await addHighlight(bookId, at('text', 'An ancient tale.', { note: 'love it' }));
    expect((await addHighlight(bookId, at('word', 'ancient'))).id).toBe(a.id);
    const all = await highlightsForBook(bookId);
    expect(all).toHaveLength(2);
    expect(all.every((h) => h.uid)).toBe(true);
  });

  it('adds or edits a note on a highlight', async () => {
    const bookId = await makeBook();
    const h = await addHighlight(bookId, at('paragraph', 'Hello world.'));
    expect((await updateHighlightNote(h.id, '  nice  ')).text).toBe('nice');
  });

  it('removes a highlight and remembers it for sync', async () => {
    const bookId = await makeBook();
    const h = await addHighlight(bookId, at('word', 'x'));
    await removeHighlight(h.id);
    expect(await highlightsForBook(bookId)).toEqual([]);
    expect(Object.keys((await db.settings.get('deletedNotes')).value)).toEqual([h.uid]);
  });

  it('removes highlights when the book is deleted', async () => {
    const bookId = await makeBook();
    await addHighlight(bookId, at('word', 'x'));
    await deleteBook(bookId);
    expect(await highlightsForBook(bookId)).toEqual([]);
    expect(await db.books.get(bookId)).toBeUndefined();
  });

  it('formats a highlight for sharing', () => {
    expect(formatHighlight({ quote: 'Call me Ishmael.', text: 'great opening' }, { title: 'Moby-Dick', author: 'Melville' })).toBe(
      '“Call me Ishmael.”\n\ngreat opening\n\n— Moby-Dick — Melville'
    );
  });
});
