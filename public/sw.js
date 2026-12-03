// Service worker: lets the site install as an app, opens offline with the last
// copy of the page, and shows "X joined" notifications.
const CACHE = 'majlis-v13';
const SHELL = ['/', '/css/app.css', '/js/app.js', '/js/sfu.js', '/js/audio.js', '/js/mic.js', '/js/cards.js', '/js/card-fx.js', '/css/cards.css', '/css/motion.css', '/favicon.svg', '/manifest.webmanifest', '/icons/icon-192.png'];

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(Promise.all([
    self.clients.claim(),
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))),
  ]));
});

// Always try the network first so updates show up straight away; fall back to the saved copy.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  // The intro video loads in pieces; the browser handles that itself.
  if (req.headers.has('range') || url.pathname === '/intro.mp4') return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws' || url.pathname === '/sw.js') return;
  // Private links (…/دخول/<token>) are not kept in the saved copies.
  if (/^\/(in|%D8%AF%D8%AE%D9%88%D9%84)\//i.test(url.pathname)) return;
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(async () => (await caches.match(req, { ignoreSearch: true })) || (req.mode === 'navigate' ? caches.match('/') : Response.error())),
  );
});

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch {}
  e.waitUntil(self.registration.showNotification(d.title || 'DISAUD', {
    body: d.body || '',
    tag: d.tag || 'majlis',
    renotify: true,
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-96.png',
    dir: 'rtl',
    lang: 'ar',
    data: { room: d.room || null, dm: d.dm || null },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const room = e.notification.data?.room;
  const dm = e.notification.data?.dm;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = wins.find((w) => new URL(w.url).origin === self.location.origin);
    if (open) {
      await open.focus();
      if (room || dm) open.postMessage({ t: 'open', room, dm });
      return;
    }
    await self.clients.openWindow(dm ? `/?dm=${encodeURIComponent(dm)}` : room ? `/?room=${encodeURIComponent(room)}` : '/');
  })());
});
