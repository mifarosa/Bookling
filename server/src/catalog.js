// Free-book catalog (Project Gutenberg, public domain). The browser can't talk to these sites directly
// (no CORS headers), so signed-in users go through this server, which also caches searches.
const GUTENDEX = 'https://gutendex.com/books/';
const MAX_EPUB_BYTES = 40 * 1024 * 1024;
const CACHE_MS = 10 * 60_000;

const cache = new Map();

async function fetchWithRetry(url, fetchFn, tries = 2) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetchFn(url, { signal: AbortSignal.timeout(9000), redirect: 'follow', headers: { 'User-Agent': 'Bookling/1.0' } });
      if (res.ok) return res;
      last = new Error(`catalog answered ${res.status}`);
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

/** Trimmed search results: [{ id, title, authors, languages, downloads, cover }] */
export async function searchCatalog(query, lang, fetchFn = fetch, now = Date.now()) {
  const q = String(query ?? '').trim().slice(0, 100);
  if (q.length < 2) return [];
  const params = new URLSearchParams({ search: q });
  if (/^[a-z]{2,3}$/i.test(lang ?? '')) params.set('languages', lang.toLowerCase());
  const key = params.toString();
  const hit = cache.get(key);
  if (hit && hit.at > now - CACHE_MS) return hit.rows;

  const data = await (await fetchWithRetry(`${GUTENDEX}?${key}`, fetchFn)).json();
  const rows = (data.results ?? [])
    .filter((b) => b.formats?.['application/epub+zip'])
    .slice(0, 24)
    .map((b) => ({
      id: b.id,
      title: b.title,
      authors: (b.authors ?? []).map((a) => a.name),
      languages: b.languages ?? [],
      downloads: b.download_count ?? 0,
      cover: b.formats?.['image/jpeg'] ?? ''
    }));
  if (cache.size > 200) cache.clear();
  cache.set(key, { at: now, rows });
  return rows;
}

/** The book's EPUB bytes. */
export async function fetchEpub(id, fetchFn = fetch) {
  if (!/^\d{1,8}$/.test(String(id))) throw new Error('bad id');
  const res = await fetchWithRetry(`https://www.gutenberg.org/ebooks/${id}.epub3.images`, fetchFn, 2);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_EPUB_BYTES) throw new Error('too large');
  return buf;
}
