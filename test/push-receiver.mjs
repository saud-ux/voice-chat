// The browser side of Web Push, for tests: a subscription with its private key,
// and a decoder that checks the VAPID signature and decrypts the message.
import { b64u, concat, hkdf } from '../src/push.js';

const enc = new TextEncoder();

export async function makeSubscription(endpoint) {
  const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return {
    json: { endpoint, keys: { p256dh: b64u.encode(pub), auth: b64u.encode(auth) } },
    privateKey: keys.privateKey,
    pub,
    auth,
  };
}

/** Returns { payload, jwt } or throws if the signature or encryption is wrong. */
export async function receive(sub, headers, body) {
  body = new Uint8Array(body);
  if (headers['content-encoding'] !== 'aes128gcm') throw new Error('wrong content-encoding');
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(headers.authorization || '');
  if (!m) throw new Error('missing vapid header');
  const [h, p, s] = m[1].split('.');
  const vapidKey = await crypto.subtle.importKey('raw', b64u.decode(m[2]), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, vapidKey, b64u.decode(s), enc.encode(`${h}.${p}`));
  if (!ok) throw new Error('bad vapid signature');
  const jwt = JSON.parse(new TextDecoder().decode(b64u.decode(p)));

  const salt = body.slice(0, 16);
  const idlen = body[20];
  const asPublic = body.slice(21, 21 + idlen);
  const cipher = body.slice(21 + idlen);
  const asKey = await crypto.subtle.importKey('raw', asPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey }, sub.privateKey, 256));
  const ikm = await hkdf(sub.auth, secret, concat(enc.encode('WebPush: info\0'), sub.pub, asPublic), 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, cipher));
  let end = plain.length - 1;
  while (end >= 0 && plain[end] === 0) end--;
  if (plain[end] !== 2) throw new Error('missing record delimiter');
  return { payload: new TextDecoder().decode(plain.slice(0, end)), jwt };
}
