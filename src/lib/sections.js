/**
 * The reader lays text out in screen-sized pages at read time (CSS columns), so a book is stored in
 * ~250-word chunks but displayed in "sections": a few consecutive chunks flowed together. A new
 * chapter always starts a new section, so only chapter ends (and section ends) leave a short page.
 *
 * @param {{pageCount:number, wordCount?:number, chapters?:Array<{page:number}>}} book
 * @returns {Array<{start:number, end:number}>} inclusive ranges of stored page indexes
 */
export function buildSections(book, targetWords = 1200) {
  const { pageCount, wordCount = 0, chapters = [] } = book;
  if (!pageCount) return [];
  const avg = wordCount > 0 ? wordCount / pageCount : 250;
  const per = Math.max(1, Math.round(targetWords / avg));

  const starts = new Set([0]);
  for (const c of chapters) if (c.page > 0 && c.page < pageCount) starts.add(c.page);
  const sorted = [...starts].sort((a, b) => a - b);

  const out = [];
  sorted.forEach((s, i) => {
    const limit = (sorted[i + 1] ?? pageCount) - 1;
    for (let a = s; a <= limit; a += per) out.push({ start: a, end: Math.min(a + per - 1, limit) });
  });
  return out;
}

/** Index of the section containing stored page `page` (clamped). */
export function sectionOf(sections, page) {
  const i = sections.findIndex((s) => page >= s.start && page <= s.end);
  if (i >= 0) return i;
  return page < 0 ? 0 : Math.max(0, sections.length - 1);
}
