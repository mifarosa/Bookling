<script>
  import { liveQuery } from 'dexie';
  import { db, STATUS } from '../lib/db.js';
  import { computeStreak, formatDuration, getGoalMinutes, lastDays, loadTotals } from '../lib/habits.js';

  const WEEKDAYS = ['Paz', 'Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt'];

  const habit = liveQuery(async () => {
    const [goalMin, totals] = await Promise.all([getGoalMinutes(), loadTotals()]);
    const days = lastDays(totals, 7).map((d) => {
      const [y, m, dd] = d.date.split('-').map(Number);
      return { ...d, label: WEEKDAYS[new Date(y, m - 1, dd).getDay()] };
    });
    const books = await db.books.toArray();
    const weekAgo = Date.now() - 7 * 24 * 3600 * 1000;
    return {
      goalMin,
      days,
      streak: computeStreak(totals, goalMin * 60),
      seconds: days.reduce((s, d) => s + d.seconds, 0),
      pages: days.reduce((s, d) => s + d.pages, 0),
      daysRead: days.filter((d) => d.seconds >= 60).length,
      finished: books.filter((b) => b.finishedAt && b.finishedAt >= weekAgo).length
    };
  });

  const stats = liveQuery(async () => {
    const [languages, terms, books] = await Promise.all([
      db.languages.orderBy('name').toArray(),
      db.terms.toArray(),
      db.books.toArray()
    ]);
    const weekAgo = Date.now() - 7 * 24 * 3600 * 1000;
    return languages
      .map((l) => {
        const own = terms.filter((t) => t.languageId === l.id);
        const known = own.filter((t) => t.status === STATUS.WELL_KNOWN || t.status === 5).length;
        const learning = own.filter((t) => t.status >= 1 && t.status <= 4).length;
        const knownThisWeek = own.filter(
          (t) => (t.status === STATUS.WELL_KNOWN || t.status === 5) && t.updatedAt >= weekAgo
        ).length;
        const langBooks = books.filter((b) => b.languageId === l.id);
        const byStatus = [1, 2, 3, 4, 5].map((s) => own.filter((t) => t.status === s).length);
        return { language: l, known, learning, knownThisWeek, byStatus, books: langBooks.length };
      })
      .filter((s) => s.known || s.learning || s.books);
  });
</script>

<div class="page">
  <h1>İstatistik</h1>
  {#if $habit}
    {@const maxSec = Math.max($habit.goalMin * 60, ...$habit.days.map((d) => d.seconds))}
    <section class="card week">
      <h2>Bu hafta</h2>
      <div class="week-summary">
        <div><strong>{formatDuration($habit.seconds)}</strong><span>okuma</span></div>
        <div><strong>{$habit.daysRead}/7</strong><span>gün okundu</span></div>
        <div><strong>{$habit.pages}</strong><span>sayfa</span></div>
        <div><strong>🔥 {$habit.streak}</strong><span>gün seri</span></div>
      </div>
      <div class="days" role="img" aria-label="Son 7 günün okuma süresi">
        <div class="goal-line" style="bottom: {($habit.goalMin * 60 / maxSec) * 100}%"></div>
        {#each $habit.days as d}
          <div class="day">
            <span class="col" class:met={d.seconds >= $habit.goalMin * 60} style="height: {(d.seconds / maxSec) * 100}%" title="{formatDuration(d.seconds)}"></span>
            <small>{d.label}</small>
          </div>
        {/each}
      </div>
      <p class="hint">Çizgi günlük hedefin ({$habit.goalMin} dk). Hedefi Ayarlar'dan değiştirebilirsin.</p>
      {#if $habit.finished}<p class="hint">Bu hafta {$habit.finished} kitap bitirdin 🎉</p>{/if}
    </section>
  {/if}

  {#if $stats && $stats.length === 0}
    <div class="card empty-state">
      <span class="emoji" aria-hidden="true">📊</span>
      <h2>Henüz veri yok</h2>
      <p class="muted">Bir şeyler oku ve kelimeleri işaretle; ilerlemen burada görünecek.</p>
      <a class="button primary" href="#/">Kitaplığa git</a>
    </div>
  {/if}
  <div class="grid">
    {#each $stats ?? [] as s (s.language.id)}
      {@const max = Math.max(1, ...s.byStatus)}
      <section class="card">
        <h2>{s.language.name}</h2>
        <div class="big">{s.known.toLocaleString()}</div>
        <div class="muted">bilinen kelime</div>
        <dl>
          <dt>Öğreniliyor</dt><dd>{s.learning}</dd>
          <dt>Bu hafta bilinen</dt><dd>+{s.knownThisWeek}</dd>
          <dt>Kitap</dt><dd>{s.books}</dd>
        </dl>
        <div class="bars" aria-label="Öğrenme aşamasına göre kelime sayısı">
          {#each s.byStatus as n, i}
            <div class="bar">
              <span data-s={i + 1} style="height: {(n / max) * 100}%"></span>
              <small>{n}</small>
              <small class="stage">{i + 1}</small>
            </div>
          {/each}
        </div>
        <p class="hint legend">Altındaki sayılar öğrenme aşamasıdır: 1 = yeni, 5 = neredeyse öğrenildi.</p>
      </section>
    {/each}
  </div>
</div>

<style>
  .week {
    margin-bottom: 1rem;
    display: grid;
    gap: 0.9rem;
  }
  .week h2,
  .week p {
    margin: 0;
  }
  .week-summary {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(5.5rem, 1fr));
    gap: 0.75rem;
  }
  .week-summary div {
    display: grid;
  }
  .week-summary strong {
    font-size: 1.3rem;
    color: var(--accent);
  }
  .week-summary span {
    font-size: 0.8rem;
    color: var(--muted);
  }
  .days {
    position: relative;
    display: flex;
    gap: 0.5rem;
    height: 110px;
    align-items: stretch;
    padding-bottom: 1.2rem;
  }
  .day {
    flex: 1;
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    align-items: center;
    gap: 0.2rem;
    position: relative;
  }
  .col {
    width: 100%;
    min-height: 3px;
    border-radius: 4px 4px 0 0;
    background: color-mix(in srgb, var(--accent) 45%, var(--border));
  }
  .col.met {
    background: var(--accent);
  }
  .goal-line {
    position: absolute;
    left: 0;
    right: 0;
    margin-bottom: 1.2rem;
    border-top: 1px dashed var(--muted);
    opacity: 0.6;
    pointer-events: none;
  }
  .day small {
    position: absolute;
    bottom: -1.2rem;
  }
  .grid {
    display: grid;
    gap: 1rem;
    grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  }
  h2 {
    margin: 0 0 0.5rem;
  }
  .big {
    font-size: 2.4rem;
    font-weight: 700;
    color: var(--accent);
    line-height: 1;
  }
  dl {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 0.2rem 1rem;
    margin: 1rem 0;
  }
  dt {
    color: var(--muted);
  }
  dd {
    margin: 0;
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .bars {
    display: flex;
    gap: 0.4rem;
    height: 70px;
    align-items: flex-end;
  }
  .bar {
    flex: 1;
    height: 100%;
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    align-items: center;
  }
  .bar span {
    width: 100%;
    min-height: 2px;
    border-radius: 3px 3px 0 0;
  }
  .bar span[data-s='1'] { background: var(--st-1); }
  .bar span[data-s='2'] { background: var(--st-2); }
  .bar span[data-s='3'] { background: var(--st-3); }
  .bar span[data-s='4'] { background: var(--st-4); }
  .bar span[data-s='5'] { background: var(--st-5); }
  small {
    color: var(--muted);
    font-size: 0.75rem;
  }
  .bars {
    height: 90px;
  }
  .bar span {
    margin-top: 0.1rem;
  }
  .stage {
    font-weight: 600;
  }
  .legend {
    margin: 0.5rem 0 0;
  }
</style>
