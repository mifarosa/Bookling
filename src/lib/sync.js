import { db, deviceId } from './db.js';
import { apiFetch, isLoggedIn } from './account.js';
import { fetchCatalogBook } from './catalog.js';
import { parseFile } from './importers/index.js';
import { DEFAULT_WORDS_PER_PAGE, paginate } from './paginate.js';

/**
 * Library sync through the Bookling server (see /server):
 *
 *  - /sync/state       one document with terms, reading progress, notes, reading log, deletions;
 *                      merged on every sync, versioned so two devices never overwrite each other
 *  - /books/<uid>      a book's pages (gzip). The server only relays them: a device that lacks a book asks for
 *                      it (/transfers), the device that has it uploads a copy that is deleted once received
 *                      (or after a day). Free-catalog books are downloaded again instead (`source`), and a
 *                      book marked `backup` is kept on the server for good.
 *
 * Merging is a union, so syncing twice, or from two devices at once, is safe.
 */

// ---------------------------------------------------------------------------------------------
// Pure merge logic (unit-tested)
// ---------------------------------------------------------------------------------------------

export function emptyState() {
  return { v: 1, languages: [], terms: [], books: [], notes: [], readingLog: [], deletedBookUids: [], deletedTerms: {}, deletedNotes: [] };
}

const termKey = (t) => `${t.lang}|${t.text}`;
const noteKey = (n) => n.uid;

function newest(a, b, field = 'updatedAt') {
  return (b[field] ?? 0) > (a[field] ?? 0) ? b : a;
}

/** One canonical shape per book, so merging is idempotent. */
function normBook(b) {
  const out = { ...b, readSeconds: b.readSeconds ?? 0, resumeAnchor: b.resumeAnchor ?? null };
  if (out.learning === undefined) delete out.learning;
  if (!out.translateTo) delete out.translateTo;
  if (!out.backup) delete out.backup;
  if (!out.source) delete out.source;
  if (out.finishedAt) out.finishedAt = Number(out.finishedAt);
  else delete out.finishedAt;
  return out;
}

/** Union of two states; the most recent edit wins per item. Neither input is modified. */
export function mergeStates(local = emptyState(), remote = emptyState()) {
  const out = emptyState();

  // Deletions first: they filter everything else.
  out.deletedBookUids = [...new Set([...(local.deletedBookUids ?? []), ...(remote.deletedBookUids ?? [])])];
  out.deletedNotes = [...new Set([...(local.deletedNotes ?? []), ...(remote.deletedNotes ?? [])])];
  const deadNotes = new Set(out.deletedNotes);
  const deadBooks = new Set(out.deletedBookUids);
  for (const src of [local.deletedTerms ?? {}, remote.deletedTerms ?? {}]) {
    for (const [k, ts] of Object.entries(src)) out.deletedTerms[k] = Math.max(out.deletedTerms[k] ?? 0, ts);
  }

  const langs = new Map();
  for (const l of [...(remote.languages ?? []), ...(local.languages ?? [])]) langs.set(l.name, l); // local wins
  out.languages = [...langs.values()];

  const terms = new Map();
  for (const t of [...(local.terms ?? []), ...(remote.terms ?? [])]) {
    const k = termKey(t);
    terms.set(k, terms.has(k) ? newest(terms.get(k), t) : t);
  }
  out.terms = [...terms.values()].filter((t) => (out.deletedTerms[termKey(t)] ?? 0) < (t.updatedAt ?? 0));

  const books = new Map();
  for (const b of [...(local.books ?? []), ...(remote.books ?? [])]) {
    if (deadBooks.has(b.uid)) continue;
    const prev = books.get(b.uid);
    if (!prev) {
      books.set(b.uid, normBook(b));
      continue;
    }
    // Progress follows whichever device opened the book last; counters only ever grow.
    const latest = newest(prev, b, 'lastOpenedAt');
    books.set(
      b.uid,
      normBook({
        ...prev,
        ...b,
        currentPage: latest.currentPage,
        resumeAnchor: latest.resumeAnchor ?? null,
        lastOpenedAt: latest.lastOpenedAt,
        learning: latest.learning,
        translateTo: latest.translateTo,
        backup: latest.backup,
        source: prev.source ?? b.source,
        finishedAt: Math.max(prev.finishedAt ?? 0, b.finishedAt ?? 0),
        readSeconds: Math.max(prev.readSeconds ?? 0, b.readSeconds ?? 0)
      })
    );
  }
  out.books = [...books.values()];

  const notes = new Map();
  for (const n of [...(local.notes ?? []), ...(remote.notes ?? [])]) {
    if (deadBooks.has(n.bookUid) || deadNotes.has(n.uid)) continue;
    const k = noteKey(n);
    notes.set(k, notes.has(k) ? newest(notes.get(k), n) : n);
  }
  out.notes = [...notes.values()];

  const log = new Map();
  for (const r of [...(local.readingLog ?? []), ...(remote.readingLog ?? [])]) {
    const prev = log.get(r.key);
    log.set(
      r.key,
      prev ? { ...r, seconds: Math.max(prev.seconds, r.seconds), pages: Math.max(prev.pages, r.pages) } : r
    );
  }
  out.readingLog = [...log.values()];

  return out;
}

/** Order-independent fingerprint, for "did anything change?" checks. */
export function fingerprint(state) {
  const sorted = (arr, key) => [...arr].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  return JSON.stringify({
    languages: sorted(state.languages, (l) => l.name),
    terms: sorted(state.terms, termKey),
    books: sorted(state.books, (b) => b.uid),
    notes: sorted(state.notes, noteKey),
    readingLog: sorted(state.readingLog, (r) => r.key),
    deletedBookUids: [...state.deletedBookUids].sort(),
    deletedNotes: [...(state.deletedNotes ?? [])].sort(),
    deletedTerms: Object.fromEntries(Object.entries(state.deletedTerms).sort())
  });
}

// ---------------------------------------------------------------------------------------------
// Local database <-> state
// ---------------------------------------------------------------------------------------------

export async function exportState() {
  const [languages, terms, books, notes, readingLog, dead, deadTerms, deadNotes] = await Promise.all([
    db.languages.toArray(),
    db.terms.toArray(),
    db.books.toArray(),
    db.notes.toArray(),
    db.readingLog.toArray(),
    db.settings.get('deletedBookUids'),
    db.settings.get('deletedTerms'),
    db.settings.get('deletedNotes')
  ]);
  const langName = new Map(languages.map((l) => [l.id, l.name]));
  const bookUid = new Map(books.map((b) => [b.id, b.uid]));

  return {
    v: 1,
    languages: languages.map(({ name, code, translateTo, rightToLeft }) => ({ name, code, translateTo, rightToLeft })),
    terms: terms
      .filter((t) => langName.has(t.languageId))
      .map((t) => ({
        lang: langName.get(t.languageId),
        text: t.text,
        status: t.status,
        translation: t.translation ?? '',
        romanization: t.romanization ?? '',
        parent: t.parent ?? '',
        tags: t.tags ?? [],
        createdAt: t.createdAt ?? 0,
        updatedAt: t.updatedAt ?? 0
      })),
    books: books
      .filter((b) => b.uid && langName.has(b.languageId))
      .map((b) => ({
        uid: b.uid,
        title: b.title,
        author: b.author ?? '',
        lang: langName.get(b.languageId),
        pageCount: b.pageCount,
        wordCount: b.wordCount ?? 0,
        currentPage: b.currentPage ?? 0,
        resumeAnchor: b.resumeAnchor ?? null,
        chapters: b.chapters ?? [],
        createdAt: b.createdAt ?? 0,
        lastOpenedAt: b.lastOpenedAt ?? 0,
        finishedAt: b.finishedAt,
        readSeconds: b.readSeconds ?? 0,
        learning: b.learning,
        translateTo: b.translateTo,
        wordsPerPage: b.wordsPerPage,
        backup: b.backup,
        source: b.source
      })),
    notes: notes
      .filter((n) => n.uid && bookUid.has(n.bookId))
      .map((n) => ({
        uid: n.uid,
        bookUid: bookUid.get(n.bookId),
        pageIndex: n.pageIndex,
        paragraphIndex: n.paragraphIndex,
        kind: n.kind,
        quote: n.quote,
        text: n.text ?? '',
        createdAt: n.createdAt ?? 0,
        updatedAt: n.updatedAt ?? 0
      })),
    readingLog: readingLog.map(({ key, date, device, seconds, pages }) => ({ key, date, device, seconds, pages })),
    deletedBookUids: dead?.value ?? [],
    deletedTerms: deadTerms?.value ?? {},
    deletedNotes: Object.keys(deadNotes?.value ?? {})
  };
}

/**
 * Writes a merged state into IndexedDB. Books whose pages we don't have yet are *not* created here;
 * their uids are returned so the caller can download them.
 */
export async function applyState(merged) {
  const missingBooks = [];

  await db.transaction(
    'rw',
    [db.languages, db.terms, db.books, db.pages, db.notes, db.readingLog, db.settings],
    async () => {
      // Languages (by name), so everything below can resolve ids.
      for (const l of merged.languages) {
        if (!(await db.languages.where('name').equals(l.name).first())) await db.languages.add({ ...l });
      }
      const langs = await db.languages.toArray();
      const langId = new Map(langs.map((l) => [l.name, l.id]));

      // Deletions.
      for (const uid of merged.deletedBookUids) {
        const b = await db.books.where('uid').equals(uid).first();
        if (!b) continue;
        await db.pages.where('bookId').equals(b.id).delete();
        await db.notes.where('bookId').equals(b.id).delete();
        await db.books.delete(b.id);
      }
      for (const [k, ts] of Object.entries(merged.deletedTerms)) {
        const sep = k.indexOf('|');
        const id = langId.get(k.slice(0, sep));
        if (id == null) continue;
        const row = await db.terms.where({ languageId: id, text: k.slice(sep + 1) }).first();
        if (row && (row.updatedAt ?? 0) <= ts) await db.terms.delete(row.id);
      }

      // Terms.
      for (const t of merged.terms) {
        const languageId = langId.get(t.lang);
        if (languageId == null) continue;
        const { lang, ...fields } = t;
        const existing = await db.terms.where({ languageId, text: t.text }).first();
        if (!existing) await db.terms.add({ ...fields, languageId });
        else if ((t.updatedAt ?? 0) > (existing.updatedAt ?? 0)) await db.terms.update(existing.id, fields);
      }

      // Books: progress/meta for the ones we have, a to-do list for the ones we don't.
      for (const b of merged.books) {
        const local = await db.books.where('uid').equals(b.uid).first();
        if (!local) {
          missingBooks.push(b);
          continue;
        }
        await db.books.update(local.id, {
          currentPage: Math.min(b.currentPage ?? 0, Math.max(0, local.pageCount - 1)),
          resumeAnchor: b.resumeAnchor ?? null,
          lastOpenedAt: b.lastOpenedAt,
          finishedAt: b.finishedAt,
          readSeconds: b.readSeconds,
          learning: b.learning,
          translateTo: b.translateTo,
          backup: b.backup
        });
      }

      // Highlights and notes (only for books we have), matched by their own uid.
      for (const uid of merged.deletedNotes ?? []) await db.notes.where('uid').equals(uid).delete();
      const idByUid = new Map((await db.books.toArray()).map((b) => [b.uid, b.id]));
      for (const n of merged.notes) {
        const bookId = idByUid.get(n.bookUid);
        if (bookId == null) continue;
        const { bookUid, ...fields } = n;
        const existing = await db.notes.where('uid').equals(n.uid).first();
        if (!existing) await db.notes.add({ ...fields, bookId });
        else if ((n.updatedAt ?? 0) > (existing.updatedAt ?? 0)) await db.notes.update(existing.id, fields);
      }

      await db.readingLog.bulkPut(merged.readingLog);
      await db.settings.put({ key: 'deletedBookUids', value: merged.deletedBookUids });
      await db.settings.put({ key: 'deletedTerms', value: merged.deletedTerms });
      const prevNotes = (await db.settings.get('deletedNotes'))?.value ?? {};
      await db.settings.put({
        key: 'deletedNotes',
        value: { ...prevNotes, ...Object.fromEntries((merged.deletedNotes ?? []).map((u) => [u, prevNotes[u] ?? Date.now()])) }
      });
    }
  );

  return missingBooks;
}

/** Adds a downloaded book (meta + pages) to the local library. */
async function addDownloadedBook(meta, pages) {
  const language = await db.languages.where('name').equals(meta.lang).first();
  if (!language) return;
  await db.transaction('rw', db.books, db.pages, async () => {
    if (await db.books.where('uid').equals(meta.uid).first()) return;
    const { lang, ...fields } = meta;
    const id = await db.books.add({ ...fields, languageId: language.id });
    await db.pages.bulkAdd(pages.map((paragraphs, index) => ({ bookId: id, index, paragraphs })));
  });
}

async function pagesOf(bookId) {
  const rows = await db.pages.where('bookId').equals(bookId).sortBy('index');
  return rows.map((r) => r.paragraphs);
}

// ---------------------------------------------------------------------------------------------
// Server transport
// ---------------------------------------------------------------------------------------------

async function gzip(text) {
  if (typeof CompressionStream === 'undefined') return null;
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function uploadBook(uid, pages, keep = false) {
  const text = JSON.stringify({ uid, pages });
  const zipped = await gzip(text);
  await apiFetch(`/books/${encodeURIComponent(uid)}${keep ? '?keep=1' : ''}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...(zipped ? { 'Content-Encoding': 'gzip' } : {}) },
    body: zipped ?? text
  });
}

async function fetchRemoteState() {
  const { rev, state } = await (await apiFetch('/sync/state')).json();
  return { rev, state: state ?? emptyState() };
}

// ---------------------------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------------------------

let running = null;

/** Another device's copy of a free-catalog book is rebuilt from the same source with the same page size. */
async function rebuildFromSource(meta) {
  const language = await db.languages.where('name').equals(meta.lang).first();
  if (!language) throw new Error('dil bulunamadı');
  const parsed = await parseFile(await fetchCatalogBook({ id: meta.source.id, title: meta.title }));
  const { pages } = paginate(parsed.blocks, language.code, meta.wordsPerPage || DEFAULT_WORDS_PER_PAGE);
  await addDownloadedBook(meta, pages);
  return pages.length !== meta.pageCount; // the catalog's text changed since the other device added it
}

/**
 * Full two-way sync.
 * @returns {Promise<{downloaded:number, uploaded:number, failed:string[]}>} `failed` holds readable
 *   messages for books that could not be transferred (e.g. the storage quota is full).
 */
export function syncNow({ onProgress = () => {} } = {}) {
  running ??= doSync(onProgress).finally(() => {
    running = null;
  });
  return running;
}

async function doSync(onProgress) {
  const device = await deviceId();
  const failed = [];
  let downloaded = 0;
  let uploaded = 0;
  let pending = [];

  // The state document is versioned: if another device saved in between, the server answers 409
  // with its copy and we simply merge again.
  for (let attempt = 0; attempt < 4; attempt++) {
    onProgress('Sunucuyla eşitleniyor…');
    const { rev, state: remote } = await fetchRemoteState();
    const merged = mergeStates(await exportState(), remote);
    const missing = await applyState(merged);

    const onServer = new Map(((await (await apiFetch('/books')).json()).books ?? []).map((b) => [b.uid, b]));

    // Books this device doesn't have yet: take the relayed copy, rebuild from the catalog, or ask for it.
    pending = [];
    for (const meta of missing) {
      try {
        if (onServer.has(meta.uid)) {
          onProgress(`İndiriliyor: ${meta.title}`);
          const { pages } = await (await apiFetch(`/books/${encodeURIComponent(meta.uid)}`)).json();
          await addDownloadedBook(meta, pages);
          await apiFetch(`/books/${encodeURIComponent(meta.uid)}/received`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ device })
          }).catch(() => {});
          downloaded++;
        } else if (meta.source?.type === 'gutenberg') {
          onProgress(`Katalogdan indiriliyor: ${meta.title}`);
          if (await rebuildFromSource(meta)) failed.push(`${meta.title}: katalogdaki metin değişmiş, okuma yerin kayabilir.`);
          downloaded++;
        } else {
          pending.push(meta);
        }
      } catch (e) {
        if (e.name === 'AuthError') throw e;
        failed.push(`${meta.title}: ${e.message}`);
      }
    }
    await apiFetch('/transfers', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device, uids: pending.map((m) => m.uid) })
    });

    // Books another device asked for are uploaded as a short-lived copy; "backup" books are kept for good.
    const wanted = new Set(
      (await (await apiFetch(`/transfers?device=${encodeURIComponent(device)}`)).json()).wanted ?? []
    );
    for (const b of await db.books.toArray()) {
      if (!b.uid) continue;
      const entry = onServer.get(b.uid);
      const keep = !!b.backup;
      const transfer = !keep && wanted.has(b.uid) && !b.source;
      try {
        if (keep ? !entry || entry.expiresAt != null : transfer && (!entry || entry.expiresAt == null)) {
          onProgress(`Yükleniyor: ${b.title}`);
          await uploadBook(b.uid, await pagesOf(b.id), keep);
          onServer.set(b.uid, { uid: b.uid, expiresAt: keep ? null : Date.now() });
          uploaded++;
        } else if (!keep && !transfer && entry && entry.expiresAt == null) {
          await apiFetch(`/books/${encodeURIComponent(b.uid)}`, { method: 'DELETE' }); // backup switched off
        }
      } catch (e) {
        if (e.name === 'AuthError') throw e;
        failed.push(`${b.title}: ${e.message}`);
      }
    }

    // Drop the stored pages of deleted books so the server doesn't keep them forever.
    for (const uid of merged.deletedBookUids) {
      if (onServer.has(uid)) await apiFetch(`/books/${encodeURIComponent(uid)}`, { method: 'DELETE' }).catch(() => {});
    }

    const finalState = await exportState();
    if (rev !== 0 && fingerprint(finalState) === fingerprint(remote)) break;
    const res = await apiFetch(
      '/sync/state',
      { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ baseRev: rev, state: finalState }) },
      { allow: [409] }
    );
    if (res.status !== 409) break;
    if (attempt === 3) throw new Error('Başka bir cihaz aynı anda eşitliyor; birazdan tekrar dene.');
  }

  await db.settings.bulkPut([
    { key: 'lastSyncAt', value: Date.now() },
    { key: 'pendingBooks', value: pending.map(({ uid, title, author }) => ({ uid, title, author })) }
  ]);
  return { downloaded, uploaded, failed };
}

let timer = null;
/** Debounced silent background sync; errors (offline, signed out) are swallowed on purpose. */
export function syncSoon(delay = 3000) {
  clearTimeout(timer);
  timer = setTimeout(async () => {
    try {
      if (!(await isLoggedIn())) return;
      await syncNow();
    } catch {
      // Settings shows the last successful sync time; nothing to interrupt the reader about.
    }
  }, delay);
}
