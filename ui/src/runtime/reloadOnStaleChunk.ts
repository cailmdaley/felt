const RELOADED_AT_KEY = 'shuttle:chunk-reload'
/** One reload per this long: enough for a new build, and no loop when the daemon is really down. */
const RELOAD_EVERY_MS = 30_000

/**
 * A tab left open across a deploy asks for chunks the new build no longer
 * has, and reloading picks up the current build. The time of the last reload
 * is kept in the tab's session, so a chunk still missing after a reload is
 * left to its caller, as is one in a browser that keeps nothing.
 */
export function reloadOnStaleChunk(): void {
  window.addEventListener('vite:preloadError', event => {
    try {
      if (Date.now() - Number(sessionStorage.getItem(RELOADED_AT_KEY) ?? 0) < RELOAD_EVERY_MS) return
      sessionStorage.setItem(RELOADED_AT_KEY, String(Date.now()))
    } catch { return }
    event.preventDefault()
    window.location.reload()
  })
}
