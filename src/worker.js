import { Majlis, IMG_MAX, FILE_MAX, FILE_PART } from './majlis.js';
import { serveStatic } from './static.js';
import { publicKeyOf } from './push.js';

export { Majlis };

const SFU_BASE = 'https://rtc.live.cloudflare.com/v1';
const MAX_BODY = 256 * 1024;

// Only these SFU operations may be proxied from the browser.
const SFU_ROUTES = [
  { method: 'POST', re: /^sessions\/new$/ },
  { method: 'POST', re: /^sessions\/[A-Za-z0-9_-]{1,128}\/tracks\/new$/ },
  { method: 'PUT', re: /^sessions\/[A-Za-z0-9_-]{1,128}\/renegotiate$/ },
  { method: 'PUT', re: /^sessions\/[A-Za-z0-9_-]{1,128}\/tracks\/close$/ },
];

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    const majlis = () => env.MAJLIS.get(env.MAJLIS.idFromName('main'));

    if (path === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
      return majlis().fetch(request);
    }

    // Chat pictures, voice messages and private files: upload (POST /api/img) and view (GET /api/img/<id>).
    if (path === '/api/img' && request.method === 'POST') {
      const max = url.searchParams.get('kind') === 'file' ? FILE_MAX : IMG_MAX;
      if (Number(request.headers.get('content-length') || max + 1) > max) return json({ error: 'too_large' }, 413);
      return majlis().fetch(request);
    }
    if (/^\/api\/img\/[0-9a-f-]{36}$/.test(path) && (request.method === 'GET' || request.method === 'HEAD')) {
      // Always asked with GET, so the answer about a big file has its body even for a HEAD request.
      const res = await majlis().fetch(new Request(request.url, { headers: request.headers }));
      // Big files live in the R2 bucket: the Durable Object says where, the bytes come straight from there.
      if (res.ok && res.headers.get('content-type')?.startsWith('application/json')) return serveBigFile(request, env, await res.json());
      return res;
    }

    // Big files in private messages: start, send each piece, finish (or cancel). See startBigFile in majlis.js.
    if (path === '/api/file/start' && request.method === 'POST') return majlis().fetch(request);
    if (/^\/api\/file\/[0-9a-f-]{36}\/(done|abort)$/.test(path) && request.method === 'POST') {
      if (Number(request.headers.get('content-length') || 0) > 20000) return json({ error: 'too_large' }, 413);
      return majlis().fetch(request);
    }
    const part = path.match(/^\/api\/file\/([0-9a-f-]{36})\/part\/(\d{1,4})$/);
    if (part && request.method === 'PUT') return uploadPart(request, env, majlis, part[1], Number(part[2]));

    // Saud's admin key → his own account's token.
    if (path === '/api/owner' && request.method === 'POST') {
      if (Number(request.headers.get('content-length') || 0) > 2000) return json({ error: 'too_large' }, 413);
      return majlis().fetch(request);
    }

    // The group link: everyone's names, for whoever has that link.
    if (path === '/api/group' && request.method === 'POST') {
      if (Number(request.headers.get('content-length') || 0) > 2000) return json({ error: 'too_large' }, 413);
      return majlis().fetch(request);
    }

    // Public half of the key that signs notifications.
    if (path === '/api/push/key') {
      let key = null;
      try { key = env.VAPID_PRIVATE_JWK ? publicKeyOf(JSON.parse(env.VAPID_PRIVATE_JWK)) : null; } catch {}
      return json({ key });
    }

    if (path === '/api/health') {
      return json({
        ok: true,
        sfu: Boolean(env.SFU_APP_ID && env.SFU_APP_SECRET),
        turn: Boolean(env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN),
        push: Boolean(env.VAPID_PRIVATE_JWK),
      });
    }

    if (path === '/api/ice') return iceServers(env);

    if (path.startsWith('/api/sfu/')) {
      // Voice is only for people with an account.
      const check = await majlis().fetch(new Request('https://majlis/api/check', { headers: { 'x-majlis-token': request.headers.get('x-majlis-token') || '' } }));
      if (!(await check.json()).ok) return json({ errorCode: 'forbidden', errorDescription: 'No account' }, 403);
      return proxySfu(request, env, path.slice('/api/sfu/'.length));
    }

    if (path.startsWith('/api/')) return json({ error: 'not_found' }, 404);

    // Private links: …/دخول/<token> (or …/in/<token>) open the site, which keeps the token on the device.
    // The group link …/شلة/<code> (or …/all/<code>) opens the same page, which shows everyone's names.
    const decodedPath = (() => { try { return decodeURIComponent(path); } catch { return path; } })();
    if (/^\/(in|دخول|all|شلة)\/[a-z0-9-]{1,40}\/?$/.test(decodedPath) && (request.method === 'GET' || request.method === 'HEAD')) {
      const res = serveStatic(new Request(new URL('/', url), { method: request.method, headers: request.headers }));
      const out = new Response(res.body, res);
      out.headers.set('referrer-policy', 'no-referrer');
      return out;
    }

    return serveStatic(request);
  },
};

// One piece of a big file, straight into the bucket. The Durable Object only checks it may go up,
// so a big upload never holds up the chat.
async function uploadPart(request, env, majlis, id, n) {
  if (!env.FILES) return json({ error: 'no_storage' }, 503);
  if (Number(request.headers.get('content-length') || FILE_PART + 1) > FILE_PART) return json({ error: 'too_large' }, 413);
  const auth = await majlis().fetch(new Request(`https://majlis/api/file/${id}/auth`, {
    method: 'POST', headers: { 'x-majlis-token': request.headers.get('x-majlis-token') || '' },
  }));
  if (!auth.ok) return json({ error: 'not_allowed' }, auth.status);
  const { key, uploadId, size, partSize } = await auth.json();
  const count = Math.ceil(size / partSize);
  if (!(n >= 1 && n <= count)) return json({ error: 'bad_part' }, 400);
  // Every piece is exactly partSize long, except the last (R2 needs that, and it holds the sender to the size they said).
  const want = n < count ? partSize : size - partSize * (count - 1);
  if (Number(request.headers.get('content-length')) !== want || !request.body) return json({ error: 'bad_length', want }, 400);
  try {
    const up = await env.FILES.resumeMultipartUpload(key, uploadId).uploadPart(n, request.body);
    return json({ partNumber: up.partNumber, etag: up.etag });
  } catch (err) {
    console.warn('r2 part', err);
    return json({ error: 'part_failed' }, 500);
  }
}

// Downloads a big file from the bucket: always as a download (never opened in the site), under its
// name, and in byte ranges so a broken download can pick up where it stopped.
async function serveBigFile(request, env, { r2: key, name }) {
  if (!env.FILES || !key) return new Response('Not found', { status: 404 });
  // One byte range ("bytes=a-b", "bytes=a-" or "bytes=-n"); anything else gets the whole file.
  const m = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');
  let range;
  if (m && m[1]) range = m[2] ? { offset: Number(m[1]), length: Math.max(0, Number(m[2]) - Number(m[1]) + 1) } : { offset: Number(m[1]) };
  else if (m && m[2]) range = { suffix: Number(m[2]) };
  const headers = new Headers({
    'content-type': 'application/octet-stream',
    'cache-control': 'private, max-age=86400',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'accept-ranges': 'bytes',
    'content-disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\%]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
  });
  let obj;
  if (range) {
    const info = await env.FILES.head(key);
    if (!info) return new Response('Not found', { status: 404 });
    const size = info.size;
    const start = 'suffix' in range ? Math.max(0, size - range.suffix) : range.offset;
    const end = 'length' in range ? Math.min(size, start + range.length) - 1 : size - 1;
    if (start >= size || end < start) {
      headers.set('content-range', `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
    obj = await env.FILES.get(key, { range: { offset: start, length: end - start + 1 } });
    if (!obj) return new Response('Not found', { status: 404 });
    headers.set('content-range', `bytes ${start}-${end}/${size}`);
    headers.set('content-length', String(end - start + 1));
  } else {
    obj = await env.FILES.get(key);
    if (!obj) return new Response('Not found', { status: 404 });
    headers.set('content-length', String(obj.size));
  }
  headers.set('etag', obj.httpEtag);
  return new Response(request.method === 'HEAD' ? null : obj.body, { status: range ? 206 : 200, headers });
}

async function iceServers(env) {
  const fallback = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:53'] }];
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return json({ iceServers: fallback });
  try {
    const res = await fetch(`${SFU_BASE}/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: 86400 }),
    });
    if (!res.ok) throw new Error(`TURN ${res.status}`);
    const data = await res.json();
    // Browsers warn about port 53 TURN URLs; drop them.
    const servers = (data.iceServers || []).map((s) => ({
      ...s,
      urls: [].concat(s.urls).filter((u) => !/:53(\?|$)/.test(u)),
    }));
    return json({ iceServers: servers });
  } catch (err) {
    console.error('TURN credential error', err);
    return json({ iceServers: fallback });
  }
}

async function proxySfu(request, env, subpath) {
  if (!env.SFU_APP_ID || !env.SFU_APP_SECRET) return json({ errorCode: 'not_configured', errorDescription: 'SFU is not configured' }, 503);
  const route = SFU_ROUTES.find((r) => r.method === request.method && r.re.test(subpath));
  if (!route) return json({ errorCode: 'forbidden', errorDescription: 'Operation not allowed' }, 403);

  let body;
  if (request.method !== 'GET') {
    body = await request.text();
    if (body.length > MAX_BODY) return json({ errorCode: 'too_large' }, 413);
    if (body === '') body = undefined;
  }

  const res = await fetch(`${SFU_BASE}/apps/${env.SFU_APP_ID}/${subpath}`, {
    method: request.method,
    headers: { Authorization: `Bearer ${env.SFU_APP_SECRET}`, 'Content-Type': 'application/json' },
    body,
  });
  return new Response(res.body, {
    status: res.status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
