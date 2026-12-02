// Run once:  node server/scripts/generate-vapid.mjs
import { webcrypto as crypto } from 'node:crypto';

const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const raw = Buffer.from(await crypto.subtle.exportKey('raw', publicKey)).toString('base64url');
const jwk = await crypto.subtle.exportKey('jwk', privateKey);

console.log('1) Put this in server/wrangler.toml as VAPID_PUBLIC_KEY:\n');
console.log(raw);
console.log('\n2) Store this as a secret (paste it when prompted by `npx wrangler secret put VAPID_PRIVATE_JWK`):\n');
console.log(JSON.stringify(jwk));
console.log('\nKeep the private key secret. Never commit it.');
