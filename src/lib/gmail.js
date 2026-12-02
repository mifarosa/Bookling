import { db } from './db.js';
import { googleFetch } from './google.js';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';

/** Mails with an EPUB/TXT attached; the user can narrow it in Settings (e.g. `label:bookling`). */
export const DEFAULT_QUERY = 'has:attachment (filename:epub OR filename:txt)';
const BOOK_NAME = /\.(epub|txt)$/i;

/** Walks a Gmail message payload and returns its downloadable EPUB/TXT attachments. */
export function findAttachments(payload) {
  const found = [];
  const walk = (part) => {
    if (!part) return;
    if (part.filename && BOOK_NAME.test(part.filename) && part.body?.attachmentId) {
      found.push({
        filename: part.filename,
        mimeType: part.mimeType,
        attachmentId: part.body.attachmentId,
        size: part.body.size ?? 0
      });
    }
    for (const child of part.parts ?? []) walk(child);
  };
  walk(payload);
  return found;
}

export function header(payload, name) {
  const h = (payload?.headers ?? []).find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h?.value ?? '';
}

/** Gmail returns attachment data as base64url. */
export function decodeBase64Url(data) {
  const b64 = data.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export const importKey = (messageId, filename) => `${messageId}:${filename}`;

export async function getImportedKeys() {
  return new Set((await db.settings.get('gmailImported'))?.value ?? []);
}

export async function markImported(key) {
  const keys = await getImportedKeys();
  keys.add(key);
  await db.settings.put({ key: 'gmailImported', value: [...keys] });
}

export async function getQuery() {
  return (await db.settings.get('gmailQuery'))?.value || DEFAULT_QUERY;
}

export async function setQuery(value) {
  await db.settings.put({ key: 'gmailQuery', value: value.trim() || DEFAULT_QUERY });
}

/**
 * Lists recent mails with book attachments.
 * @returns {Promise<Array<{id:string, subject:string, from:string, date:string, attachments:Array}>>}
 */
export async function listBookEmails({ query, max = 20, interactive = false } = {}) {
  const q = new URLSearchParams({ q: query || (await getQuery()), maxResults: String(max) });
  const list = await (await googleFetch(`${API}/messages?${q}`, {}, { interactive })).json();

  const messages = await Promise.all(
    (list.messages ?? []).map(async ({ id }) => {
      const m = await (await googleFetch(`${API}/messages/${id}?format=full`, {}, { interactive })).json();
      return {
        id,
        subject: header(m.payload, 'Subject') || '(konu yok)',
        from: header(m.payload, 'From'),
        date: header(m.payload, 'Date'),
        attachments: findAttachments(m.payload)
      };
    })
  );
  return messages.filter((m) => m.attachments.length);
}

export async function fetchAttachmentFile(messageId, attachment, { interactive = false } = {}) {
  const res = await googleFetch(
    `${API}/messages/${messageId}/attachments/${attachment.attachmentId}`,
    {},
    { interactive }
  );
  const { data } = await res.json();
  return new File([decodeBase64Url(data)], attachment.filename, { type: attachment.mimeType });
}
