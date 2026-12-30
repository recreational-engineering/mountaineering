/** Pistes, routes and forecasts, also written by src/data/offline-store.ts, which must use the same name. */
const DATA_CACHE = 'mt-offline-v6';

/** The app itself. The build fills in every file and an id that changes with them (vite.config.ts). */
const APP_FILES = ['./', './index.html', './manifest.webmanifest'];
const APP_VERSION = 'dev';
const APP_CACHE = `mt-app-${APP_VERSION}`;

/** Map and terrain tiles are not here: the app keeps those in its own database. */
const CACHEABLE_HOSTS = [
  'api.open-meteo.com',
  'geocoding-api.open-meteo.com',
  'static.avalanche.report',
  'avalanche.report',
  'aws.slf.ch',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(APP_CACHE)
      .then((cache) => cache.addAll(APP_FILES))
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
            .filter((key) => key !== DATA_CACHE && key !== APP_CACHE)
            .map((key) => caches.delete(key))
        )
      )
      .then(dropOldMapTiles)
      .then(() => self.clients.claim())
  );
});

/** Earlier versions kept every map tile here a second time. */
async function dropOldMapTiles() {
  const cache = await caches.open(DATA_CACHE);
  const requests = await cache.keys();
  await Promise.all(
    requests.filter((request) => !isCacheableRequest(request)).map((request) => cache.delete(request))
  );
}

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

  // Weather & avalanche JSON feeds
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
            .open(DATA_CACHE)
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
        const cached = await caches.match(request, { ignoreVary: true });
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
