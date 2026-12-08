/**
 * Where to find EPUB books. We don't search them ourselves: each entry is a link that opens that site's
 * own search (or its front page when it has no search URL we can rely on).
 * Only legal sources. Free ones are public-domain or openly licensed; shops are marked by whether their
 * files are DRM-free, because Bookling can't open copy-protected books (Kindle, Kobo, most Google Play).
 */
const enc = encodeURIComponent;

/** `q` is whatever the reader typed (may be empty). */
export function bookSources(q = '') {
  const t = enc(q.trim());
  const search = (withQuery, fallback) => (t ? withQuery : fallback);
  return {
    freeEn: [
      { name: 'Standard Ebooks', note: 'özenle hazırlanmış klasikler, çok temiz EPUB', url: `https://standardebooks.org/ebooks?query=${t}` },
      { name: 'Project Gutenberg', note: 'yetmiş bini aşkın kitap', url: `https://www.gutenberg.org/ebooks/search/?query=${t}` },
      { name: 'Faded Page', note: 'Kanada telif kuralına göre kamu malı kitaplar', url: 'https://www.fadedpage.com/' },
      { name: 'Feedbooks', note: 'kamu malı klasikler, EPUB indirme', url: 'https://www.feedbooks.com/publicdomain' },
      { name: 'ManyBooks', note: 'ücretsiz hesap gerekir; her kitap ücretsiz olmayabilir', url: search(`https://manybooks.net/search-book?search=${t}`, 'https://manybooks.net/') },
      { name: 'Wikisource', note: 'İngilizce kamu malı metinler', url: `https://en.wikisource.org/w/index.php?search=${t}` },
      { name: 'Internet Archive', note: 'çok geniş; bazıları ödünç alınır, DRM\'li olabilir', url: `https://archive.org/search?query=${t}` },
      { name: 'Open Library', note: 'kitap bilgisi ve ödünç alma', url: `https://openlibrary.org/search?q=${t}` }
    ],
    freeTr: [
      { name: 'Vikikaynak', note: 'Türkçe kamu malı metinler', url: `https://tr.wikisource.org/w/index.php?search=${t}` },
      { name: 'Project Gutenberg — Türkçe', note: 'Türkçe dilindeki kitaplar listesi', url: 'https://www.gutenberg.org/browse/languages/tr' },
      { name: 'Internet Archive — Türkçe', note: 'Türkçe kitaplar', url: `https://archive.org/search?query=${t}%20AND%20language%3Atur` }
    ],
    paid: [
      { name: 'Smashwords', note: 'DRM\'siz EPUB, bağımsız yazarlar', url: search(`https://www.smashwords.com/books/search?query=${t}`, 'https://www.smashwords.com/') },
      { name: 'Baen Ebooks', note: 'DRM\'siz bilimkurgu ve fantastik', url: 'https://www.baen.com/' },
      { name: 'Leanpub', note: 'DRM\'siz, çoğunlukla teknik kitaplar', url: search(`https://leanpub.com/bookstore?search=${t}`, 'https://leanpub.com/bookstore') },
      { name: 'Kitapyurdu', note: 'Türkçe e-kitap; DRM\'li olabilir', url: `https://www.kitapyurdu.com/index.php?route=product/search&filter_name=${t}` },
      { name: 'D&R', note: 'Türkçe e-kitap (Kobo); DRM\'li olabilir', url: `https://www.dr.com.tr/search?q=${t}` },
      { name: 'Google Play Kitaplar', note: 'çoğu kitap DRM\'li; ücretsiz klasikler EPUB indirilebilir', url: `https://play.google.com/store/search?q=${t}&c=books` }
    ]
  };
}
