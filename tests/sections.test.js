import { describe, expect, it } from 'vitest';
import { buildSections, sectionOf } from '../src/lib/sections.js';

describe('buildSections', () => {
  it('groups stored pages by target word count', () => {
    // 250 words/page → 1200/250 ≈ 5 pages per section
    const s = buildSections({ pageCount: 12, wordCount: 3000 });
    expect(s).toEqual([{ start: 0, end: 4 }, { start: 5, end: 9 }, { start: 10, end: 11 }]);
  });

  it('starts a new section at every chapter and covers every page exactly once', () => {
    const book = { pageCount: 20, wordCount: 5000, chapters: [{ page: 0 }, { page: 3 }, { page: 11 }] };
    const s = buildSections(book);
    expect(s.some((x) => x.start === 3)).toBe(true);
    expect(s.some((x) => x.start === 11)).toBe(true);
    const covered = s.flatMap((x) => Array.from({ length: x.end - x.start + 1 }, (_, i) => x.start + i));
    expect(covered).toEqual(Array.from({ length: 20 }, (_, i) => i));
    for (const x of s) expect(chapterCross(book.chapters, x)).toBe(false);
  });

  it('handles missing word counts, tiny books and huge pages', () => {
    expect(buildSections({ pageCount: 1 })).toEqual([{ start: 0, end: 0 }]);
    expect(buildSections({ pageCount: 0 })).toEqual([]);
    expect(buildSections({ pageCount: 3, wordCount: 9000 })).toEqual([{ start: 0, end: 0 }, { start: 1, end: 1 }, { start: 2, end: 2 }]);
  });
});

// A section must never contain a chapter start other than at its first page.
function chapterCross(chapters, sec) {
  return chapters.some((c) => c.page > sec.start && c.page <= sec.end);
}

describe('sectionOf', () => {
  const sections = [{ start: 0, end: 4 }, { start: 5, end: 9 }];
  it('finds and clamps', () => {
    expect(sectionOf(sections, 0)).toBe(0);
    expect(sectionOf(sections, 7)).toBe(1);
    expect(sectionOf(sections, 99)).toBe(1);
    expect(sectionOf(sections, -3)).toBe(0);
  });
});
