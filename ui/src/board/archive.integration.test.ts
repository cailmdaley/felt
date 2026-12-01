// @vitest-environment jsdom
// The board polls the composite's live read, which leaves tempered and
// discarded fibers out, and reads the archive only when something asks for it:
// a tempered fiber stays findable from the bar's Find.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { KanbanModal } from './KanbanModal.js'
import { ARCHIVE_FEED, LIVE_FEED } from './archive.js'
import { MOBILE_MEDIA } from './mobile.js'

const row = (uid: string, name: string, column: string, extra: Record<string, unknown> = {}) => ({
  felt_store: '/loom', path: `work/${name}/${name}.md`, origin: 'host', column, turn: 'none',
  fiber: { id: uid, uid, slug: `work/${name}`, name, status: column === 'in_flight' ? 'active' : 'closed', shuttle: { kind: 'oneshot', host: 'host' }, ...extra },
})
const feed = (fibers: unknown[]) => ({ host: 'host', fibers, origins: { host: { kind: 'local', stale: false, fiber_count: fibers.length } } })

let reads: string[]
let board: KanbanModal
let live: unknown[]

beforeEach(() => {
  reads = []
  live = [row('LIVE', 'gathering', 'in_flight')]
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === MOBILE_MEDIA ? false : false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('requestAnimationFrame', () => 1)
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/fibers/composite')) reads.push(url)
    const body = url.endsWith(LIVE_FEED) ? feed(live)
      : url.endsWith(ARCHIVE_FEED) ? feed([row('OLD', 'settled-question', 'tempered', { tempered: true })])
      : url.includes('/api/v1/search') ? { hits: [] }
      : { fibers: [], files: [], held: [], dismissed: [], reach_ms: 14 * 86_400_000 }
    return new Response(JSON.stringify(body), { headers: { ETag: `"${url}"` } })
  }))
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  window.history.replaceState(null, '', '/')
  board = new KanbanModal({ shuttleBase: '' })
  vi.spyOn(board as unknown as { startPolling(): void }, 'startPolling').mockImplementation(() => {})
  board.mount(document.body)
})
afterEach(() => { board.unmount(); document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

const poll = (): Promise<void> => (board as unknown as { fetchAndRender(): Promise<void> }).fetchAndRender()
const constitutions = (): string[] => [...document.querySelectorAll<HTMLElement>('.ws-find .ws-channel-row')].map(el => el.textContent ?? '')

it('polls the live read alone, and reads the archive when Find opens so a tempered fiber is found and opens', async () => {
  await poll()
  const archiveReads = (): number => reads.filter(url => url.endsWith(ARCHIVE_FEED)).length
  expect(reads.length).toBeGreaterThan(0)
  expect(reads.every(url => url.endsWith(LIVE_FEED))).toBe(true)

  const find = document.querySelector<HTMLInputElement>('.kbn-viewtabs-find input')!
  find.focus()
  await vi.waitFor(() => expect(archiveReads()).toBe(1))
  find.value = 'settled'
  find.dispatchEvent(new Event('input'))
  await vi.waitFor(() => expect(constitutions().some(text => text.includes('settled-question') && text.includes('tempered'))).toBe(true))

  const hit = [...document.querySelectorAll<HTMLElement>('.ws-find .ws-channel-row')].find(el => el.textContent?.includes('settled-question'))!
  hit.click()
  expect(window.location.hash).toContain('OLD')
})

it('reads the archive again when a fiber leaves the live read while the archive is held', async () => {
  await poll()
  document.querySelector<HTMLInputElement>('.kbn-viewtabs-find input')!.focus()
  await vi.waitFor(() => expect(reads.filter(url => url.endsWith(ARCHIVE_FEED))).toHaveLength(1))
  live = []
  await poll()
  await vi.waitFor(() => expect(reads.filter(url => url.endsWith(ARCHIVE_FEED))).toHaveLength(2))
})
