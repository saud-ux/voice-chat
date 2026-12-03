// Checks that our Web Push encryption and VAPID signature decode the way a browser would.
// Usage: node test/push.test.mjs
import { encryptPayload, vapidAuth, b64u } from '../src/push.js';
import { makeSubscription, receive } from './push-receiver.mjs';

const vapid = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
const jwk = await crypto.subtle.exportKey('jwk', vapid.privateKey);
const sub = await makeSubscription('https://push.example.com/send/abc');
const text = JSON.stringify({ title: 'مجلس سعود', body: 'فهد دخل لعب ١' });
const body = await encryptPayload(sub.json, text);
const headers = { 'content-encoding': 'aes128gcm', authorization: await vapidAuth(sub.json.endpoint, jwk, 'https://example.com') };
const got = await receive(sub, headers, body);
let failures = 0;
const check = (ok, label) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); if (!ok) failures++; };
check(got.payload === text, 'payload decrypts to the original text');
check(got.jwt.aud === 'https://push.example.com', 'VAPID audience is the push service origin');
check(got.jwt.exp > Date.now() / 1000, 'VAPID token not expired');
let tampered = false;
try { body[body.length - 1] ^= 1; await receive(sub, headers, body); } catch { tampered = true; }
check(tampered, 'tampered message is rejected');

// RFC 8291 section 5 worked example: fixed keys and salt must give exactly the published bytes.
const asPub = b64u.decode('BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8');
const jwkOf = (pub, d) => ({ kty: 'EC', crv: 'P-256', x: b64u.encode(pub.slice(1, 33)), y: b64u.encode(pub.slice(33)), d });
const local = {
  privateKey: await crypto.subtle.importKey('jwk', jwkOf(asPub, 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'), { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']),
  publicKey: await crypto.subtle.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, true, []),
};
const rfc = await encryptPayload(
  { keys: { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' } },
  'When I grow up, I want to be a watermelon',
  { local, salt: b64u.decode('DGv6ra1nlYgDCS1FRnbzlw') },
);
check(
  b64u.encode(rfc) === 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
  'matches the RFC 8291 worked example byte for byte',
);
process.exit(failures ? 1 : 0);
