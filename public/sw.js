// Amolnama service worker.
// Cache policy (P2-13/P3-11): allowlist only — same-origin static assets,
// HTML/manifest/icons, and Google Fonts. Everything else (Firebase/Auth/
// Firestore APIs, profile photos, future same-origin APIs) bypasses the
// cache entirely so money data can never be served stale.
const CACHE_NAME = 'amolnama-v2-cache-__BUILD_HASH__';
const MAX_CACHE_ENTRIES = 80;

const BASE_PATH = new URL(self.registration.scope).pathname.replace(/\/$/, '');
const withBase = (path) => `${BASE_PATH}${path}`;

// Define the core files needed for the app to load offline immediately
const CORE_ASSETS = [
  withBase('/'),
  withBase('/index.html'),
  withBase('/manifest.json'),
  withBase('/favicon.svg'),
  withBase('/icons.svg'),
  withBase('/icon-192.png'),
  withBase('/icon-512.png')
  // __INJECTED_ASSETS__
];

const STATIC_EXTENSIONS = /\.(?:js|css|png|jpe?g|svg|ico|webp|woff2?|ttf)$/i;
const FONT_HOSTS = new Set(['fonts.googleapis.com', 'fonts.gstatic.com']);

function isCacheable(request) {
  if (request.method !== 'GET') return false;
  let url;
  try { url = new URL(request.url); } catch (_) { return false; }
  if (!url.protocol.startsWith('http')) return false;

  // Google Fonts CSS + font files only
  if (FONT_HOSTS.has(url.hostname)) return true;

  // Same-origin allowlist
  if (url.origin !== self.location.origin) return false;
  if (request.mode === 'navigate') return true;
  const path = url.pathname;
  if (path === withBase('/') || path === withBase('/index.html')) return true;
  if (path === withBase('/manifest.json')) return true;
  if (path.startsWith(withBase('/assets/'))) return STATIC_EXTENSIONS.test(path);
  // Root-level icons/favicon only — not arbitrary same-origin GETs
  if (/^\/(?:icon-\d+\.png|favicon\.svg|icons\.svg)$/.test(path.slice(BASE_PATH.length))) return true;
  return false;
}

async function trimCache(cache) {
  try {
    const keys = await cache.keys();
    if (keys.length <= MAX_CACHE_ENTRIES) return;
    // Never evict the precached app shell (review H6): trim runtime entries
    // (fonts etc.) oldest-first, keep CORE_ASSETS.
    const corePaths = new Set(CORE_ASSETS.map(u => new URL(u, self.location.origin).pathname));
    const trimmable = keys.filter(k => !corePaths.has(new URL(k.url).pathname));
    const excess = keys.length - MAX_CACHE_ENTRIES;
    await Promise.all(trimmable.slice(0, excess).map(k => cache.delete(k)));
  } catch (err) {
    console.warn('SW: cache trim failed', err);
  }
}

async function putInCache(request, response) {
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(request, response);
    await trimCache(cache);
  } catch (err) {
    // Quota etc. must never break the response path
    console.warn('SW: cache.put failed', request.url, err);
  }
}

function isCacheableResponse(request, response) {
  if (!response) return false;
  if (response.status === 200 && (response.type === 'basic' || response.type === 'cors')) return true;
  // Opaque font responses
  try {
    return response.type === 'opaque' && FONT_HOSTS.has(new URL(request.url).hostname);
  } catch (_) { return false; }
}

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async cache => {
      // Fail install if the shell cannot be precached, rather than
      // prompting an update that breaks offline reload (review H6).
      await Promise.all(CORE_ASSETS.map(url => cache.add(url)));
      await trimCache(cache);
      // Force update: never leave staff on a stale bundle waiting for a
      // banner tap (Sumon roster fix deployed but old session kept running).
      await self.skipWaiting();
    })
  );
});

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', event => {
  event.waitUntil(
    (async () => {
      const cacheNames = await caches.keys();
      // Keep the previous build's cache: a page left open across deploy
      // may still request its hashed lazy chunks. Deleting it instantly
      // turned Cash Handover into a dynamic-import 404. Older than the
      // previous build is still cleaned up.
      const ours = cacheNames.filter(name => name.startsWith('amolnama-'));
      const previous = ours.filter(name => name !== CACHE_NAME).pop();
      await Promise.all(
        ours
          .filter(name => name !== CACHE_NAME && name !== previous)
          .map(name => caches.delete(name))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', event => {
  if (!isCacheable(event.request)) return; // network only, no respondWith

  const isNavigation = event.request.mode === 'navigate';
  const url = new URL(event.request.url);
  const isHtmlOrManifest = isNavigation
    || url.pathname === withBase('/index.html')
    || url.pathname === withBase('/manifest.json');

  if (isHtmlOrManifest) {
    // Network-first: fresh shell, cached shell offline
    event.respondWith(
      fetch(event.request)
        .then(response => {
          if (isCacheableResponse(event.request, response)) {
            event.waitUntil(putInCache(event.request, response.clone()));
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match(event.request)
            || await caches.match(withBase('/index.html'))
            || await caches.match(withBase('/'));
          return cached || new Response('Offline and no cached app shell.', {
            status: 503,
            statusText: 'Service Unavailable'
          });
        })
    );
    return;
  }

  // Stale-while-revalidate for hashed assets, icons and fonts
  event.respondWith(
    caches.open(CACHE_NAME).then(async cache => {
      // Fall back to the retained previous-build cache for hashed chunks
      // requested by a page opened before this deploy.
      const cached = await cache.match(event.request) || await caches.match(event.request);
      const network = fetch(event.request)
        .then(response => {
          if (isCacheableResponse(event.request, response)) {
            return putInCache(event.request, response.clone()).then(() => response);
          }
          return cached || response;
        })
        .catch(() => cached || new Response('Network error and resource not found in cache.', {
          status: 503,
          statusText: 'Service Unavailable'
        }));
      if (cached) {
        event.waitUntil(network.catch(() => {}));
        return cached;
      }
      return network;
    })
  );
});
