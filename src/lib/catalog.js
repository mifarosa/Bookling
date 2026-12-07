import { apiFetch, isLoggedIn } from './account.js';

/**
 * Finding books. Free public-domain books can be searched and added in one tap through your Bookling
 * server (see /server). For everything else we just link out to the right shops and libraries.
 */

export const catalogAvailable = isLoggedIn;

const GUTENDEX = 'https://gutendex.com/books/';

function trim(b) {
  return {
    id: b.id,
    title: b.title,
    authors: (b.authors ?? []).map((a) => a.name),
    languages: b.languages ?? [],
    downloads: b.download_count ?? 0,
    cover: b.formats?.['image/jpeg'] ?? ''
  };
}

/** Straight from the public catalog (works without an account, as long as the catalog allows browsers). */
async function searchDirect(query, lang) {
  const params = new URLSearchParams({ search: query });
  if (lang) params.set('languages', lang);
  let res;
  try {
    res = await fetch(`${GUTENDEX}?${params}`);
  } catch {
    throw new Error('Katalog şu an yanıt vermiyor.');
  }
  if (!res.ok) throw new Error('Katalog şu an yanıt vermiyor.');
  return (await res.json()).results.filter((b) => b.formats?.['application/epub+zip']).slice(0, 24).map(trim);
}

/**
 * Searches free books. Signed-in users go through their Bookling server (cached, and the same place the
 * book is added from); if that fails, or without an account, the browser asks the catalog itself.
 */
export async function searchCatalog(query, lang) {
  if (await isLoggedIn()) {
    try {
      const params = new URLSearchParams({ q: query });
      if (lang) params.set('lang', lang);
      return (await (await apiFetch(`/catalog/search?${params}`)).json()).results;
    } catch {
      // Fall through to the direct search below.
    }
  }
  return searchDirect(query, lang);
}

/** Downloads a catalog book as a File the normal importer understands. */
export async function fetchCatalogBook(book) {
  const blob = await (await apiFetch(`/catalog/epub/${book.id}`)).blob();
  const name = `${book.title.replace(/[^\p{L}\p{N} ]+/gu, '').trim().slice(0, 60) || 'kitap'}.epub`;
  return new File([blob], name, { type: 'application/epub+zip' });
}

const enc = encodeURIComponent;

/** Search links for places outside the catalog. `q` is whatever the reader typed. */
export function otherSources(q) {
  const t = enc(q.trim());
  return {
    free: [
      { name: 'Standard Ebooks', note: 'özenle hazırlanmış klasikler', url: `https://standardebooks.org/ebooks?query=${t}` },
      { name: 'Project Gutenberg', note: 'yetmiş bini aşkın kitap', url: `https://www.gutenberg.org/ebooks/search/?query=${t}` },
      { name: 'Vikikaynak', note: 'Türkçe ve diğer diller', url: `https://wikisource.org/w/index.php?search=${t}` },
      { name: 'Internet Archive', note: 'ödünç alınabilir kitaplar da var', url: `https://archive.org/search?query=${t}&sin=` },
      { name: 'Open Library', note: 'kitap bilgisi ve ödünç alma', url: `https://openlibrary.org/search?q=${t}` }
    ],
    paid: [
      { name: 'Kitapyurdu', note: 'Türkçe e-kitap', url: `https://www.kitapyurdu.com/index.php?route=product/search&filter_name=${t}` },
      { name: 'D&R', note: 'Türkçe e-kitap', url: `https://www.dr.com.tr/search?q=${t}` },
      { name: 'Google Play Kitaplar', note: 'EPUB indirebilirsin', url: `https://play.google.com/store/search?q=${t}&c=books` },
      { name: 'Amazon Kindle', note: 'yabancı dilde geniş seçki', url: `https://www.amazon.com/s?k=${t}&i=digital-text` }
    ]
  };
}
