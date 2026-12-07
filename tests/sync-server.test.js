// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gunzipSync } from 'node:zlib';
import { createApp } from '../server/src/app.js';
import { openDb } from '../server/src/db.js';
import { ensureVapid } from '../server/src/vapid.js';
import { db, ensureSeedData, saveTerm } from '../src/lib/db.js';
import { login, register, logout, getAccount } from '../src/lib/account.js';
import { syncNow } from '../src/lib/sync.js';
import { parseText } from '../src/lib/importers/txt.js';

// The catalog serves an EPUB in real life; the EPUB parser needs a DOM, so hand back plain text instead.
vi.mock('../src/lib/importers/index.js', async (orig) => ({ ...(await orig()), parseFile: async () => parseText(Array.from({ length: 30 }, (_, i) => `Paragraph ${i} ` + 'word '.repeat(40)).join('\n\n'), 'Catalog Book') }));

// The real server handler, wired in place of fetch(): the whole client <-> server path without sockets.
async function installServer(config) {
  const sdb = openDb(':memory:');
  const catalog = async () => new Response(Buffer.from('epub-bytes'), { status: 200 });
  const app = createApp({ db: sdb, vapid: await ensureVapid(sdb, 'mailto:t@example.com'), config, fetchFn: catalog });
  vi.stubGlobal('fetch', async (url, init = {}) => {
    const u = new URL(url);
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    let body = init.body ?? '';
    body = typeof body === 'string' ? Buffer.from(body) : Buffer.from(body);
    const out = await app.handle({ method: init.method ?? 'GET', path: u.pathname + u.search, headers, body, ip: '1.2.3.4' });
    let payload = Buffer.isBuffer(out.body) ? out.body : Buffer.from(out.body);
    if (out.headers['Content-Encoding'] === 'gzip') payload = gunzipSync(payload); // browsers do this for us
    return new Response(out.status === 204 ? null : payload, { status: out.status, headers: out.headers });
  });
}

// Switching "devices" = swapping the whole local database.
const dump = async () => Object.fromEntries(await Promise.all(db.tables.map(async (t) => [t.name, await t.toArray()])));
async function restore(snapshot) {
  await db.delete();
  await db.open();
  for (const [name, rows] of Object.entries(snapshot)) await db.table(name).bulkPut(rows);
}

async function freshDevice() {
  await db.delete();
  await db.open();
  await ensureSeedData();
  await db.settings.put({ key: 'apiUrl', value: 'https://books.example' });
}

describe('sync through the server', () => {
  beforeEach(() => installServer());
  afterEach(() => vi.unstubAllGlobals());

  const addLocalBook = async (uid = 'book-1', extra = {}) => {
    const en = (await db.languages.toArray()).find((l) => l.name === 'English');
    const bookId = await db.books.add({ uid, title: 'Moby', languageId: en.id, pageCount: 2, currentPage: 1, lastOpenedAt: 5, ...extra });
    await db.pages.bulkAdd([
      { bookId, index: 0, paragraphs: ['Call me Ishmael.'] },
      { bookId, index: 1, paragraphs: ['Some years ago.'] }
    ]);
    return { en, bookId };
  };
  const serverBooks = async () =>
    (await (await fetch('https://books.example/books', { headers: { Authorization: `Bearer ${(await getAccount()).token}` } })).json()).books;

  it('relays a local book to a new device only when it asks, then forgets it', async () => {
    await freshDevice();
    await register('me@example.com', 'password1');
    const { en } = await addLocalBook();
    await saveTerm(en.id, 'ishmael', { status: 2, translation: 'x' });
    expect(await syncNow()).toMatchObject({ uploaded: 0, failed: [] }); // nobody wants it yet
    expect(await serverBooks()).toEqual([]);
    const device1 = await dump();

    await freshDevice(); // a second, empty device
    await login('me@example.com', 'password1');
    expect(await syncNow()).toMatchObject({ downloaded: 0 });
    expect((await db.settings.get('pendingBooks')).value.map((b) => b.title)).toEqual(['Moby']);
    expect((await db.terms.toArray()).map((t) => t.text)).toContain('ishmael'); // words come right away
    const device2 = await dump();

    await restore(device1); // the first device syncs again: it sees the request and uploads a short-lived copy
    expect(await syncNow()).toMatchObject({ uploaded: 1 });
    expect((await serverBooks())[0].expiresAt).toBeGreaterThan(Date.now());

    await restore(device2); // the second one picks it up, and the server forgets it
    expect(await syncNow()).toMatchObject({ downloaded: 1 });
    const got = await db.books.where('uid').equals('book-1').first();
    expect(got.currentPage).toBe(1);
    expect((await db.pages.where('bookId').equals(got.id).sortBy('index')).map((p) => p.paragraphs[0])).toEqual(['Call me Ishmael.', 'Some years ago.']);
    expect(await serverBooks()).toEqual([]);
    expect((await db.settings.get('pendingBooks')).value).toEqual([]);
  });

  it('keeps a backup copy on the server and drops it when backup is switched off', async () => {
    await freshDevice();
    await register('me@example.com', 'password1');
    const { bookId } = await addLocalBook('kept', { backup: true });
    expect((await syncNow()).uploaded).toBe(1);
    expect((await serverBooks())[0]).toMatchObject({ uid: 'kept', expiresAt: null });
    await db.books.update(bookId, { backup: false });
    await syncNow();
    expect(await serverBooks()).toEqual([]);
  });

  it('downloads a free-catalog book again instead of relaying it', async () => {
    await freshDevice();
    await register('me@example.com', 'password1');
    await addLocalBook('cat-1', { source: { type: 'gutenberg', id: 1342 }, wordsPerPage: 250, pageCount: 1 });
    await syncNow();
    expect(await serverBooks()).toEqual([]);

    await freshDevice();
    await login('me@example.com', 'password1');
    const r = await syncNow();
    expect(r.downloaded).toBe(1);
    const got = await db.books.where('uid').equals('cat-1').first();
    expect(got).toMatchObject({ source: { type: 'gutenberg', id: 1342 } });
    expect(await db.pages.where('bookId').equals(got.id).count()).toBeGreaterThan(1);
    expect(r.failed[0]).toMatch(/katalogdaki metin değişmiş/i); // page count differs from the stub's
  });

  it('propagates a deletion and signs out cleanly', async () => {
    await freshDevice();
    await register('me@example.com', 'password1');
    const en = (await db.languages.toArray()).find((l) => l.name === 'English');
    await db.books.add({ uid: 'gone', title: 'G', languageId: en.id, pageCount: 1, currentPage: 0 });
    await syncNow();
    const { deleteBook } = await import('../src/lib/db.js');
    await deleteBook((await db.books.where('uid').equals('gone').first()).id);
    await syncNow();
    const list = await (await fetch('https://books.example/books', { headers: { Authorization: `Bearer ${(await getAccount()).token}` } })).json();
    expect(list.books).toEqual([]);
    await logout();
    expect(await getAccount()).toBeNull();
  });

  it('reports a full quota as a per-book message instead of failing the whole sync', async () => {
    await installServer({ quotaBytes: 2000 });
    await freshDevice();
    await register('me@example.com', 'password1');
    const en = (await db.languages.toArray()).find((l) => l.name === 'English');
    const bookId = await db.books.add({ uid: 'big', title: 'Big', languageId: en.id, pageCount: 1, currentPage: 0, backup: true });
    await db.pages.add({ bookId, index: 0, paragraphs: Array.from({ length: 400 }, (_, i) => `random ${Math.random()} ${i}`) });
    const r = await syncNow();
    expect(r.uploaded).toBe(0);
    expect(r.failed[0]).toMatch(/Big: .*kota/);
  });
});
