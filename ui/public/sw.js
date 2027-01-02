// Service Worker for Shuttle pages (/desk, /queue, /thread, /channels, /map).
//
// Stale-while-revalidate for the shared pages.html shell (keyed by /desk so
// warming one page warms them all), cache-first for content-hashed /assets/*
// and /fonts/*, the browser's HTTP cache for images (/api/v1/file), and full
// network passthrough for the rest of /api/* and everything else.
// When the background shell refresh observes a new ETag (a freshly deployed
// UI bundle), it clears the hashed-asset cache so stale chunks do not accumulate.
const SHELL_CACHE = 'shuttle-pages-shell-v1'
const ASSETS_CACHE = 'shuttle-pages-assets-v1'
const SHELL_KEY = '/desk'
const PAGE_PATHS = new Set(['/desk', '/queue', '/thread', '/channels', '/map'])

self.addEventListener('install', event => {
  event.waitUntil(self.skipWaiting())
})

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(names => Promise.all(
        names
          .filter(name => name.startsWith('shuttle-pages-') && name !== SHELL_CACHE && name !== ASSETS_CACHE)
          .map(name => caches.delete(name)),
      ))
      .then(() => self.clients.claim()),
  )
})

function isPageNavigation(request, url) {
  return request.mode === 'navigate' && PAGE_PATHS.has(url.pathname)
}

function isImmutableAsset(url) {
  return url.pathname.startsWith('/assets/') || url.pathname.startsWith('/fonts/')
}

self.addEventListener('fetch', event => {
  const { request } = event
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  if (isPageNavigation(request, url)) {
    event.respondWith(
      caches.open(SHELL_CACHE).then(async cache => {
        const cached = await cache.match(SHELL_KEY)
        const serveCached = Boolean(cached) && request.cache !== 'reload'
        const cachedEtag = cached?.headers.get('etag') || null
        const refresh = fetch(new Request(SHELL_KEY, { cache: 'no-cache' }))
          .then(async res => {
            if (res.ok && (res.headers.get('content-type') || '').includes('text/html')) {
              const nextEtag = res.headers.get('etag') || null
              await cache.put(SHELL_KEY, res.clone())
              // Only drop the hashed-asset cache when serving the new shell;
              // deleting it while a stale shell is booting races with that
              // shell's own chunk requests.
              if (!serveCached && cachedEtag && nextEtag && cachedEtag !== nextEtag) {
                await caches.delete(ASSETS_CACHE)
              }
            }
            return res
          })
          .catch(() => undefined)
        if (serveCached) {
          event.waitUntil(refresh)
          return cached
        }
        const live = await refresh
        return live && live.ok ? live : (cached || fetch(request))
      }),
    )
    return
  }

  // Safari and RexWeb keep no HTTP cache for an image a controlled page sends
  // past its worker, so each image would download again at every showing.
  // Restrict to image destinations: fetch() calls (such as PDFs loaded with
  // cache: 'no-cache') and range-streamed media pass straight through so
  // WebKit's FetchEvent.respondWith does not fail them.
  if (url.pathname === '/api/v1/file' && request.destination === 'image') {
    event.respondWith(fetch(request))
    return
  }

  if (isImmutableAsset(url)) {
    event.respondWith(
      caches.open(ASSETS_CACHE).then(async cache => {
        const cached = await cache.match(request)
        if (cached) return cached
        const res = await fetch(request)
        if (res.ok) event.waitUntil(cache.put(request, res.clone()))
        return res
      }),
    )
  }
})
