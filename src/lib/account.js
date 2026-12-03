import { db } from './db.js';

/**
 * The Bookling server account: one login for library sync, uploaded books and reading reminders.
 * The server address is baked in at build time (VITE_API_URL) or typed into Settings.
 */

export class AuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AuthError';
  }
}

export function hasBuiltInServer() {
  return !!import.meta.env?.VITE_API_URL;
}

export async function getApiUrl() {
  const v = import.meta.env?.VITE_API_URL || (await db.settings.get('apiUrl'))?.value || '';
  return v.trim().replace(/\/+$/, '');
}

export async function setApiUrl(value) {
  await db.settings.put({ key: 'apiUrl', value: value.trim().replace(/\/+$/, '') });
}

export async function getAccount() {
  const [token, email] = await Promise.all([db.settings.get('authToken'), db.settings.get('accountEmail')]);
  return token?.value ? { token: token.value, email: email?.value || '' } : null;
}

export async function isLoggedIn() {
  return !!(await getAccount());
}

async function saveSession({ token, user }) {
  await db.settings.bulkPut([
    { key: 'authToken', value: token },
    { key: 'accountEmail', value: user.email }
  ]);
}

async function clearSession() {
  await db.settings.bulkDelete(['authToken', 'accountEmail', 'lastSyncAt', 'syncRev']);
}

/**
 * fetch() against the Bookling server. Throws a user-readable Error for network problems and for
 * non-2xx answers (except statuses listed in `allow`); 401 clears the stored session.
 */
export async function apiFetch(path, init = {}, { auth = true, allow = [] } = {}) {
  const base = await getApiUrl();
  if (!base) throw new Error('Önce sunucu adresini gir.');
  const headers = { ...(init.headers ?? {}) };
  if (auth) {
    const account = await getAccount();
    if (!account) throw new AuthError('Giriş yapman gerekiyor.');
    headers.Authorization = `Bearer ${account.token}`;
  }
  let res;
  try {
    res = await fetch(base + path, { ...init, headers });
  } catch {
    throw new Error('Sunucuya ulaşılamadı (çevrimdışı olabilirsin).');
  }
  if (res.ok || allow.includes(res.status)) return res;
  const message = (await res.json().catch(() => null))?.error;
  if (res.status === 401 && auth) {
    await clearSession();
    throw new AuthError('Oturumun sona erdi; yeniden giriş yap.');
  }
  throw new Error(message || `Sunucu hata döndürdü (${res.status}).`);
}

const jsonInit = (body, method = 'POST') => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export async function register(email, password, invite) {
  const res = await apiFetch('/auth/register', jsonInit({ email, password, invite }), { auth: false });
  await saveSession(await res.json());
}

export async function login(email, password) {
  const res = await apiFetch('/auth/login', jsonInit({ email, password }), { auth: false });
  await saveSession(await res.json());
}

export async function logout() {
  try {
    await apiFetch('/auth/logout', { method: 'POST' });
  } catch {
    // Offline or already expired: the local session is what we drop.
  }
  await clearSession();
}

/** { email, usedBytes, quotaBytes } */
export async function fetchMe() {
  return (await (await apiFetch('/me')).json()).user;
}

export function formatBytes(n) {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}
