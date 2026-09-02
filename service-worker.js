/* ============================================================
   Wedbook Service Worker
   ------------------------------------------------------------
   Strategy:
   1. Cache-first   -> static CDN assets only
                       (Google Fonts, Font Awesome, Leaflet, qrcodejs)
   2. Network-only  -> ALL Firebase requests (never cached)
   3. Network-first -> HTML pages (cached fallback when offline)
   ============================================================ */

const CACHE_NAME = 'wedbook-static-v1';

/* Precached on install: used by every page in the app.
   Leaflet / qrcodejs are cached on first use (runtime cache-first). */
const PRECACHE_URLS = [
  'https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600;700&family=Open+Sans:wght@400;600&display=swap',
  'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.0/css/all.min.css'
];

/* Static CDN hosts eligible for cache-first */
const STATIC_CDN_HOSTS = [
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'cdnjs.cloudflare.com',
  'unpkg.com'
];

/* Firebase hosts that must NEVER touch the cache */
const FIREBASE_HOSTS = [
  'www.gstatic.com',                 // Firebase SDK scripts (firebasejs)
  'firestore.googleapis.com',        // Firestore API
  'identitytoolkit.googleapis.com',  // Auth API
  'securetoken.googleapis.com',      // Token refresh
  'firebasestorage.googleapis.com',
  'firebaseio.com'
];

/* Friendly offline fallback page (inline - loads even with empty cache) */
const OFFLINE_PAGE = '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1.0">' +
  '<title>Wedbook - Offline</title><style>' +
  'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;' +
  'background:#FFF5F7;color:#333333;font-family:sans-serif;text-align:center;padding:24px}' +
  'h1{font-size:22px;margin:0 0 8px}p{font-size:14px;color:#666666;margin:0;line-height:1.6}' +
  '</style></head><body><div><h1>You are offline</h1>' +
  '<p>Please check your internet connection and try again.</p></div></body></html>';

/* ---------- install: precache static CDN assets ---------- */
self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(function (cache) {
        /* add() fetches + stores each URL; allSettled keeps the install
           resilient if one CDN is briefly unavailable */
        return Promise.allSettled(PRECACHE_URLS.map(function (url) {
          return cache.add(url);
        }));
      })
      .then(function () {
        return self.skipWaiting();
      })
  );
});

/* ---------- activate: purge old caches ---------- */
self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys()
      .then(function (names) {
        return Promise.all(names.map(function (name) {
          if (name !== CACHE_NAME) { return caches.delete(name); }
        }));
      })
      .then(function () {
        return self.clients.claim();
      })
  );
});

/* ---------- helpers ---------- */
function isFirebaseRequest(url) {
  return FIREBASE_HOSTS.indexOf(url.hostname) !== -1;
}

function isStaticCdnAsset(url) {
  return !isFirebaseRequest(url) && STATIC_CDN_HOSTS.indexOf(url.hostname) !== -1;
}

function isHtmlRequest(request) {
  if (request.mode === 'navigate' || request.destination === 'document') { return true; }
  return (request.headers.get('accept') || '').indexOf('text/html') !== -1;
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) { return cached; }
  try {
    const response = await fetch(request);
    if (response && response.ok) {
      cache.put(request, response.clone());
    }
    return response;
  } catch (err) {
    return new Response('Offline: asset not available', {
      status: 503,
      statusText: 'Offline'
    });
  }
}

async function networkFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (response && response.ok &&
        new URL(request.url).origin === self.location.origin) {
      cache.put(request, response.clone());
    }
    return response;
  } catch (err) {
    const cached = await cache.match(request);
    if (cached) { return cached; }
    return new Response(OFFLINE_PAGE, {
      status: 503,
      statusText: 'Offline',
      headers: { 'Content-Type': 'text/html; charset=utf-8' }
    });
  }
}

/* ---------- fetch ---------- */
self.addEventListener('fetch', function (event) {
  const request = event.request;

  /* Only intercept safe GETs; uploads/deletes are always live */
  if (request.method !== 'GET') { return; }

  let url;
  try {
    url = new URL(request.url);
  } catch (err) {
    return;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') { return; }

  /* 2) Firebase -> network-only (never cached) */
  if (isFirebaseRequest(url)) { return; }

  /* 1) Static CDN asset -> cache-first */
  if (isStaticCdnAsset(url)) {
    event.respondWith(cacheFirst(request));
    return;
  }

  /* 3) HTML page -> network-first with cached fallback */
  if (isHtmlRequest(request)) {
    event.respondWith(networkFirst(request));
  }
});
