const RELOADED_AT_KEY = 'shuttle:chunk-reload'
/** One reload per this long: enough for a new build, and no loop when the daemon is really down. */
const RELOAD_EVERY_MS = 30_000
const CHUNK_ERROR = /Importing a module script failed|Failed to fetch dynamically imported module|error loading dynamically imported module/i

function reloadOnce(): boolean {
  try {
    if (Date.now() - Number(sessionStorage.getItem(RELOADED_AT_KEY) ?? 0) < RELOAD_EVERY_MS) return false
    sessionStorage.setItem(RELOADED_AT_KEY, String(Date.now()))
  } catch { return false }
  window.location.reload()
  return true
}

/**
 * If `error` looks like a stale dynamic-import chunk failure after a deploy,
 * reload once (guarded by `RELOAD_EVERY_MS`) and return true.
 */
export function tryReloadOnChunkError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return CHUNK_ERROR.test(message) && reloadOnce()
}

/**
 * A tab left open across a deploy asks for chunks the new build no longer
 * has, and reloading picks up the current build. The time of the last reload
 * is kept in the tab's session, so a chunk still missing after a reload is
 * left to its caller, as is one in a browser that keeps nothing.
 */
export function reloadOnStaleChunk(): void {
  window.addEventListener('vite:preloadError', event => {
    if (reloadOnce()) event.preventDefault()
  })
}
