import { apiFetch, isLoggedIn } from './account.js';

/**
 * Finding books. Free public-domain books can be searched and added in one tap through your Bookling
 * server (see /server). For everything else we just link out to the right shops and libraries.
 */

export const catalogAvailable = isLoggedIn;

export async function searchCatalog(query, lang) {
  const params = new URLSearchParams({ q: query });
  if (lang) params.set('lang', lang);
  return (await (await apiFetch(`/catalog/search?${params}`)).json()).results;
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
