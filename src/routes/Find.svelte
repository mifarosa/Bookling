<script>
  import { bookSources } from '../lib/sources.js';

  let query = $state('');
  const sources = $derived(bookSources(query));
</script>

{#snippet list(items)}
  <ul>
    {#each items as s}
      <li><a href={s.url} target="_blank" rel="noopener">{s.name}</a> <span class="muted small">— {s.note}</span></li>
    {/each}
  </ul>
{/snippet}

<div class="page">
  <h1>Kitap bul</h1>
  <p class="hint">
    Aradığın kitabı yaz; bağlantılar o sitelerin kendi aramasını açar. EPUB'u indirince <a href="#/import">Kitap ekle</a> ile
    Bookling'e al.
  </p>
  <input bind:value={query} type="search" placeholder="Kitap ya da yazar adı" aria-label="Kitap ya da yazar adı" />

  <section class="card">
    <h2>Ücretsiz · İngilizce</h2>
    {@render list(sources.freeEn)}
  </section>

  <section class="card">
    <h2>Ücretsiz · Türkçe</h2>
    {@render list(sources.freeTr)}
  </section>

  <section class="card">
    <h2>Satın al</h2>
    {@render list(sources.paid)}
    <p class="hint">
      Korumasız (DRM'siz) EPUB'lar Bookling'de açılır. Kindle, Kobo ve çoğu Google Play kitabı kopya korumalıdır; bunlar
      açılmaz. Emin değilsen mağazadaki "DRM-free" ibaresine bak.
    </p>
  </section>
</div>

<style>
  input[type='search'] {
    width: 100%;
    margin: 0.5rem 0 1rem;
  }
  .card {
    margin-bottom: 1rem;
    display: grid;
    gap: 0.5rem;
  }
  h2 {
    margin: 0;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 0.4rem;
  }
  .small {
    font-size: 0.85rem;
  }
</style>
