// First, so that no module's queries run before it.
import '../runtime/installUncachedQueries.js'
import { mountPage } from './mount.js'
import { parsePageRoute } from './route.js'

/**
 * The pages entry: one small page per address (`/thread?f=…`, `/desk`), each
 * shown in a Rex pane or a browser tab, with none of the board's workspace,
 * voice or Rex following. The daemon serves this bundle's `pages.html` at each
 * page's path.
 */
const webfonts = document.getElementById('webfonts')
if (webfonts instanceof HTMLLinkElement) webfonts.rel = 'stylesheet'

if ('serviceWorker' in navigator && window.location.protocol !== 'file:') {
  void navigator.serviceWorker.register('/sw.js').catch(() => {})
}

// If a cached pages.html shell predates a UI deploy and requests a deleted hashed chunk,
// reload once to pick up the freshly revalidated shell.
const PRELOAD_RELOAD_KEY = 'shuttle.pages.preload-reload'
window.addEventListener('vite:preloadError', event => {
  try {
    if (sessionStorage.getItem(PRELOAD_RELOAD_KEY)) return
    sessionStorage.setItem(PRELOAD_RELOAD_KEY, '1')
  } catch { return }
  event.preventDefault()
  window.location.reload()
})
try { sessionStorage.removeItem(PRELOAD_RELOAD_KEY) } catch { /* ignore */ }

mountPage(document.getElementById('app')!, parsePageRoute(window.location), (import.meta.env.VITE_SHUTTLE_BASE as string | undefined) ?? '')
