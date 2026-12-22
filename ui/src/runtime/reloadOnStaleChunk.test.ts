// @vitest-environment jsdom
// Both entry points, loaded as the document would load them.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../board/KanbanModal.js', () => ({ KanbanModal: class { mount() {} } }))
vi.mock('../pages/mount.js', () => ({ mountPage: () => {} }))

const NOW = Date.parse('2026-12-01T15:00:00Z')
let listeners: Array<(event: Event) => void>

/** Loads an entry as a new document does: fresh modules and listeners, the tab's session kept. */
async function load(entry: 'board' | 'pages'): Promise<void> {
  listeners = []
  vi.resetModules()
  await (entry === 'board' ? import('../main.js') : import('../pages/main.js'))
}
/** Vite's word that a chunk could not be fetched; true when the page reloads for it rather than let the import fail. */
function chunkMissing(): boolean {
  const event = new Event('vite:preloadError', { cancelable: true })
  for (const listener of listeners) listener(event)
  return event.defaultPrevented
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  document.body.innerHTML = '<div id="app"></div>'
  sessionStorage.clear()
  // jsdom cannot reload; it reports the attempt on the console.
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})))
  const add = window.addEventListener.bind(window)
  vi.spyOn(window, 'addEventListener').mockImplementation((type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean) => {
    if (type === 'vite:preloadError') listeners.push(listener as (event: Event) => void)
    else add(type, listener, options)
  })
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

// The pages' entry forgot its reload at every boot, so a chunk that stayed missing reloaded the page for ever.
it.each(['board', 'pages'] as const)('the %s reloads once for a chunk its build no longer has, and not again when the reload does not bring it', async entry => {
  await load(entry)
  expect(chunkMissing()).toBe(true)
  await load(entry)
  expect(chunkMissing()).toBe(false)
  // Another deploy, later in the same tab.
  vi.setSystemTime(NOW + 60_000)
  expect(chunkMissing()).toBe(true)
})

it.each(['board', 'pages'] as const)('the %s never reloads where the browser keeps nothing, since nothing would stop a second reload', async entry => {
  await load(entry)
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('no storage', 'QuotaExceededError') })
  expect(chunkMissing()).toBe(false)
})
