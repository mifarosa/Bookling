import { db } from './db.js';

/**
 * Google sign-in for a static site: Google Identity Services "token model" (no server, no secret).
 * Scopes:
 *  - drive.appdata  – a private app folder in the user's Drive, invisible in the Drive UI, used for sync
 *  - gmail.readonly – read e-mails so books sent to yourself as attachments can be imported
 */
export const SCOPES = [
  'https://www.googleapis.com/auth/drive.appdata',
  'https://www.googleapis.com/auth/gmail.readonly'
].join(' ');

const GIS_SRC = 'https://accounts.google.com/gsi/client';

let token = null;
let tokenExpiry = 0;
let tokenClient = null;
let gisPromise = null;

export class AuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AuthError';
  }
}

/** A client id baked in at build time wins; otherwise the one the user pasted into Settings. */
export async function getClientId() {
  const built = import.meta.env?.VITE_GOOGLE_CLIENT_ID;
  if (built) return built;
  return (await db.settings.get('googleClientId'))?.value || '';
}

export function hasBuiltInClientId() {
  return !!import.meta.env?.VITE_GOOGLE_CLIENT_ID;
}

export async function setClientId(value) {
  await db.settings.put({ key: 'googleClientId', value: value.trim() });
  tokenClient = null; // rebuilt with the new id on next use
}

export async function isConnected() {
  return !!(await db.settings.get('googleConnected'))?.value;
}

function loadGis() {
  if (globalThis.google?.accounts?.oauth2) return Promise.resolve();
  gisPromise ??= new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = GIS_SRC;
    el.async = true;
    el.onload = () => resolve();
    el.onerror = () => {
      gisPromise = null;
      reject(new AuthError('Google servisine ulaşılamadı (çevrimdışı olabilirsin).'));
    };
    document.head.append(el);
  });
  return gisPromise;
}

/**
 * Gets an access token. `interactive: true` may open Google's consent popup (call it from a click);
 * otherwise it only succeeds if Google can hand one out silently.
 */
export async function connect({ interactive = true } = {}) {
  if (token && Date.now() < tokenExpiry - 60_000) return token;

  const clientId = await getClientId();
  if (!clientId) throw new AuthError('Önce Google istemci kimliğini (Client ID) gir.');
  await loadGis();

  const consented = await isConnected();
  const result = await new Promise((resolve, reject) => {
    tokenClient = globalThis.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPES,
      callback: (resp) => (resp.error ? reject(new AuthError(describe(resp))) : resolve(resp)),
      error_callback: (err) => reject(new AuthError(describe(err)))
    });
    tokenClient.requestAccessToken({ prompt: interactive && !consented ? 'consent' : '' });
  });

  token = result.access_token;
  tokenExpiry = Date.now() + (Number(result.expires_in) || 3600) * 1000;
  if (!consented) await db.settings.put({ key: 'googleConnected', value: true });
  return token;
}

function describe(err) {
  const code = err?.error || err?.type || '';
  if (code === 'popup_closed' || code === 'access_denied') return 'Google girişi tamamlanmadı.';
  if (code === 'popup_failed_to_open') return 'Giriş penceresi açılamadı; açılır pencerelere izin ver.';
  if (code === 'interaction_required' || code === 'immediate_failed') return 'Yeniden giriş gerekiyor.';
  return `Google girişi başarısız${code ? ` (${code})` : ''}.`;
}

export function hasValidToken() {
  return !!token && Date.now() < tokenExpiry - 60_000;
}

export async function disconnect() {
  const t = token;
  token = null;
  tokenExpiry = 0;
  await db.settings.put({ key: 'googleConnected', value: false });
  await db.settings.delete('lastSyncAt');
  try {
    if (t && globalThis.google?.accounts?.oauth2) globalThis.google.accounts.oauth2.revoke(t, () => {});
  } catch {
    // Revoking is best-effort; the local flag is what matters.
  }
}

/** fetch() with the bearer token; maps 401/403 to an AuthError so callers can prompt to reconnect. */
export async function googleFetch(url, init = {}, { interactive = false } = {}) {
  const t = await connect({ interactive });
  let res;
  try {
    res = await fetch(url, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${t}` } });
  } catch {
    throw new Error('Google\'a ulaşılamadı (çevrimdışı olabilirsin).');
  }
  if (res.status === 401) {
    token = null;
    throw new AuthError('Google oturumun sona erdi; yeniden bağlan.');
  }
  if (res.status === 403) {
    const body = await res.text().catch(() => '');
    if (/insufficient|scope/i.test(body)) throw new AuthError('Gerekli izinler verilmemiş; bağlantıyı kesip yeniden bağlan.');
    throw new Error(`Google erişimi reddetti (403). ${body.slice(0, 160)}`);
  }
  if (!res.ok) throw new Error(`Google hatası (${res.status}).`);
  return res;
}
