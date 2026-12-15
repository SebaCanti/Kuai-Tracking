// Kuai Tracking service worker (view link / PWA).
// Network-first for HTML/JS/CSS so GitHub Pages updates are not stuck on Mac/phone.
// Snapshots are cached under a stable URL (no ?t=) so offline / flaky github.io still opens.
// Never resolve respondWith(undefined) — that becomes TypeError: Failed to fetch in the page.
const CACHE = 'kuai-tracking-v275';
const DATA_CACHE = 'kuai-tracking-data-v1';
const SHELL = ['./', 'index.html', 'icon.svg', 'manifest.json', 'img/gesex.png', 'img/fruitcolor.jpg'];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE).then(c => c.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(
      keys.filter(k => k !== CACHE && k !== DATA_CACHE).map(k => caches.delete(k))
    )).then(() => self.clients.claim())
  );
});

function isAppShell(pathname) {
  return /\/(index\.html)?$/.test(pathname)
    || /\/(app|style|sw)\.(js|css)$/.test(pathname)
    || pathname.endsWith('/');
}

function isSnapshot(pathname) {
  return /\/data\/snapshot(-tracy)?\.json$/.test(pathname);
}

function snapshotKey(url) {
  return new Request(url.origin + url.pathname, { cache: 'reload' });
}

async function networkFirstShell(req) {
  try {
    const r = await fetch(req);
    if (r && r.ok) {
      const copy = r.clone();
      caches.open(CACHE).then(c => c.put(req, copy)).catch(() => { });
    }
    return r;
  } catch {
    const cached = await caches.match(req)
      || await caches.match('./')
      || await caches.match('index.html');
    if (cached) return cached;
    return new Response('Offline', { status: 503, statusText: 'Offline', headers: { 'Content-Type': 'text/plain' } });
  }
}

async function networkFirstSnapshot(req, url) {
  const key = snapshotKey(url);
  try {
    const r = await fetch(req);
    if (r && r.ok) {
      const copy = r.clone();
      caches.open(DATA_CACHE).then(c => c.put(key, copy)).catch(() => { });
      return r;
    }
    const cached = await caches.open(DATA_CACHE).then(c => c.match(key)).catch(() => null);
    if (cached) return cached;
    return r || new Response('{"error":"snapshot unavailable"}', {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch {
    const cached = await caches.open(DATA_CACHE).then(c => c.match(key)).catch(() => null);
    if (cached) return cached;
    return new Response('{"error":"offline"}', {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}

async function networkFirstOther(req) {
  try {
    const r = await fetch(req);
    if (r && r.ok && req.method === 'GET') {
      const copy = r.clone();
      caches.open(CACHE).then(c => c.put(req, copy)).catch(() => { });
    }
    return r;
  } catch {
    const cached = await caches.match(req);
    if (cached) return cached;
    return new Response('Offline', { status: 503, statusText: 'Offline', headers: { 'Content-Type': 'text/plain' } });
  }
}

self.addEventListener('message', e => {
  if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.pathname.startsWith('/api/')) return;

  if (isSnapshot(url.pathname)) {
    e.respondWith(networkFirstSnapshot(e.request, url));
    return;
  }

  if (isAppShell(url.pathname)) {
    e.respondWith(networkFirstShell(e.request));
    return;
  }

  e.respondWith(networkFirstOther(e.request));
});
