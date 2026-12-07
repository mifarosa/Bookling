<script>
  import { liveQuery } from 'dexie';
  import { db, deleteBook } from '../lib/db.js';
  import {
    computeStreak,
    dayKey,
    formatDuration,
    formatRemaining,
    getGoalMinutes,
    loadTotals,
    readingPace
  } from '../lib/habits.js';
  import { getReminder, isPastTime } from '../lib/reminder.js';

  // Books another device has but this one is still waiting for (see sync.js).
  const pending = liveQuery(async () => (await db.settings.get('pendingBooks'))?.value ?? []);
  const books = liveQuery(() => db.books.orderBy('lastOpenedAt').reverse().toArray());
  const languages = liveQuery(() => db.languages.toArray());

  // Today's goal ring, streak and per-book time-left estimate. Re-queries when reading rows change.
  const habit = liveQuery(async () => {
    const [goalMin, totals, reminder] = await Promise.all([getGoalMinutes(), loadTotals(), getReminder()]);
    const goalSec = goalMin * 60;
    const today = totals.get(dayKey())?.seconds ?? 0;
    return {
      goalMin,
      today,
      streak: computeStreak(totals, goalSec),
      pace: readingPace(totals),
      nudge: reminder.enabled && isPastTime(reminder.time) && today < goalSec
    };
  });
  const RING = 2 * Math.PI * 26;
  const ringOffset = $derived($habit ? RING * (1 - Math.min(1, $habit.today / ($habit.goalMin * 60))) : RING);
  const goalMet = $derived($habit ? $habit.today >= $habit.goalMin * 60 : false);
  const lastBook = $derived($books?.find((b) => !b.finishedAt) ?? null);

  const langName = (id) => $languages?.find((l) => l.id === id)?.name ?? '';

  let search = $state('');
  const visible = $derived.by(() => {
    const q = search.trim().toLocaleLowerCase();
    const all = $books ?? [];
    return q ? all.filter((b) => `${b.title} ${b.author ?? ''}`.toLocaleLowerCase().includes(q)) : all;
  });

  /** A deterministic cover color per book, so the shelf doesn't look like a flat list. */
  function coverHue(title) {
    let h = 0;
    for (let i = 0; i < title.length; i++) h = (h * 31 + title.charCodeAt(i)) % 360;
    return h;
  }

  async function remove(book, e) {
    e.preventDefault();
    e.stopPropagation();
    if (confirm(`"${book.title}" silinsin mi? Kaydettiğin kelimeler silinmez.`)) await deleteBook(book.id);
  }
</script>

<div class="page">
  <div class="row header">
    <h1>Kitaplık</h1>
    <div class="row">
      <a class="button" href="#/find">🔎 Kitap bul</a>
      <a class="button primary" href="#/import">＋ Kitap ekle</a>
    </div>
  </div>

  {#if $pending?.length}
    <section class="card pending" role="status">
      <strong>📲 Başka cihazdaki {$pending.length === 1 ? 'kitap' : 'kitaplar'} bekleniyor</strong>
      <ul>
        {#each $pending as p (p.uid)}<li>{p.title}{p.author ? ` — ${p.author}` : ''}</li>{/each}
      </ul>
      <p class="muted small">
        Kitap dosyası sunucuda saklanmaz; o kitabın olduğu cihazda Bookling'i açınca buraya gönderilir. Gönderildikten sonra
        bir gün içinde bu cihazda Bookling'i aç.
      </p>
    </section>
  {/if}

  {#if $books && $books.length === 0}
    <div class="card empty-state">
      <span class="emoji" aria-hidden="true">📚</span>
      <h2>Henüz kitabın yok</h2>
      <p class="muted">Bir EPUB veya TXT dosyası ekle ya da bir metin yapıştır; okurken bilmediğin kelimelere dokunup çeviriye bak.</p>
      <div class="row">
        <a class="button primary" href="#/find">🔎 Kitap bul</a>
        <a class="button" href="#/import">Dosyamı ekle</a>
      </div>
    </div>
  {:else if $books}
    {#if $habit}
      <section class="card today" aria-label="Bugünkü okuma hedefi">
        <svg class="ring" viewBox="0 0 60 60" aria-hidden="true">
          <circle cx="30" cy="30" r="26" class="track" />
          <circle cx="30" cy="30" r="26" class="fill" class:met={goalMet} stroke-dasharray={RING} stroke-dashoffset={ringOffset} />
          <text x="30" y="35" text-anchor="middle">{goalMet ? '✓' : Math.floor($habit.today / 60)}</text>
        </svg>
        <div class="today-text">
          <strong>
            {#if goalMet}Bugünün hedefi tamam! 🎉{:else}Bugün {formatDuration($habit.today)} / {$habit.goalMin} dk{/if}
          </strong>
          <span class="muted small">
            {#if $habit.streak > 0}🔥 {$habit.streak} günlük seri{:else}Hedefe ulaşınca serin başlar{/if}
          </span>
          {#if $habit.nudge}<span class="small nudge">Bugün henüz hedefin tamamlanmadı.</span>{/if}
        </div>
        {#if lastBook}
          <a class="button primary" href="#/read/{lastBook.id}">{goalMet ? 'Okumaya devam' : 'Oku'}</a>
        {/if}
      </section>
    {/if}

    {#if $books.length > 5}
      <input
        class="search"
        type="search"
        bind:value={search}
        placeholder="Kitap veya yazar ara…"
        aria-label="Kitaplıkta ara"
      />
    {/if}

    {#if visible.length === 0}
      <p class="muted">“{search}” ile eşleşen kitap yok.</p>
    {/if}

    <ul class="shelf">
      {#each visible as book (book.id)}
        {@const progress = Math.round(((book.currentPage + 1) / book.pageCount) * 100)}
        {@const hue = coverHue(book.title)}
        <li>
          <a class="open" href="#/read/{book.id}" aria-label="{book.title} kitabını aç, %{progress}">
            <div class="cover" style="background: linear-gradient(155deg, hsl({hue} 55% 45%), hsl({hue} 60% 30%))">
              <span class="initial">{book.title.trim().charAt(0).toUpperCase() || '?'}</span>
              <span class="pct">{book.finishedAt ? '✓ Bitti' : `%${progress}`}</span>
            </div>
            <div class="meta">
              <strong>{book.title}</strong>
              {#if book.author}<span class="muted small">{book.author}</span>{/if}
              <span class="muted small">
                {langName(book.languageId)}{book.wordCount ? ` · ${book.wordCount.toLocaleString('tr-TR')} kelime` : ''}
              </span>
              {#if !book.finishedAt && $habit?.pace}
                {@const left = formatRemaining(book.pageCount - book.currentPage - 1, $habit.pace)}
                {#if left}<span class="muted small">Kalan: {left}</span>{/if}
              {/if}
              <span class="bar"><span style="width: {progress}%"></span></span>
            </div>
          </a>
          <button class="remove" onclick={(e) => remove(book, e)} aria-label="“{book.title}” kitabını sil" title="Sil">
            🗑
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .header {
    justify-content: space-between;
    margin-bottom: 0.25rem;
  }
  .pending {
    margin-bottom: 1rem;
    display: grid;
    gap: 0.4rem;
  }
  .pending ul {
    margin: 0;
    padding-inline-start: 1.2rem;
  }
  .pending p {
    margin: 0;
  }
  .today {
    display: flex;
    align-items: center;
    gap: 0.9rem;
    margin-bottom: 1.25rem;
  }
  .today-text {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
  }
  .nudge {
    color: var(--accent);
  }
  .ring {
    width: 3.6rem;
    height: 3.6rem;
    flex: none;
    transform: rotate(-90deg);
  }
  .ring circle {
    fill: none;
    stroke-width: 6;
  }
  .ring .track {
    stroke: var(--border);
  }
  .ring .fill {
    stroke: var(--accent);
    stroke-linecap: round;
    transition: stroke-dashoffset 0.4s ease;
  }
  .ring .fill.met {
    stroke: #2da44e;
  }
  .ring text {
    transform: rotate(90deg);
    transform-origin: 30px 30px;
    font-size: 17px;
    font-weight: 700;
    fill: var(--text);
  }
  .search {
    width: 100%;
    margin-bottom: 1rem;
  }
  .shelf li {
    position: relative;
  }
  .shelf {
    list-style: none;
    padding: 0;
    margin: 0;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 1.1rem 0.9rem;
  }
  .open {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    text-decoration: none;
    color: inherit;
  }
  .cover {
    position: relative;
    aspect-ratio: 2 / 3;
    border-radius: 8px;
    box-shadow: var(--shadow);
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }
  .initial {
    font-family: var(--reader-font);
    font-size: 2.6rem;
    color: rgb(255 255 255 / 0.85);
  }
  .pct {
    position: absolute;
    left: 0.4rem;
    bottom: 0.4rem;
    font-size: 0.72rem;
    font-weight: 600;
    padding: 0.1rem 0.45rem;
    border-radius: 999px;
    background: rgb(0 0 0 / 0.4);
    color: #fff;
  }
  /* Big enough to hit with a thumb, but clear of the cover so it can't be tapped by accident. */
  .remove {
    position: absolute;
    top: 0.3rem;
    right: 0.3rem;
    width: 2.5rem;
    height: 2.5rem;
    padding: 0;
    min-height: 0;
    line-height: 1;
    font-size: 1rem;
    border-radius: 50%;
    border: none;
    background: rgb(0 0 0 / 0.45);
    color: #fff;
    opacity: 0;
    transition: opacity 0.15s ease;
  }
  .shelf li:hover .remove,
  .remove:focus-visible {
    opacity: 1;
  }
  @media (hover: none) {
    .remove {
      opacity: 0.85;
      width: 2.2rem;
      height: 2.2rem;
      font-size: 0.9rem;
    }
  }
  .meta {
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
    min-width: 0;
  }
  .meta strong {
    overflow: hidden;
    text-overflow: ellipsis;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    line-height: 1.25;
  }
  .small {
    font-size: 0.8rem;
  }
  .bar {
    height: 4px;
    background: var(--border);
    border-radius: 2px;
    margin-top: 0.2rem;
    overflow: hidden;
  }
  .bar span {
    display: block;
    height: 100%;
    background: var(--accent);
  }
</style>
