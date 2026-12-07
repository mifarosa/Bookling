<script>
  import { onMount } from 'svelte';
  import { db } from '../lib/db.js';
  import { parseFile, saveBook } from '../lib/importers/index.js';
  import { DEFAULT_WORDS_PER_PAGE } from '../lib/paginate.js';
  import { catalogAvailable, fetchCatalogBook, otherSources, searchCatalog } from '../lib/catalog.js';
  import { navigate } from '../lib/router.svelte.js';
  import { syncSoon } from '../lib/sync.js';

  let query = $state('');
  let searched = $state(''); // the query the shown results belong to
  let results = $state(null);
  let signedIn = $state(false);
  let languages = $state([]);
  let busy = $state(false);
  let adding = $state(null); // id of the book being added
  let error = $state('');

  const sources = $derived(otherSources(searched || query || ''));

  onMount(async () => {
    signedIn = await catalogAvailable();
    languages = await db.languages.orderBy('name').toArray();
  });

  async function search(e) {
    e.preventDefault();
    const q = query.trim();
    if (q.length < 2) return;
    searched = q;
    error = '';
    busy = true;
    results = null;
    try {
      results = await searchCatalog(q);
    } catch (err) {
      error = err.message || String(err);
    } finally {
      busy = false;
    }
  }

  /** The reader's language matching the book's, falling back to the first one. */
  function languageFor(book) {
    return languages.find((l) => book.languages.includes(l.code?.split('-')[0])) ?? languages[0];
  }

  async function add(book) {
    const language = languageFor(book);
    if (!language) {
      error = "Önce Ayarlar'dan bir dil ekle.";
      return;
    }
    adding = book.id;
    error = '';
    try {
      const file = await fetchCatalogBook(book);
      const parsed = await parseFile(file);
      const id = await saveBook(parsed, language, DEFAULT_WORDS_PER_PAGE, { learning: language.code !== 'tr', source: { type: 'gutenberg', id: book.id } });
      syncSoon();
      navigate(`/read/${id}`);
    } catch (err) {
      error = err.message || String(err);
    } finally {
      adding = null;
    }
  }
</script>

<div class="page">
  <h1>Kitap bul</h1>
  <form class="search row" onsubmit={search}>
    <input bind:value={query} type="search" placeholder="Kitap ya da yazar adı" aria-label="Kitap ara" />
    <button class="primary" type="submit" disabled={busy || query.trim().length < 2}>{busy ? 'Aranıyor…' : 'Ara'}</button>
  </form>

  {#if error}<p class="error" role="alert">{error}</p>{/if}

  {#if searched}
    <section class="card">
      <h2>Ücretsiz kitaplar</h2>
      {#if busy}
        <p class="muted" role="status">Aranıyor…</p>
      {:else if results?.length}
        <ul class="results">
          {#each results as b (b.id)}
            <li>
              {#if b.cover}<img src={b.cover} alt="" loading="lazy" />{:else}<span class="no-cover" aria-hidden="true">📕</span>{/if}
              <div class="info">
                <strong>{b.title}</strong>
                <span class="muted small">{b.authors.join(', ') || 'Bilinmeyen yazar'} · {b.languages.join(', ').toUpperCase()}</span>
              </div>
              {#if signedIn}
                <button class="primary" onclick={() => add(b)} disabled={adding !== null}>
                  {adding === b.id ? 'Ekleniyor…' : 'Kitaplığa ekle'}
                </button>
              {:else}
                <a class="button" href={`https://www.gutenberg.org/ebooks/${b.id}`} target="_blank" rel="noopener">Aç ↗</a>
              {/if}
            </li>
          {/each}
        </ul>
        {#if !signedIn}
          <p class="hint">
            EPUB'u açılan sayfadan indirip <a href="#/import">Kitap ekle</a> ile ekleyebilirsin. Tek dokunuşla eklemek için
            <a href="#/settings">Ayarlar</a>'dan sunucuna giriş yap.
          </p>
        {/if}
      {:else if results}
        <p class="muted">“{searched}” için ücretsiz bir kitap bulunamadı. Aşağıdaki sitelerde aramayı dene.</p>
      {:else if !error}
        <p class="muted">Sonuç alınamadı. Aşağıdaki sitelerde aramayı dene.</p>
      {/if}
    </section>
  {/if}

  <section class="card links">
    <h2>{searched ? `“${searched}” için başka yerlerde ara` : 'Başka yerlerde ara'}</h2>
    <h3>Ücretsiz</h3>
    <ul>
      {#each sources.free as s}
        <li><a href={s.url} target="_blank" rel="noopener">{s.name}</a> <span class="muted small">— {s.note}</span></li>
      {/each}
    </ul>
    <h3>Satın al</h3>
    <ul>
      {#each sources.paid as s}
        <li><a href={s.url} target="_blank" rel="noopener sponsored">{s.name}</a> <span class="muted small">— {s.note}</span></li>
      {/each}
    </ul>
    <p class="hint">Satın aldığın EPUB dosyasını <a href="#/import">Kitap ekle</a> ile Bookling'e alabilirsin. DRM korumalı dosyalar açılmaz.</p>
  </section>
</div>

<style>
  .search {
    margin-bottom: 1rem;
  }
  .search input {
    flex: 1;
    min-width: 0;
  }
  .card {
    margin-bottom: 1rem;
    display: grid;
    gap: 0.5rem;
  }
  h2,
  h3 {
    margin: 0;
  }
  h3 {
    font-size: 0.95rem;
    color: var(--muted);
    margin-top: 0.5rem;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 0.4rem;
  }
  .results li {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.4rem 0;
    border-bottom: 1px solid var(--border);
  }
  .results img,
  .no-cover {
    width: 40px;
    height: 58px;
    object-fit: cover;
    border-radius: 4px;
    flex: none;
    display: grid;
    place-items: center;
    background: var(--bg);
  }
  .info {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
  }
  .info strong {
    overflow-wrap: anywhere;
  }
  .small {
    font-size: 0.85rem;
  }
</style>
