import { db, deviceId } from './db.js';
import { googleFetch } from './google.js';

/**
 * Library sync through the user's own Google Drive (hidden appDataFolder, so nothing shows up in
 * their Drive UI and no server of ours is involved).
 *
 *  - state.json        terms, reading progress, notes, reading log, deletions (merged on every sync)
 *  - book-<uid>.json   a book's pages; written once, never changed
 *
 * Merging is a union, so syncing twice, or from two devices at once, is safe.
 */

const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const STATE_FILE = 'state.json';
const bookFile = (uid) => `book-${uid}.json`;

// ---------------------------------------------------------------------------------------------
// Pure merge logic (unit-tested)
// ---------------------------------------------------------------------------------------------

export function emptyState() {
  return { v: 1, languages: [], terms: [], books: [], notes: [], readingLog: [], deletedBookUids: [], deletedTerms: {} };
}

const termKey = (t) => `${t.lang}|${t.text}`;
const noteKey = (n) => `${n.bookUid}|${n.pageIndex}|${n.paragraphIndex}`;

function newest(a, b, field = 'updatedAt') {
  return (b[field] ?? 0) > (a[field] ?? 0) ? b : a;
}

/** One canonical shape per book, so merging is idempotent. */
function normBook(b) {
  const out = { ...b, readSeconds: b.readSeconds ?? 0, resumeAnchor: b.resumeAnchor ?? null };
  if (out.finishedAt) out.finishedAt = Number(out.finishedAt);
  else delete out.finishedAt;
  return out;
}

/** Union of two states; the most recent edit wins per item. Neither input is modified. */
export function mergeStates(local = emptyState(), remote = emptyState()) {
  const out = emptyState();

  // Deletions first: they filter everything else.
  out.deletedBookUids = [...new Set([...(local.deletedBookUids ?? []), ...(remote.deletedBookUids ?? [])])];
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
        finishedAt: Math.max(prev.finishedAt ?? 0, b.finishedAt ?? 0),
        readSeconds: Math.max(prev.readSeconds ?? 0, b.readSeconds ?? 0)
      })
    );
  }
  out.books = [...books.values()];

  const notes = new Map();
  for (const n of [...(local.notes ?? []), ...(remote.notes ?? [])]) {
    if (deadBooks.has(n.bookUid)) continue;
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
    deletedTerms: Object.fromEntries(Object.entries(state.deletedTerms).sort())
  });
}

// ---------------------------------------------------------------------------------------------
// Local database <-> state
// ---------------------------------------------------------------------------------------------

export async function exportState() {
  const [languages, terms, books, notes, readingLog, dead, deadTerms] = await Promise.all([
    db.languages.toArray(),
    db.terms.toArray(),
    db.books.toArray(),
    db.notes.toArray(),
    db.readingLog.toArray(),
    db.settings.get('deletedBookUids'),
    db.settings.get('deletedTerms')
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
        readSeconds: b.readSeconds ?? 0
      })),
    notes: notes
      .filter((n) => bookUid.has(n.bookId))
      .map((n) => ({
        bookUid: bookUid.get(n.bookId),
        pageIndex: n.pageIndex,
        paragraphIndex: n.paragraphIndex,
        excerpt: n.excerpt,
        text: n.text,
        createdAt: n.createdAt ?? 0,
        updatedAt: n.updatedAt ?? 0
      })),
    readingLog: readingLog.map(({ key, date, device, seconds, pages }) => ({ key, date, device, seconds, pages })),
    deletedBookUids: dead?.value ?? [],
    deletedTerms: deadTerms?.value ?? {}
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
          readSeconds: b.readSeconds
        });
      }

      // Notes (only for books we have).
      const idByUid = new Map((await db.books.toArray()).map((b) => [b.uid, b.id]));
      for (const n of merged.notes) {
        const bookId = idByUid.get(n.bookUid);
        if (bookId == null) continue;
        const { bookUid, ...fields } = n;
        const existing = await db.notes
          .where({ bookId, pageIndex: n.pageIndex, paragraphIndex: n.paragraphIndex })
          .first();
        if (!existing) await db.notes.add({ ...fields, bookId });
        else if ((n.updatedAt ?? 0) > (existing.updatedAt ?? 0)) await db.notes.update(existing.id, fields);
      }

      await db.readingLog.bulkPut(merged.readingLog);
      await db.settings.put({ key: 'deletedBookUids', value: merged.deletedBookUids });
      await db.settings.put({ key: 'deletedTerms', value: merged.deletedTerms });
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
// Drive
// ---------------------------------------------------------------------------------------------

async function listFiles(opts) {
  const files = [];
  let pageToken = '';
  do {
    const q = new URLSearchParams({
      spaces: 'appDataFolder',
      pageSize: '1000',
      fields: 'nextPageToken,files(id,name)'
    });
    if (pageToken) q.set('pageToken', pageToken);
    const res = await googleFetch(`${DRIVE}/files?${q}`, {}, opts);
    const data = await res.json();
    files.push(...(data.files ?? []));
    pageToken = data.nextPageToken ?? '';
  } while (pageToken);
  return new Map(files.map((f) => [f.name, f.id]));
}

async function readJson(id, opts) {
  const res = await googleFetch(`${DRIVE}/files/${id}?alt=media`, {}, opts);
  return res.json();
}

async function writeJson(name, value, existingId, opts) {
  const body = JSON.stringify(value);
  if (existingId) {
    await googleFetch(
      `${UPLOAD}/files/${existingId}?uploadType=media`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body },
      opts
    );
    return;
  }
  const boundary = 'bookling' + Math.random().toString(36).slice(2);
  const meta = JSON.stringify({ name, parents: ['appDataFolder'], mimeType: 'application/json' });
  const multipart =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
    `--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
  await googleFetch(
    `${UPLOAD}/files?uploadType=multipart`,
    { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body: multipart },
    opts
  );
}

// ---------------------------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------------------------

let running = null;

/**
 * Full two-way sync. Pass `interactive: true` from a click (may show Google's popup); the automatic
 * background runs stay silent and simply fail with an AuthError when a sign-in is needed.
 * @returns {Promise<{downloaded:number, uploaded:number}>}
 */
export function syncNow({ interactive = false, onProgress = () => {} } = {}) {
  running ??= doSync({ interactive }, onProgress).finally(() => {
    running = null;
  });
  return running;
}

async function doSync(opts, onProgress) {
  await deviceId();
  onProgress('Drive taranıyor…');
  const files = await listFiles(opts);

  const remote = files.has(STATE_FILE) ? await readJson(files.get(STATE_FILE), opts) : emptyState();
  const local = await exportState();
  const merged = mergeStates(local, remote);
  const missing = await applyState(merged);

  let downloaded = 0;
  for (const meta of missing) {
    const id = files.get(bookFile(meta.uid));
    if (!id) continue; // the other device hasn't uploaded its pages yet
    onProgress(`İndiriliyor: ${meta.title}`);
    const { pages } = await readJson(id, opts);
    await addDownloadedBook(meta, pages);
    downloaded++;
  }

  let uploaded = 0;
  for (const b of await db.books.toArray()) {
    if (!b.uid || files.has(bookFile(b.uid))) continue;
    onProgress(`Yükleniyor: ${b.title}`);
    await writeJson(bookFile(b.uid), { uid: b.uid, pages: await pagesOf(b.id) }, null, opts);
    uploaded++;
  }

  // Drop uploaded pages of deleted books so Drive doesn't keep them forever.
  for (const uid of merged.deletedBookUids) {
    const id = files.get(bookFile(uid));
    if (id) await googleFetch(`${DRIVE}/files/${id}`, { method: 'DELETE' }, opts).catch(() => {});
  }

  // Write the final state back, only if it differs from what Drive already has.
  const finalState = await exportState();
  if (!files.has(STATE_FILE) || fingerprint(finalState) !== fingerprint(remote)) {
    onProgress('Kaydediliyor…');
    await writeJson(STATE_FILE, finalState, files.get(STATE_FILE), opts);
  }

  await db.settings.put({ key: 'lastSyncAt', value: Date.now() });
  return { downloaded, uploaded };
}

let timer = null;
/** Debounced silent background sync; errors (offline, sign-in needed) are swallowed on purpose. */
export function syncSoon(delay = 3000) {
  clearTimeout(timer);
  timer = setTimeout(async () => {
    try {
      if (!(await db.settings.get('googleConnected'))?.value) return;
      await syncNow({ interactive: false });
    } catch {
      // Settings shows the last successful sync time; nothing to interrupt the reader about.
    }
  }, delay);
}
