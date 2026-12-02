const CACHE_BUILD_STAMP = '__COSGALLERY_SW_CACHE_VERSION__';
const CACHE_VERSION = CACHE_BUILD_STAMP.startsWith('__')
  ? 'cosgallery-dev'
  : `cosgallery-${CACHE_BUILD_STAMP}`;
const APP_SHELL_CACHE = `${CACHE_VERSION}-app-shell`;
const RUNTIME_CACHE = `${CACHE_VERSION}-runtime`;
const LOCALHOST_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const IS_LOCALHOST = LOCALHOST_HOSTNAMES.has(self.location.hostname);
const APP_SHELL_URLS = [
  '/',
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icon-180.png',
  '/icon-192.png',
  '/icon-512.png',
];

function hasNoCacheOrNoStore(headers) {
  const cacheControl = headers?.get?.('cache-control');
  if (!cacheControl) {
    return false;
  }

  return /\b(?:no-store|no-cache)\b/i.test(cacheControl);
}

function hasNoStore(headers) {
  const cacheControl = headers?.get?.('cache-control');
  if (!cacheControl) {
    return false;
  }

  return /\bno-store\b/i.test(cacheControl);
}

function isNetworkFirstPath(pathname) {
  return pathname === '/build-info.json' || pathname === '/sw.js';
}

function shouldBypassRuntimeCache(response) {
  return (
    !response.ok ||
    response.type === 'opaque' ||
    response.status === 206 ||
    response.headers.has('content-range') ||
    hasNoCacheOrNoStore(response.headers)
  );
}

self.addEventListener('install', (event) => {
  if (IS_LOCALHOST) {
    self.skipWaiting();
    return;
  }

  event.waitUntil(
    caches.open(APP_SHELL_CACHE).then((cache) => cache.addAll(APP_SHELL_URLS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== APP_SHELL_CACHE && key !== RUNTIME_CACHE)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') {
    return;
  }

  if (IS_LOCALHOST) {
    return;
  }

  const url = new URL(event.request.url);

  if (url.origin !== self.location.origin) {
    return;
  }

  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/thumbnails/') ||
    url.pathname.startsWith('/previews/') ||
    url.pathname.startsWith('/originals/') ||
    url.pathname.startsWith('/@') ||
    url.pathname.startsWith('/src/') ||
    event.request.headers.has('range')
  ) {
    return;
  }

  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request).catch(async () => {
        const cache = await caches.open(APP_SHELL_CACHE);
        return (await cache.match('/')) || Response.error();
      })
    );
    return;
  }

  if (isNetworkFirstPath(url.pathname) || hasNoCacheOrNoStore(event.request.headers)) {
    event.respondWith(
      fetch(event.request).catch(async () => {
        if (isNetworkFirstPath(url.pathname) || hasNoStore(event.request.headers)) {
          return Response.error();
        }
        const cached = await caches.match(event.request);
        if (cached && !hasNoStore(cached.headers)) {
          return cached;
        }
        return Response.error();
      })
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then(async (cachedResponse) => {
      if (cachedResponse && !hasNoCacheOrNoStore(cachedResponse.headers)) {
        return cachedResponse;
      }

      try {
        const response = await fetch(event.request);

        if (shouldBypassRuntimeCache(response)) {
          if (cachedResponse) {
            const cache = await caches.open(RUNTIME_CACHE);
            await cache.delete(event.request);
          }
          return response;
        }

        const cache = await caches.open(RUNTIME_CACHE);
        await cache.put(event.request, response.clone());
        return response;
      } catch {
        if (cachedResponse && !hasNoStore(cachedResponse.headers)) {
          return cachedResponse;
        }
        return Response.error();
      }
    })
  );
});
