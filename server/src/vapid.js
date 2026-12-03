// Web Push without a library: payload-less pushes only need a VAPID (RFC 8292) JWT, which Web Crypto can sign.
const enc = new TextEncoder();

export function b64u(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

/** Headers for a push request to `endpoint`, signed with the server's VAPID private key (JWK). */
export async function vapidHeaders(endpoint, { publicKey, privateJwk, subject }, now = Date.now()) {
  const header = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = b64u(
    enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject }))
  );
  const key = await crypto.subtle.importKey('jwk', privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  // Web Crypto emits the raw r||s signature, which is exactly what JWS ES256 expects.
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${header}.${payload}`));
  return { Authorization: `vapid t=${header}.${payload}.${b64u(sig)}, k=${publicKey}`, TTL: '14400', Urgency: 'normal' };
}

/** Generates the VAPID key pair on first start and keeps it in the database. */
export async function ensureVapid(db, subject) {
  const get = (k) => db.prepare('SELECT value FROM meta WHERE key = ?').get(k)?.value;
  let publicKey = get('vapid_public');
  let jwk = get('vapid_private');
  if (!publicKey || !jwk) {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    publicKey = b64u(await crypto.subtle.exportKey('raw', pair.publicKey));
    jwk = JSON.stringify(await crypto.subtle.exportKey('jwk', pair.privateKey));
    const put = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
    put.run('vapid_public', publicKey);
    put.run('vapid_private', jwk);
  }
  return { publicKey, privateJwk: JSON.parse(jwk), subject };
}
