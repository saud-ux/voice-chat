import { FILES, ETAG } from './static-files.js';

const decoded = new Map();
function bodyOf(pathname, file) {
  if (!file[2]) return file[0];
  if (!decoded.has(pathname)) decoded.set(pathname, Uint8Array.from(atob(file[0]), (c) => c.charCodeAt(0)));
  return decoded.get(pathname);
}

export function serveStatic(request) {
  const { pathname } = new URL(request.url);
  const file = FILES[pathname];
  if (!file || (request.method !== 'GET' && request.method !== 'HEAD')) {
    return new Response('Not found', { status: 404 });
  }
  if (request.headers.get('If-None-Match') === ETAG) return new Response(null, { status: 304, headers: { ETag: ETAG } });
  const vendor = pathname.startsWith('/vendor/');
  return new Response(request.method === 'HEAD' ? null : bodyOf(pathname, file), {
    headers: {
      'content-type': file[1],
      'cache-control': vendor ? 'public, max-age=86400' : 'no-cache',
      etag: ETAG,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin',
      'permissions-policy': 'microphone=(self), display-capture=(self)',
    },
  });
}
