<script>
  import { onDestroy, onMount, tick } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import {
    db,
    addHighlight,
    forgetTerm,
    formatHighlight,
    highlightsForBook,
    loadTermMap,
    normalizeTerm,
    removeHighlight,
    saveTerm,
    updateHighlightNote,
    setResumeAnchor,
    clearResumeAnchor,
    STATUS
  } from '../lib/db.js';
  import { tokenize } from '../lib/tokenize.js';
  import { buildSections, sectionOf } from '../lib/sections.js';
  import { createReadingTimer, formatDuration } from '../lib/habits.js';
  import { reportDoneIfMet } from '../lib/reminder.js';
  import { syncSoon } from '../lib/sync.js';
  import { navigate } from '../lib/router.svelte.js';
  import TermPanel from '../components/TermPanel.svelte';
  import SelectionPanel from '../components/SelectionPanel.svelte';
  import Sheet from '../components/Sheet.svelte';

  let { bookId } = $props();

  const SANS_STACK = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
  const LINE_HEIGHT = { tight: 1.55, normal: 1.7, airy: 1.95 };
  const SIDE_PADDING = 20; // px kept free on each side of the text on narrow screens
  const MAX_LINE_EM = 36; // keeps lines near 60-70 characters on wide screens

  let book = $state(null);
  let language = $state(null);
  let error = $state('');
  let fontSize = $state(1.2);
  let fontFamily = $state('serif'); // 'serif' | 'sans'
  let readingTheme = $state('light'); // 'light' | 'sepia' | 'dark'
  let lineSpacing = $state('normal'); // 'tight' | 'normal' | 'airy'

  // Pagination: stored chunks are grouped into sections, a section is flowed into CSS columns, and
  // each column is exactly one screen. `sub` is the screen shown, `subCount` how many there are.
  let sections = $state([]);
  let secIndex = $state(0);
  let sectionPages = $state([]); // [{ index, paragraphs }] for the current section
  let sub = $state(0);
  let subCount = $state(1);
  let step = $state(0); // px between the starts of two screens
  let col = $state({ w: 0, h: 0, pad: 0, gap: 0 }); // column box, set by layout() and applied through the style attribute
  let shiftY = $state(0); // lifts the text above the bottom panel so the tapped word stays visible
  let pageIndex = $state(0); // stored chunk holding the first visible paragraph (library / sync position)
  let viewportEl;
  let pagesEl;
  let resizeObserver;
  let loading = false;
  let touch = null;

  let selected = $state(null); // { word, key }
  let phraseSelection = $state(''); // the text shown in SelectionPanel, once the user taps "Çevir"
  let selFab = $state(null); // { text, x, y, bottom } — floating "Çevir" button for an active text selection
  let selectionTimer;
  // What the action bar is about: { pi, bi, kind: 'word' | 'text' | 'paragraph', quote? } (quote only for word/text)
  let focused = $state(null);
  let toast = $state('');
  let toastTimer;
  let noteEditing = $state(false);
  let noteDraft = $state('');
  let showToc = $state(false);
  let showNotes = $state(false);
  let showAppearance = $state(false);
  let finished = $state(null); // { seconds, learned, words } once the last page is done
  let timer = null;
  const terms = new SvelteMap();
  let highlights = $state([]);

  const code = $derived(language?.code || undefined);
  const rtl = $derived(!!language?.rightToLeft);
  const sign = $derived(rtl ? 1 : -1);

  function makeBlock(pi, bi, p) {
    const base = { pi, bi, id: `p${pi}-${bi}` };
    if (p && typeof p === 'object' && p.image) return { ...base, kind: 'image', src: p.src, alt: p.alt };
    const heading = typeof p === 'string' && p.startsWith('# ');
    const text = heading ? p.slice(2) : p;
    return {
      ...base,
      kind: heading ? 'heading' : 'text',
      tokens: tokenize(text, code).map((t) => (t.isWord ? { ...t, key: normalizeTerm(t.text, code) } : t))
    };
  }

  const blocks = $derived(sectionPages.flatMap((pg) => pg.paragraphs.map((p, bi) => makeBlock(pg.index, bi, p))));
  const hlParas = $derived(new Set(highlights.map((h) => `${h.pageIndex}:${h.paragraphIndex}`)));
  // Liked single words get an underline in the text itself.
  const likedWords = $derived(
    new Set(highlights.filter((h) => h.kind === 'word').map((h) => `${h.pageIndex}:${h.paragraphIndex}:${h.quote.toLowerCase()}`))
  );
  // Books default to language-learning mode; a book can switch it off and just be read.
  const learning = $derived(book?.learning !== false);
  const readingLanguage = $derived(language ? { ...language, translateTo: book?.translateTo || language.translateTo } : language);

  const isLast = $derived(sections.length > 0 && secIndex >= sections.length - 1 && sub >= subCount - 1);
  const isFirst = $derived(secIndex === 0 && sub === 0);
  const progressPct = $derived.by(() => {
    const sec = sections[secIndex];
    if (!book || !sec) return 0;
    const done = sec.start + (sec.end - sec.start + 1) * ((sub + 1) / subCount);
    return Math.min(100, Math.round((done / book.pageCount) * 100));
  });
  const chapters = $derived(book?.chapters?.length > 1 ? book.chapters : []);
  const currentChapterTitle = $derived(
    chapters.length ? [...chapters].reverse().find((c) => c.page <= pageIndex)?.title : ''
  );

  onMount(async () => {
    try {
      book = await db.books.get(bookId);
      if (!book) throw new Error('Kitap bulunamadı.');
      language = await db.languages.get(book.languageId);
      for (const [k, v] of await loadTermMap(book.languageId)) terms.set(k, v);
      highlights = await highlightsForBook(bookId);

      const [fs, ff, rt, ls] = await Promise.all([
        db.settings.get('fontSize'),
        db.settings.get('readerFont'),
        db.settings.get('readingTheme'),
        db.settings.get('lineSpacing')
      ]);
      if (ls && LINE_HEIGHT[ls.value]) lineSpacing = ls.value;
      if (fs) fontSize = fs.value;
      if (ff) fontFamily = ff.value;
      if (rt) readingTheme = rt.value;

      sections = buildSections(book);
      timer = createReadingTimer(bookId, { onFlush: reportDoneIfMet });
      timer.start();

      await tick(); // the reader markup (and its bound elements) exists once `book` is set
      resizeObserver = new ResizeObserver(() => {
        if (blocks.length) relayout();
      });
      resizeObserver.observe(viewportEl);

      const page = book.currentPage ?? 0;
      const va = book.viewAnchor?.page === page ? book.viewAnchor : null;
      const ra = book.resumeAnchor?.page === page ? book.resumeAnchor : null;
      await openAt(page, (va ?? ra)?.paragraph, va ? { sub: va.sub, count: va.count } : undefined);
      document.fonts?.ready?.then(() => relayout());
    } catch (e) {
      error = e.message || String(e);
    }
  });

  onDestroy(() => {
    timer?.stop();
    resizeObserver?.disconnect();
    clearTimeout(selectionTimer);
    clearTimeout(toastTimer);
  });

  // ---- layout -------------------------------------------------------------------------------

  /** Sizes the column box to the viewport so that one column == one screen, and counts the screens.
   *  The sizes go through `col` into the element's style attribute: Svelte rewrites that whole
   *  attribute on every update, so setting element.style by hand would be wiped. */
  async function layout() {
    if (!viewportEl || !pagesEl) return;
    const V = viewportEl.clientWidth;
    const fontPx = parseFloat(getComputedStyle(pagesEl).fontSize) || 18;
    const W = Math.max(120, Math.min(V - SIDE_PADDING * 2, fontPx * MAX_LINE_EM));
    const pad = (V - W) / 2;
    col = { w: W, h: Math.max(80, viewportEl.clientHeight - 32), pad, gap: pad * 2 };
    step = V;
    await tick();
    subCount = Math.max(1, Math.round((pagesEl.scrollWidth + col.gap) / V));
  }

  function offsetX(rect, base) {
    return rtl ? base.right - rect.right : rect.left - base.left;
  }

  /** The screen on which element `el` starts. */
  function screenOf(el) {
    const rect = el.getClientRects()[0];
    if (!rect) return 0;
    const x = offsetX(rect, pagesEl.getBoundingClientRect());
    return Math.max(0, Math.min(subCount - 1, Math.floor((x + 2) / step)));
  }

  /** First paragraph with any part on the current screen: { pi, bi } (stored chunk, paragraph index). */
  function firstVisible() {
    if (!pagesEl) return null;
    const base = pagesEl.getBoundingClientRect();
    for (const el of pagesEl.querySelectorAll('[data-pi]')) {
      for (const r of el.getClientRects()) {
        const x = offsetX(r, base);
        if (x >= sub * step - 2 && x < (sub + 1) * step - 2) {
          return { pi: Number(el.dataset.pi), bi: Number(el.dataset.bi) };
        }
      }
    }
    return null;
  }

  /** First paragraph that begins on the current screen; used as the anchor across a re-flow so the
   *  reader never drifts back to where a continuing paragraph started. */
  function firstStarting() {
    if (!pagesEl) return null;
    const base = pagesEl.getBoundingClientRect();
    for (const el of pagesEl.querySelectorAll('[data-pi]')) {
      const r = el.getClientRects()[0];
      if (!r) continue;
      const x = offsetX(r, base);
      if (x >= sub * step - 2 && x < (sub + 1) * step - 2) {
        return { pi: Number(el.dataset.pi), bi: Number(el.dataset.bi) };
      }
    }
    return firstVisible();
  }

  const blockEl = (a) => pagesEl?.querySelector(`#p${a.pi}-${a.bi}`);

  /** Resize / rotation / late font load. Does nothing unless the layout really changed, so repeated
   *  notifications (e.g. a phone's address bar sliding away) can never move the reader. */
  async function relayout() {
    if (!pagesEl || !blocks.length) return;
    captureAnchor();
    await applyReflow({ onlyIfChanged: true });
  }

  // ---- position ------------------------------------------------------------------------------

  function syncPosition() {
    const first = firstVisible();
    if (!first) return;
    if (first.pi === pageIndex + 1) timer?.pageTurned(); // natural forward progress, for the pace estimate
    pageIndex = first.pi;
    db.books.update(bookId, {
      currentPage: first.pi,
      // paragraph = how to find the spot again if the layout changed; sub/count = exact screen if it didn't
      viewAnchor: { page: first.pi, paragraph: first.bi, sub, count: subCount },
      lastOpenedAt: Date.now()
    });
  }

  function closeOverlays() {
    selected = null;
    phraseSelection = '';
    selFab = null;
    focused = null;
    shiftY = 0;
  }

  async function loadSection(idx, target) {
    if (loading) return;
    loading = true;
    try {
      const sec = sections[idx];
      const rows = await db.pages
        .where('[bookId+index]')
        .between([bookId, sec.start], [bookId, sec.end], true, true)
        .toArray();
      sectionPages = rows.map((r) => ({ index: r.index, paragraphs: r.paragraphs }));
      secIndex = idx;
      closeOverlays();
      await tick();
      await layout();
      if (target === 'end') sub = subCount - 1;
      else if (target?.count === subCount && target.sub != null && target.sub < subCount) sub = target.sub;
      else if (target) {
        const sel = target.paragraph != null ? `#p${target.page}-${target.paragraph}` : `[data-pi="${target.page}"]`;
        const el = pagesEl.querySelector(sel) ?? pagesEl.querySelector(`[data-pi="${target.page}"]`);
        sub = el ? screenOf(el) : 0;
      } else sub = 0;
      markNav();
      syncPosition();
    } finally {
      loading = false;
    }
  }

  /** Jumps to a stored chunk (and optionally a paragraph in it). */
  async function openAt(page, paragraph, exact) {
    const p = Math.max(0, Math.min(page, book.pageCount - 1));
    const idx = sectionOf(sections, p);
    if (idx === secIndex && sectionPages.length) {
      const sel = paragraph != null ? `#p${p}-${paragraph}` : `[data-pi="${p}"]`;
      const el = pagesEl.querySelector(sel) ?? pagesEl.querySelector(`[data-pi="${p}"]`);
      if (el) {
        closeOverlays();
        sub = screenOf(el);
        markNav();
        syncPosition();
        return;
      }
    }
    await loadSection(idx, { page: p, paragraph, ...exact });
  }

  async function nextScreen() {
    if (loading) return;
    if (sub < subCount - 1) {
      closeOverlays();
      sub++;
      markNav();
      syncPosition();
    } else if (secIndex < sections.length - 1) await loadSection(secIndex + 1);
    else await finishBook();
  }

  async function prevScreen() {
    if (loading) return;
    if (sub > 0) {
      closeOverlays();
      sub--;
      markNav();
      syncPosition();
    } else if (secIndex > 0) await loadSection(secIndex - 1, 'end');
  }

  async function finishBook() {
    timer?.pageTurned();
    await timer?.flush();
    const fresh = await db.books.get(bookId);
    await db.books.update(bookId, { finishedAt: Date.now() });
    const learned = await db.terms
      .where('languageId')
      .equals(book.languageId)
      .filter((t) => t.createdAt >= book.createdAt && t.status >= 1 && t.status <= 5)
      .count();
    finished = { seconds: fresh?.readSeconds ?? 0, learned, words: book.wordCount ?? 0 };
  }

  // ---- taps, swipes, selection ---------------------------------------------------------------

  /** True while the user has an actual (non-collapsed) text selection — the tail end of a drag-select,
   *  as opposed to a plain tap, which collapses any prior selection before its click fires. */
  function hasActiveSelection() {
    const sel = window.getSelection();
    return !!(sel && !sel.isCollapsed && sel.toString().trim().length > 0);
  }

  /** Lifts the text so a word whose bottom edge is at `bottom` (unshifted) clears the bottom panel. */
  function clearPanel(bottom) {
    if (window.innerWidth >= 900) {
      shiftY = 0;
      return;
    }
    const panelTop = window.innerHeight * 0.4; // the panel is 60vh tall on phones
    shiftY = bottom > panelTop - 12 ? Math.ceil(bottom - (panelTop - 12)) : 0;
  }

  function select(token, e) {
    e?.stopPropagation();
    if (hasActiveSelection()) return; // this click is the tail of a sentence drag-select, not a tap
    if (!learning) {
      // Not studying this book: a tapped word can be liked / noted / copied, nothing else.
      const para = e?.currentTarget?.closest?.('[data-pi]');
      if (!para) return;
      focused = { pi: Number(para.dataset.pi), bi: Number(para.dataset.bi), kind: 'word', quote: token.text };
      selected = null;
      phraseSelection = '';
      return;
    }
    const rect = e?.currentTarget?.getBoundingClientRect?.();
    phraseSelection = '';
    focused = null;
    selected = { word: token.text, key: token.key };
    if (rect) clearPanel(rect.bottom + shiftY);
  }

  function onViewportClick(e) {
    if (hasActiveSelection() || e.target.closest('.para-bar')) return;
    const r = viewportEl.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width;
    const edge = 0.22;
    if (x < edge) (rtl ? nextScreen() : prevScreen());
    else if (x > 1 - edge) (rtl ? prevScreen() : nextScreen());
    else {
      const el = e.target.closest('[data-pi]');
      if (!el) return;
      const pi = Number(el.dataset.pi);
      const bi = Number(el.dataset.bi);
      selected = null;
      phraseSelection = '';
      shiftY = 0;
      const same = focused?.kind === 'paragraph' && focused.pi === pi && focused.bi === bi;
      focused = same ? null : { pi, bi, kind: 'paragraph' };
    }
  }

  function onTouchStart(e) {
    touch = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
  }

  function onTouchEnd(e) {
    if (!touch) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - touch.x;
    const dy = t.clientY - touch.y;
    touch = null;
    if (hasActiveSelection() || Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    if (dx < 0) (rtl ? prevScreen() : nextScreen());
    else rtl ? nextScreen() : prevScreen();
  }

  /** Debounced selectionchange handler: shows a floating "Çevir" button near a sentence/phrase
   *  selected inside the reading text, without reacting to every intermediate drag position. */
  function onSelectionChange() {
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !pagesEl) {
        selFab = null;
        return;
      }
      const text = sel.toString().trim();
      if (!text || !pagesEl.contains(sel.anchorNode) || !pagesEl.contains(sel.focusNode)) {
        selFab = null;
        return;
      }
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        selFab = null;
        return;
      }
      const para = (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement)?.closest?.('[data-pi]');
      selFab = {
        pi: para ? Number(para.dataset.pi) : null,
        bi: para ? Number(para.dataset.bi) : null,
        text,
        x: Math.min(Math.max(rect.left + rect.width / 2, 70), window.innerWidth - 70),
        y: Math.max(rect.top - 44, 8),
        bottom: rect.bottom + shiftY
      };
    }, 150);
  }

  function openSelectionTranslate() {
    if (!selFab) return;
    phraseSelection = selFab.text;
    clearPanel(selFab.bottom);
    selected = null;
    selFab = null;
    window.getSelection()?.removeAllRanges();
  }

  /** "Kaydet" on a selection: the sentence/phrase goes straight to the book's log. */
  async function saveSelection() {
    if (!selFab || selFab.pi == null) return;
    const { pi, bi, text } = selFab;
    selFab = null;
    window.getSelection()?.removeAllRanges();
    selected = null;
    phraseSelection = '';
    focused = { pi, bi, kind: 'text', quote: text };
    await like();
  }

  async function save(fields) {
    const row = await saveTerm(language.id, selected.key, fields);
    terms.set(selected.key, row);
  }

  async function forget() {
    const row = terms.get(selected.key);
    if (row) await forgetTerm(row.id);
    terms.delete(selected.key);
  }

  $effect(() => {
    if (!selected && !phraseSelection) shiftY = 0;
  });

  // ---- appearance ----------------------------------------------------------------------------

  // Appearance changes re-flow the text. The paragraph to stay on is captured once, before the first
  // of a burst of changes (e.g. tapping A+ three times), never from a half-updated layout.
  let pendingAnchor = null;
  let reflowsInFlight = 0;
  let layoutBefore = null;
  // The paragraph the reader was last at *by their own navigation*. Re-flows go back to it every time
  // instead of re-reading the (already shifted) screen, so repeated font changes can't drift the position.
  let navAnchor = null;
  const markNav = () => (navAnchor = firstStarting());
  function captureAnchor() {
    reflowsInFlight++;
    if (reflowsInFlight === 1) {
      pendingAnchor = navAnchor ?? firstStarting();
      layoutBefore = { w: col.w, h: col.h, step, count: subCount };
    }
  }

  async function applyReflow({ onlyIfChanged = false } = {}) {
    await tick();
    await layout();
    if (--reflowsInFlight > 0) return; // a newer change is still coming; the last one restores the position
    const anchor = pendingAnchor;
    pendingAnchor = null;
    if (onlyIfChanged && layoutBefore && layoutBefore.w === col.w && layoutBefore.h === col.h && layoutBefore.step === step && layoutBefore.count === subCount) {
      return;
    }
    const el = anchor && blockEl(anchor);
    sub = Math.min(el ? screenOf(el) : sub, subCount - 1);
    syncPosition();
  }

  async function setFont(delta) {
    captureAnchor();
    fontSize = Math.round(Math.max(0.8, Math.min(2.4, fontSize + delta)) * 10) / 10;
    await db.settings.put({ key: 'fontSize', value: fontSize });
    await applyReflow();
  }

  async function setFontFamily(value) {
    captureAnchor();
    fontFamily = value;
    await db.settings.put({ key: 'readerFont', value });
    await applyReflow();
  }

  async function setLineSpacing(value) {
    captureAnchor();
    lineSpacing = value;
    await db.settings.put({ key: 'lineSpacing', value });
    await applyReflow();
  }

  async function setTheme(value) {
    readingTheme = value;
    await db.settings.put({ key: 'readingTheme', value });
  }

  function statusOf(key) {
    return terms.get(key)?.status ?? STATUS.UNKNOWN;
  }

  // ---- bookmarks and notes -------------------------------------------------------------------

  const focusedBlock = $derived(focused ? blocks.find((b) => b.pi === focused.pi && b.bi === focused.bi) : null);
  const focusedQuote = $derived(focused?.kind === 'paragraph' ? quoteOf(focusedBlock) : (focused?.quote ?? ''));
  const focusedHighlight = $derived(
    focused ? highlights.find((h) => h.pageIndex === focused.pi && h.paragraphIndex === focused.bi && h.kind === focused.kind && h.quote === focusedQuote) : null
  );
  const focusedBookmarked = $derived(
    focused?.kind === 'paragraph' && book?.resumeAnchor?.page === focused.pi && book?.resumeAnchor?.paragraph === focused.bi
  );

  async function toggleBookmark() {
    if (!focused) return;
    if (focusedBookmarked) {
      await clearResumeAnchor(bookId);
      book.resumeAnchor = null;
    } else {
      await setResumeAnchor(bookId, focused.pi, focused.bi);
      book.resumeAnchor = { page: focused.pi, paragraph: focused.bi };
    }
    focused = null;
  }

  /** The full text of a paragraph block, as a reader would copy it. */
  function quoteOf(block) {
    if (!block || block.kind === 'image') return '';
    return block.tokens.map((t) => t.text).join('').trim();
  }

  function flash(message) {
    toast = message;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toast = ''), 1800);
  }

  /** Saves the focused word / sentence / paragraph to the log (or takes it out again). */
  async function like() {
    if (!focused || !focusedQuote) return;
    const existing = focusedHighlight;
    if (existing) {
      await removeHighlight(existing.id);
      highlights = highlights.filter((h) => h.id !== existing.id);
      return;
    }
    const row = await addHighlight(bookId, { pageIndex: focused.pi, paragraphIndex: focused.bi, kind: focused.kind, quote: focusedQuote });
    highlights = [...highlights, row];
    flash('Günlüğe eklendi ♥');
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      flash('Kopyalandı ✓');
    } catch {
      flash('Kopyalanamadı; metni elle seçip kopyala.');
    }
  }

  const copyFocused = () => copyText(formatHighlight({ quote: focusedQuote, text: focusedHighlight?.text }, book));

  async function shareHighlight(h) {
    const text = formatHighlight(h, book);
    if (navigator.share) {
      try {
        await navigator.share({ text });
      } catch {
        // The user closed the share sheet.
      }
    } else await copyText(text);
  }

  async function openNote() {
    if (!focusedHighlight) await like();
    noteDraft = focusedHighlight?.text ?? '';
    noteEditing = true;
  }

  async function saveNoteDraft() {
    const h = focusedHighlight;
    if (h) {
      const row = await updateHighlightNote(h.id, noteDraft);
      highlights = highlights.map((x) => (x.id === row.id ? row : x));
    }
    noteEditing = false;
    focused = null;
  }

  async function deleteHighlight(h) {
    await removeHighlight(h.id);
    highlights = highlights.filter((x) => x.id !== h.id);
  }

  const KIND_ICON = { word: '♥', text: '❝', paragraph: '¶' };
  const sortedHighlights = $derived(
    [...highlights].sort((a, b) => a.pageIndex - b.pageIndex || a.paragraphIndex - b.paragraphIndex || a.createdAt - b.createdAt)
  );
  // The log can get long: filter by kind and show it a page at a time.
  const LOG_PAGE = 20;
  let logKind = $state('all');
  let logPage = $state(0);
  let logTop = $state(null);
  const filteredHighlights = $derived(logKind === 'all' ? sortedHighlights : sortedHighlights.filter((h) => h.kind === logKind));
  const logPages = $derived(Math.max(1, Math.ceil(filteredHighlights.length / LOG_PAGE)));
  const logPageNow = $derived(Math.min(logPage, logPages - 1)); // deleting the last entry of a page steps back
  const shownHighlights = $derived(filteredHighlights.slice(logPageNow * LOG_PAGE, (logPageNow + 1) * LOG_PAGE));
  const kindCount = (k) => highlights.filter((h) => h.kind === k).length;
  function setLogKind(k) {
    logKind = k;
    logPage = 0;
  }
  async function goLogPage(n) {
    logPage = Math.min(Math.max(n, 0), logPages - 1);
    await tick();
    logTop?.scrollIntoView({ block: 'nearest' });
  }
  const copyAll = () => copyText(filteredHighlights.map((h) => formatHighlight(h, book)).join('\n\n———\n\n'));

  async function setLearning(on) {
    await db.books.update(bookId, { learning: on });
    book.learning = on;
    selected = null;
    phraseSelection = '';
    focused = null;
  }

  async function setBackup(on) {
    await db.books.update(bookId, { backup: on });
    book.backup = on;
    syncSoon(500);
  }

  async function setTranslateTo(code) {
    const value = code.trim();
    await db.books.update(bookId, { translateTo: value });
    book.translateTo = value;
  }

  async function jumpToNote(note) {
    showNotes = false;
    await openAt(note.pageIndex, note.paragraphIndex);
  }

  function jumpToChapter(chapter) {
    showToc = false;
    openAt(chapter.page);
  }

  // ---- keyboard ------------------------------------------------------------------------------

  const KEY_STATUS = { 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, w: STATUS.WELL_KNOWN, i: STATUS.IGNORED };

  function onKey(e) {
    if (e.target.closest?.('input, textarea, select')) return;
    if (selected) {
      if (e.key === 'Escape') selected = null;
      else if (KEY_STATUS[e.key.toLowerCase()]) {
        const t = terms.get(selected.key);
        save({
          status: KEY_STATUS[e.key.toLowerCase()],
          translation: t?.translation ?? '',
          romanization: t?.romanization ?? '',
          parent: t?.parent ?? ''
        });
      }
      return;
    }
    if (phraseSelection) {
      if (e.key === 'Escape') phraseSelection = '';
      return;
    }
    if (showToc || showNotes || showAppearance || noteEditing || finished) return; // Sheet handles its own Escape
    if (e.key === 'ArrowRight' || e.key === 'PageDown') rtl ? prevScreen() : nextScreen();
    else if (e.key === 'ArrowLeft' || e.key === 'PageUp') rtl ? nextScreen() : prevScreen();
    else if (e.key === 'Escape') focused = null;
  }
</script>

<svelte:window onkeydown={onKey} />
<svelte:document onselectionchange={onSelectionChange} />

{#if error}
  <p class="page error">{error} <a href="#/">Kitaplığa dön</a></p>
{:else if book}
  <div class="reader" data-theme={readingTheme} class:with-panel={selected || phraseSelection}>
    <div class="main">
      <header>
        <a class="back" href="#/" aria-label="Kitaplığa dön" title="Kitaplığa dön">←</a>
        <div class="titles">
          <span class="title">{book.title}</span>
          {#if currentChapterTitle}<span class="chapter muted">{currentChapterTitle}</span>{/if}
        </div>
        {#if chapters.length}
          <button class="icon" onclick={() => (showToc = true)} aria-label="İçindekiler" title="İçindekiler"
            >☰</button
          >
        {/if}
        <button class="icon" onclick={() => { logPage = 0; showNotes = true; }} aria-label="Kitap günlüğüm" title="Günlüğüm">
          ♥{#if highlights.length}<sup>{highlights.length}</sup>{/if}
        </button>
        <button class="icon" onclick={() => (showAppearance = true)} aria-label="Görünüm ayarları" title="Görünüm"
          >Aa</button
        >
        <div class="progress" role="progressbar" aria-label="Okuma ilerlemesi" aria-valuemin="0" aria-valuemax="100" aria-valuenow={progressPct}>
          <span style="width: {progressPct}%"></span>
        </div>
      </header>

      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div
        class="viewport"
        bind:this={viewportEl}
        dir={rtl ? 'rtl' : 'auto'}
        onclick={onViewportClick}
        ontouchstart={onTouchStart}
        ontouchend={onTouchEnd}
      >
        <article
          class="pages"
          bind:this={pagesEl}
          style="font-size: {fontSize}rem; line-height: {LINE_HEIGHT[lineSpacing]}; font-family: {fontFamily === 'sans' ? SANS_STACK : 'var(--reader-font)'}; transform: translate({sign * sub * step}px, {-shiftY}px);{col.w ? ` width: ${col.w}px; height: ${col.h}px; margin-inline-start: ${col.pad}px; column-width: ${col.w}px; column-gap: ${col.gap}px; --col-h: ${col.h}px;` : ''}"
          dir={rtl ? 'rtl' : 'auto'}
          lang={language?.code || undefined}
        >
          {#each blocks as block (block.id)}
            {@const bookmarked = book.resumeAnchor?.page === block.pi && book.resumeAnchor?.paragraph === block.bi}
            <div
              id={block.id}
              class="para"
              data-pi={block.pi}
              data-bi={block.bi}
              class:bookmarked
              class:has-note={hlParas.has(`${block.pi}:${block.bi}`)}
              class:focused={focused?.pi === block.pi && focused?.bi === block.bi}
            >
              {#if block.kind === 'image'}
                <figure class="img-block">
                  <img src={block.src} alt={block.alt} />
                </figure>
              {:else}
                <svelte:element this={block.kind === 'heading' ? 'h2' : 'p'}>
                  {#each block.tokens as t}
                    {#if t.isWord}<span
                        class="w"
                        class:sel={selected?.key === t.key}
                        class:liked={likedWords.has(`${block.pi}:${block.bi}:${t.text.toLowerCase()}`)}
                        data-s={learning ? statusOf(t.key) : undefined}
                        role="button"
                        tabindex="-1"
                        onclick={(e) => select(t, e)}
                        onkeydown={(e) => e.key === 'Enter' && select(t, e)}>{t.text}</span
                      >{:else}{t.text}{/if}
                  {/each}
                </svelte:element>
              {/if}
            </div>
          {/each}
        </article>

        {#if focused && !noteEditing}
          <div class="para-bar" role="toolbar" aria-label="Alıntı işlemleri">
            {#if focused.kind !== 'paragraph'}
              <span class="bar-quote" title={focusedQuote}>“{focusedQuote.length > 28 ? focusedQuote.slice(0, 28) + '…' : focusedQuote}”</span>
            {/if}
            <button class:on={!!focusedHighlight} onclick={like} aria-pressed={!!focusedHighlight}>
              {focusedHighlight ? '♥ Kaydedildi' : '♡ Beğendim'}
            </button>
            <button class:on={!!focusedHighlight?.text} onclick={openNote}>📝 {focusedHighlight?.text ? 'Notu düzenle' : 'Not'}</button>
            <button onclick={copyFocused}>📋 Kopyala</button>
            {#if focused.kind !== 'paragraph'}
              <button onclick={() => (focused = { pi: focused.pi, bi: focused.bi, kind: 'paragraph' })}>¶ Paragraf</button>
            {/if}
            {#if focused.kind === 'paragraph'}
              <button class:on={focusedBookmarked} onclick={toggleBookmark}>
                📍 {focusedBookmarked ? 'İşareti kaldır' : 'Kaldığım yer'}
              </button>
            {/if}
            <button class="ghost" onclick={() => (focused = null)} aria-label="Kapat">✕</button>
          </div>
        {/if}
        {#if toast}<div class="toast" role="status">{toast}</div>{/if}
      </div>

      <footer>
        <div class="counter muted" aria-live="polite" title="Bölümdeki sayfa · kitabın tamamındaki ilerleme">
          Sayfa {sub + 1}/{subCount} · %{progressPct}
        </div>
        <div class="nav">
          <button class="step" onclick={prevScreen} disabled={isFirst} aria-label="Önceki sayfa" title="Önceki sayfa (←)"
            >←</button
          >
          <button class="primary go" onclick={nextScreen} title={isLast ? 'Kitabı bitir' : 'Sonraki sayfa (→)'}>
            {isLast ? '✓ Kitabı bitir' : 'Sonraki sayfa →'}
          </button>
        </div>
      </footer>
    </div>

    {#if selected}
      <div class="side">
        <TermPanel
          language={readingLanguage}
          word={selected.word}
          term={terms.get(selected.key)}
          onsave={save}
          ondelete={forget}
          onclose={() => (selected = null)}
        />
      </div>
    {:else if phraseSelection}
      <div class="side">
        <SelectionPanel language={readingLanguage} text={phraseSelection} onclose={() => (phraseSelection = '')} />
      </div>
    {/if}
  </div>

  {#if selFab}
    <div class="translate-fab" style="left: {selFab.x}px; top: {selFab.y}px;">
      {#if learning}<button onclick={openSelectionTranslate}>🌐 Çevir</button>{/if}
      {#if selFab.pi != null}<button onclick={saveSelection}>♡ Kaydet</button>{/if}
    </div>
  {/if}

  {#if noteEditing}
    <Sheet title="Not" onclose={() => (noteEditing = false)}>
      <div class="note-form">
        {#if focusedQuote}<p class="excerpt muted">“{focusedQuote}”</p>{/if}
        <textarea bind:value={noteDraft} rows="4" placeholder="Bu bölümle ilgili notun…"></textarea>
        <div class="row">
          <button class="primary" onclick={saveNoteDraft}>Kaydet</button>
          <button onclick={() => (noteEditing = false)}>Vazgeç</button>
        </div>
      </div>
    </Sheet>
  {/if}

  {#if finished}
    <Sheet title="Kitabı bitirdin! 🎉" onclose={() => navigate('/')}>
      <div class="finish">
        <p class="finish-title"><strong>{book.title}</strong></p>
        <ul class="finish-stats">
          {#if finished.words}<li><strong>{finished.words.toLocaleString('tr-TR')}</strong><span>kelime</span></li>{/if}
          {#if finished.seconds >= 60}<li><strong>{formatDuration(finished.seconds)}</strong><span>okuma süresi</span></li>{/if}
          <li><strong>{finished.learned}</strong><span>öğrenmeye aldığın kelime</span></li>
        </ul>
        <p class="muted">Güzel iş! Okuma alışkanlığın böyle büyüyor.</p>
        <div class="row">
          <button class="primary" onclick={() => navigate('/')}>Kitaplığa dön</button>
          <button onclick={() => navigate('/stats')}>İstatistiklerim</button>
        </div>
      </div>
    </Sheet>
  {/if}

  {#if showToc}
    <Sheet title="İçindekiler" onclose={() => (showToc = false)}>
      {#if chapters.length}
        <ul class="list">
          {#each chapters as c}
            <li>
              <button class="list-row" class:active={c.page === pageIndex} onclick={() => jumpToChapter(c)}>
                <span>{c.title}</span>
              </button>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="muted">İçindekiler bulunamadı.</p>
      {/if}
    </Sheet>
  {/if}

  {#if showNotes}
    <Sheet title="Kitap günlüğüm" onclose={() => (showNotes = false)}>
      {#if highlights.length}
        <div class="log-filter" bind:this={logTop} role="group" aria-label="Türe göre filtrele">
          <button class:on={logKind === 'all'} onclick={() => setLogKind('all')}>Hepsi {highlights.length}</button>
          {#each [['word', '♥ Kelime'], ['text', '❝ Cümle'], ['paragraph', '¶ Paragraf']] as [k, label]}
            {#if kindCount(k)}<button class:on={logKind === k} onclick={() => setLogKind(k)}>{label} {kindCount(k)}</button>{/if}
          {/each}
        </div>
        <div class="row log-actions">
          <button onclick={copyAll}>📋 {logKind === 'all' ? 'Hepsini' : 'Bu listeyi'} kopyala</button>
        </div>
        <ul class="list">
          {#each shownHighlights as h (h.id)}
            <li class="log-item">
              <button class="list-row note-row" onclick={() => jumpToNote(h)} title="Kitapta göster">
                <span class="quote"><span class="kind" aria-hidden="true">{KIND_ICON[h.kind]}</span> {h.quote}</span>
                {#if h.text}<span class="note-text">📝 {h.text}</span>{/if}
              </button>
              <div class="log-tools">
                <button class="ghost" onclick={() => copyText(formatHighlight(h, book))}>Kopyala</button>
                <button class="ghost" onclick={() => shareHighlight(h)}>Paylaş</button>
                <button class="ghost" onclick={() => deleteHighlight(h)}>Sil</button>
              </div>
            </li>
          {/each}
        </ul>
        {#if logPages > 1}
          <nav class="log-pager" aria-label="Günlük sayfaları">
            <button onclick={() => goLogPage(logPageNow - 1)} disabled={logPageNow === 0} aria-label="Önceki sayfa">‹</button>
            <span class="muted">Sayfa {logPageNow + 1} / {logPages}</span>
            <button onclick={() => goLogPage(logPageNow + 1)} disabled={logPageNow >= logPages - 1} aria-label="Sonraki sayfa">›</button>
          </nav>
        {/if}
        {#if toast}<p class="hint" role="status">{toast}</p>{/if}
      {:else}
        <p class="muted">
          Henüz bir şey kaydetmedin. Bir kelimeye, cümleye ya da paragrafa dokunup <strong>♡ Beğendim</strong>'i seç; burada
          toplanır, kopyalayıp paylaşabilirsin.
        </p>
      {/if}
    </Sheet>
  {/if}

  {#if showAppearance}
    <Sheet title="Görünüm" onclose={() => (showAppearance = false)}>
      <div class="appearance">
        <div class="group">
          <span class="muted small">Bu kitap</span>
          <label class="inline">
            <input type="checkbox" checked={learning} onchange={(e) => setLearning(e.currentTarget.checked)} />
            Dil öğreniyorum (dokununca çeviri ve kelime listesi)
          </label>
          <label class="inline">
            <input type="checkbox" checked={book.backup !== false} onchange={(e) => setBackup(e.currentTarget.checked)} />
            Sunucuda sakla
          </label>
          <span class="muted small">
            Açıkken kitap hesabına yüklenir, her cihazda hazır gelir. Kapatırsan sunucuda durmaz; başka cihaz isterse bir günlüğüne aktarılır.
          </span>
          {#if learning}
            <label class="translate-to">
              Çeviri dili
              <input
                value={book.translateTo ?? language?.translateTo ?? ''}
                placeholder="tr"
                maxlength="12"
                onchange={(e) => setTranslateTo(e.currentTarget.value)}
              />
            </label>
          {/if}
        </div>
        <div class="group">
          <span class="muted small">Yazı boyutu</span>
          <div class="row">
            <button onclick={() => setFont(-0.1)} aria-label="Yazıyı küçült">A−</button>
            <span class="muted">{fontSize.toFixed(1)}×</span>
            <button onclick={() => setFont(0.1)} aria-label="Yazıyı büyüt">A+</button>
          </div>
        </div>
        <div class="group">
          <span class="muted small">Yazı tipi</span>
          <div class="row">
            <button class:on={fontFamily === 'serif'} onclick={() => setFontFamily('serif')}>Serif</button>
            <button class:on={fontFamily === 'sans'} onclick={() => setFontFamily('sans')}>Sans</button>
          </div>
        </div>
        <div class="group">
          <span class="muted small">Satır aralığı</span>
          <div class="row">
            <button class:on={lineSpacing === 'tight'} onclick={() => setLineSpacing('tight')}>Sıkı</button>
            <button class:on={lineSpacing === 'normal'} onclick={() => setLineSpacing('normal')}>Normal</button>
            <button class:on={lineSpacing === 'airy'} onclick={() => setLineSpacing('airy')}>Ferah</button>
          </div>
        </div>
        <div class="group">
          <span class="muted small">Renk teması</span>
          <div class="row themes">
            <button class="theme-swatch light" class:on={readingTheme === 'light'} onclick={() => setTheme('light')}
              >Açık</button
            >
            <button class="theme-swatch sepia" class:on={readingTheme === 'sepia'} onclick={() => setTheme('sepia')}
              >Sepya</button
            >
            <button class="theme-swatch dark" class:on={readingTheme === 'dark'} onclick={() => setTheme('dark')}
              >Koyu</button
            >
          </div>
        </div>
      </div>
    </Sheet>
  {/if}
{/if}

<style>
  .reader {
    display: grid;
    grid-template-columns: 1fr;
    height: 100vh;
    height: 100dvh;
    overflow: hidden;
    background: var(--bg);
    color: var(--text);
  }
  .reader[data-theme='sepia'] {
    --bg: #f4ecd8;
    --surface: #faf3e3;
    --text: #433422;
    --muted: #8a7a5c;
    --border: #e3d5b6;
    --accent: #93502a;
    --accent-text: #ffffff;
  }
  .reader[data-theme='dark'] {
    --bg: #16181d;
    --surface: #1f232a;
    --text: #e6e3dd;
    --muted: #9aa1ad;
    --border: #333842;
    --accent: #7aa2d6;
    --accent-text: #0f1115;
  }
  .main {
    display: flex;
    flex-direction: column;
    max-width: 760px;
    width: 100%;
    height: 100%;
    min-height: 0;
    margin: 0 auto;
  }
  header {
    position: sticky;
    top: 0;
    z-index: 5;
    display: flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.5rem 0.75rem;
    padding-top: max(0.5rem, env(safe-area-inset-top));
    background: var(--bg);
    border-bottom: 1px solid var(--border);
  }
  header a {
    text-decoration: none;
    font-size: 1.3rem;
    color: var(--text);
    padding: 0 0.2rem;
  }
  .titles {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
    line-height: 1.2;
  }
  .title {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-weight: 600;
  }
  .chapter {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: 0.75rem;
  }
  .icon {
    padding: 0.4rem 0.5rem;
    min-width: 2.75rem;
    min-height: 2.75rem;
    font-size: 1.05rem;
    position: relative;
    border-color: transparent;
    background: transparent;
  }
  header .back {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 2.75rem;
    min-height: 2.75rem;
    border-radius: 10px;
  }
  header .back:hover {
    background: color-mix(in srgb, var(--text) 8%, transparent);
  }
  .progress {
    position: absolute;
    left: 0;
    right: 0;
    bottom: -1px;
    height: 3px;
    background: transparent;
    pointer-events: none;
  }
  .progress span {
    display: block;
    height: 100%;
    background: var(--accent);
    transition: width 0.3s ease;
  }
  .icon sup {
    color: var(--accent);
    font-weight: 700;
  }
  /* One screen = one CSS column. The viewport clips everything but the current column; the
     column box itself is sized in script (layout()) so a column is exactly one screen wide. */
  .viewport {
    position: relative;
    flex: 1;
    min-height: 0;
    overflow: hidden;
    padding: 1rem 0;
    touch-action: pan-y pinch-zoom;
  }
  .pages {
    position: relative;
    column-fill: auto;
    overflow-wrap: break-word;
    hyphens: auto;
    text-rendering: optimizeLegibility;
    font-kerning: normal;
    transition: transform 0.22s ease;
    will-change: transform;
  }
  .pages h2 {
    font-size: 1.3em;
    line-height: 1.4;
    margin: 0 0 0.8em;
    break-after: avoid;
  }
  .para {
    position: relative;
    border-radius: 6px;
  }
  .para + .para h2 {
    margin-top: 1.2em;
  }
  .para p {
    margin: 0;
    text-indent: 1.4em;
  }
  .para:first-child p {
    text-indent: 0;
  }
  .para.focused {
    background: color-mix(in srgb, var(--accent) 8%, transparent);
  }
  .para.bookmarked::before {
    content: '';
    position: absolute;
    left: -0.7rem;
    top: 0.35em;
    bottom: 0.35em;
    width: 3px;
    border-radius: 2px;
    background: var(--accent);
  }
  .para.has-note::after {
    content: '♥';
    color: var(--accent);
    position: absolute;
    right: -0.1rem;
    top: 0.1em;
    font-size: 0.7em;
    opacity: 0.6;
    transition: transform 0.15s ease, opacity 0.15s ease;
  }
  /* The paragraph you picked: its heart stands out. */
  .para.has-note.focused::after {
    opacity: 1;
    font-size: 1.05em;
    right: 0;
    top: 0;
    animation: heart-pop 0.35s ease;
    text-shadow: 0 0 0.6em color-mix(in srgb, var(--accent) 55%, transparent);
  }
  @keyframes heart-pop {
    0% {
      transform: scale(0.6);
    }
    60% {
      transform: scale(1.35);
    }
    100% {
      transform: scale(1);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .para.has-note.focused::after {
      animation: none;
    }
  }
  .img-block {
    margin: 1.2em 0;
    text-align: center;
  }
  .img-block {
    break-inside: avoid;
  }
  .img-block img {
    max-width: 100%;
    max-height: calc(var(--col-h, 70vh) - 2rem);
    object-fit: contain;
    border-radius: 8px;
  }
  .para-bar {
    position: absolute;
    left: 50%;
    bottom: 0.75rem;
    transform: translateX(-50%);
    z-index: 4;
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    width: max-content;
    max-width: calc(100% - 1rem);
    gap: 0.35rem;
    padding: 0.4rem;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 14px;
    box-shadow: 0 6px 20px rgb(0 0 0 / 0.18);
    font-family: var(--ui-font);
    font-size: 0.85rem;
    white-space: nowrap;
  }
  .para-bar button.on {
    border-color: var(--accent);
    color: var(--accent);
  }
  .note-form {
    display: grid;
    gap: 0.75rem;
  }
  .note-form textarea {
    width: 100%;
    resize: vertical;
  }
  .note-form .excerpt {
    margin: 0;
  }
  /* Plain reading text: no status markings on the words themselves — tap one to see/set its status. */
  .w {
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }
  .w.sel {
    background: color-mix(in srgb, var(--accent) 18%, transparent);
    border-radius: 3px;
  }
  .translate-fab {
    position: fixed;
    z-index: 25;
    transform: translate(-50%, -100%);
    display: flex;
    background: var(--accent);
    border-radius: 999px;
    box-shadow: 0 4px 14px rgb(0 0 0 / 0.25);
    overflow: hidden;
  }
  .translate-fab button {
    background: transparent;
    color: var(--accent-text);
    border: none;
    padding: 0.5rem 0.9rem;
    font-size: 0.85rem;
    font-weight: 600;
    font-family: var(--ui-font);
    white-space: nowrap;
    cursor: pointer;
  }
  .translate-fab button + button {
    border-inline-start: 1px solid rgb(255 255 255 / 0.35);
  }
  .w.liked {
    text-decoration: underline;
    text-decoration-color: var(--accent);
    text-decoration-thickness: 2px;
    text-underline-offset: 0.18em;
  }
  .bar-quote {
    align-self: center;
    flex-basis: 100%;
    text-align: center;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    padding: 0 0.3rem;
    color: var(--muted);
  }
  .toast {
    position: absolute;
    left: 50%;
    top: 0.75rem;
    transform: translateX(-50%);
    z-index: 5;
    padding: 0.45rem 0.9rem;
    border-radius: 999px;
    background: var(--text);
    color: var(--bg);
    font-family: var(--ui-font);
    font-size: 0.85rem;
    white-space: nowrap;
  }
  .log-actions {
    margin-bottom: 0.5rem;
  }
  .log-filter {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
    margin-bottom: 0.5rem;
  }
  .log-filter button {
    padding: 0.3rem 0.7rem;
    border-radius: 999px;
    font-size: 0.85rem;
  }
  .log-filter button.on {
    border-color: var(--accent);
    color: var(--accent);
    font-weight: 600;
  }
  .log-pager {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    margin-top: 0.75rem;
    font-size: 0.9rem;
  }
  .log-pager button {
    min-width: 3rem;
    font-size: 1.2rem;
  }
  .log-item {
    border-bottom: 1px solid var(--border);
  }
  .log-tools {
    display: flex;
    gap: 0.25rem;
    padding: 0 0.5rem 0.4rem;
    font-size: 0.85rem;
  }
  .quote {
    font-size: 0.95rem;
    font-style: italic;
  }
  .kind {
    color: var(--accent);
    font-style: normal;
  }
  .translate-to input {
    max-width: 8rem;
  }
  footer {
    position: sticky;
    bottom: 0;
    display: grid;
    gap: 0.4rem;
    padding: 0.5rem 1rem;
    padding-bottom: max(0.6rem, env(safe-area-inset-bottom));
    background: var(--bg);
    border-top: 1px solid var(--border);
    font-family: var(--ui-font);
  }
  .counter {
    text-align: center;
    font-size: 0.85rem;
  }
  .nav {
    display: flex;
    gap: 0.5rem;
  }
  .nav .step {
    min-width: 3rem;
    min-height: 2.9rem;
    font-size: 1.1rem;
  }
  .nav .go {
    flex: 1;
    min-height: 2.9rem;
    font-weight: 600;
  }
  .side {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    height: 60vh;
    z-index: 20;
    border-top: 1px solid var(--border);
    border-radius: 14px 14px 0 0;
    overflow: hidden;
    box-shadow: 0 -8px 24px rgb(0 0 0 / 0.15);
  }
  @media (min-width: 900px) {
    .reader.with-panel {
      grid-template-columns: 1fr 380px;
    }
    .side {
      position: sticky;
      top: 0;
      height: 100vh;
      height: 100dvh;
      border-radius: 0;
      border-top: none;
      border-left: 1px solid var(--border);
      box-shadow: none;
    }
  }

  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 0.25rem;
  }
  .list-row {
    width: 100%;
    display: flex;
    justify-content: space-between;
    gap: 0.5rem;
    text-align: left;
    border: none;
    background: transparent;
    padding: 0.6rem 0.4rem;
    border-radius: 8px;
  }
  .list-row:hover {
    background: var(--bg);
  }
  .list-row.active {
    color: var(--accent);
    font-weight: 600;
  }
  .note-row {
    flex-direction: column;
    align-items: flex-start;
    gap: 0.15rem;
  }
  .excerpt {
    font-size: 0.8rem;
  }
  .note-text {
    font-size: 0.95rem;
  }

  .finish {
    display: grid;
    gap: 0.9rem;
    text-align: center;
    padding-top: 0.5rem;
  }
  .finish p {
    margin: 0;
  }
  .finish-title {
    font-size: 1.15rem;
  }
  .finish-stats {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    justify-content: center;
    gap: 1.5rem;
    flex-wrap: wrap;
  }
  .finish-stats li {
    display: grid;
    gap: 0.1rem;
    max-width: 8rem;
  }
  .finish-stats strong {
    font-size: 1.6rem;
    color: var(--accent);
  }
  .finish-stats span {
    font-size: 0.8rem;
    color: var(--muted);
  }
  .finish .row {
    justify-content: center;
  }

  .appearance {
    display: grid;
    gap: 1.1rem;
  }
  .group {
    display: grid;
    gap: 0.4rem;
  }
  .appearance .row button {
    flex: 1;
  }
  .themes button {
    flex: 1;
  }
  .theme-swatch.on {
    outline: 2px solid var(--accent);
  }
</style>
