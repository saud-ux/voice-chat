import { FILES, ETAG } from './static-files.js';

export function serveStatic(request) {
  const { pathname } = new URL(request.url);
  const file = FILES[pathname];
  if (!file || (request.method !== 'GET' && request.method !== 'HEAD')) {
    return new Response('Not found', { status: 404 });
  }
  if (request.headers.get('If-None-Match') === ETAG) return new Response(null, { status: 304, headers: { ETag: ETAG } });
  return new Response(request.method === 'HEAD' ? null : file[0], {
    headers: {
      'content-type': file[1],
      'cache-control': 'no-cache',
      etag: ETAG,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin',
      'permissions-policy': 'microphone=(self), display-capture=(self)',
    },
  });
}
