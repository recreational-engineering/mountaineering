const CACHE_NAME = 'mt-offline-v6';

const APP_SHELL = ['./', './index.html', './manifest.webmanifest'];

const CACHEABLE_HOSTS = [
  'a.tile.opentopomap.org',
  'b.tile.opentopomap.org',
  'c.tile.opentopomap.org',
  'tile.opentopomap.org',
  'server.arcgisonline.com',
  'wmts.geo.admin.ch',
  'tiles.mapterhorn.com',
  's3.amazonaws.com',
  'tiles.openfreemap.org',
  'api.open-meteo.com',
  'geocoding-api.open-meteo.com',
  'static.avalanche.report',
  'avalanche.report',
  'aws.slf.ch',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL).catch(() => undefined))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

function isCacheableRequest(request) {
  if (request.method !== 'GET') return false;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;

  // Same-origin app shell & static assets
  // The app keeps the forecast files of the last view and of offline areas itself
  if (url.origin === self.location.origin) return !url.pathname.includes('/forecast/');

  // Scope S3 caching strictly to the public AWS Terrain DEM bucket
  if (url.hostname === 's3.amazonaws.com') {
    return url.pathname.startsWith('/elevation-tiles-prod/');
  }

  // Map tiles, DEM tiles, weather & avalanche JSON feeds
  return CACHEABLE_HOSTS.includes(url.hostname);
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (!isCacheableRequest(request)) return;

  // Strict network-first with cache fallback
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok && response.type !== 'opaque') {
          const clone = response.clone();
          caches
            .open(CACHE_NAME)
            .then((cache) => cache.put(request, clone))
            .catch(() => {
              // Ignore quota errors
            });
        }
        return response;
      })
      .catch(async (err) => {
        if (request.signal?.aborted || (err && err.name === 'AbortError')) {
          throw err;
        }
        const cached = await caches.match(request);
        if (cached) return cached;

        if (request.mode === 'navigate') {
          const fallbackShell = await caches.match('./index.html');
          if (fallbackShell) return fallbackShell;
          return new Response('Offline and not cached', {
            status: 503,
            statusText: 'Service Unavailable',
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        throw err;
      })
  );
});
