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
  let body = bodyOf(pathname, file);
  let status = 200;
  const extra = {};
  // Byte ranges for binary files: Safari won't play a video without them.
  const range = file[2] && /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('Range') || '');
  if (range && (range[1] || range[2])) {
    const size = body.length;
    let start = range[1] ? Number(range[1]) : size - Number(range[2]);
    let end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    start = Math.max(0, start);
    if (start > end || start >= size) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
    body = body.subarray(start, end + 1);
    status = 206;
    extra['content-range'] = `bytes ${start}-${end}/${size}`;
  }
  if (file[2]) extra['accept-ranges'] = 'bytes';
  return new Response(request.method === 'HEAD' ? null : body, {
    status,
    headers: {
      ...extra,
      'content-type': file[1],
      'cache-control': vendor ? 'public, max-age=86400' : 'no-cache',
      etag: ETAG,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin',
      'permissions-policy': 'microphone=(self), display-capture=(self)',
    },
  });
}
