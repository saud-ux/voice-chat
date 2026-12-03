import { Majlis, IMG_MAX } from './majlis.js';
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

    // Chat pictures: upload (POST /api/img) and view (GET /api/img/<id>).
    if (path === '/api/img' && request.method === 'POST') {
      if (Number(request.headers.get('content-length') || IMG_MAX + 1) > IMG_MAX) return json({ error: 'too_large' }, 413);
      return majlis().fetch(request);
    }
    if (/^\/api\/img\/[0-9a-f-]{36}$/.test(path) && (request.method === 'GET' || request.method === 'HEAD')) {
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

    if (path.startsWith('/api/sfu/')) return proxySfu(request, env, path.slice('/api/sfu/'.length));

    if (path.startsWith('/api/')) return json({ error: 'not_found' }, 404);

    return serveStatic(request);
  },
};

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
