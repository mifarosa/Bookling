// Web Push without a library: payload-less pushes only need a VAPID (RFC 8292) JWT, which Web Crypto can sign.
const enc = new TextEncoder();

export function b64u(bytes) {
  const arr = new Uint8Array(bytes);
  let s = '';
  for (const b of arr) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Headers for a push request to `endpoint`, signed with the server's VAPID private key (JWK). */
export async function vapidHeaders(endpoint, { publicKey, privateJwk, subject }, now = Date.now()) {
  const header = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = b64u(
    enc.encode(
      JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })
    )
  );
  const key = await crypto.subtle.importKey('jwk', privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  // Web Crypto emits the raw r||s signature, which is exactly what JWS ES256 expects.
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${header}.${payload}`));
  return { Authorization: `vapid t=${header}.${payload}.${b64u(sig)}, k=${publicKey}`, TTL: '14400', Urgency: 'normal' };
}
