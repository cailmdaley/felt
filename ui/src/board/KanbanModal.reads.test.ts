// @vitest-environment jsdom
// A mounted board against a daemon that fails, stalls or answers slowly: what
// the page keeps showing, and which reads it makes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LIVE_FEED } from './archive.js'
import { KanbanModal } from './KanbanModal.js'

const row = (name: string) => ({
  felt_store: '/loom', path: `work/${name}/${name}.md`, origin: 'host', column: 'in_flight', turn: 'none',
  fiber: { id: name, uid: name, slug: `work/${name}`, name, status: 'active', shuttle: { kind: 'oneshot', host: 'host' } },
})
/** The live read naming one thread, under an ETag of the same name. */
const answer = (name: string): Response => new Response(
  JSON.stringify({ host: 'host', fibers: [row(name)], origins: { host: { kind: 'local', stale: false, fiber_count: 1 } } }),
  { headers: { ETag: `"${name}"` } },
)
const booting = (): Response => new Response(JSON.stringify({ error: 'booting' }), { status: 503 })

interface Read { sent: Headers; answer(response: Response): void; fail(error: Error): void }
let reads: Read[]
let board: KanbanModal
let visibility: DocumentVisibilityState
let focused: boolean

/** Let answered reads be parsed and drawn; time stands still. */
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0) }
const threads = (): string[] => [...document.querySelectorAll<HTMLElement>('.kbn-desk [data-card-uid]')].map(el => el.dataset.cardUid!)
const staleLine = (): string | null => {
  const line = document.querySelector<HTMLElement>('.kbn-stale')
  return line && !line.hidden ? line.querySelector('span')!.textContent : null
}
const failurePage = (): string | undefined => document.querySelector('.kbn-desk .kbn-error')?.textContent ?? undefined
const refresh = (): Promise<void> => (board as unknown as { fetchAndRender(): Promise<void> }).fetchAndRender()
function show(state: DocumentVisibilityState): void {
  visibility = state
  document.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-01T15:00:00Z'), toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  reads = []
  visibility = 'visible'
  focused = true
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => visibility === 'hidden')
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('requestAnimationFrame', () => 1)
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith(LIVE_FEED)) {
      return new Promise<Response>((resolve, reject) => { reads.push({ sent: new Headers(init?.headers), answer: resolve, fail: reject }) })
    }
    return Promise.resolve(new Response(JSON.stringify({ fibers: [], files: [], held: [], dismissed: [], reach_ms: 14 * 86_400_000 })))
  }))
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  window.history.replaceState(null, '', '/')
  board = new KanbanModal({ shuttleBase: '' })
  board.mount(document.body)
})
afterEach(() => { board.unmount(); document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('a read that fails', () => {
  // One missed poll used to replace the whole Desk with "Failed to load kanban".
  it.each([
    ['a daemon that cannot be reached', (read: Read) => read.fail(new TypeError('Failed to fetch')), 'Showing the last read · Failed to fetch'],
    ['a refusal', (read: Read) => read.answer(new Response('', { status: 502 })), 'Showing the last read · Server returned 502'],
    ['a daemon still starting', (read: Read) => read.answer(booting()), 'Showing the last read · daemon is starting…'],
  ])('keeps the rows drawn and says they are the last read\'s: %s', async (_case, fail, said) => {
    reads[0].answer(answer('gathering')); await settle()
    const drawn = document.querySelector('.kbn-desk [data-card-uid="gathering"]')
    expect([drawn !== null, staleLine()]).toEqual([true, null])

    await vi.advanceTimersByTimeAsync(15_000)
    fail(reads[1]); await settle()
    expect(failurePage()).toBeUndefined()
    expect(document.querySelector('.kbn-desk [data-card-uid="gathering"]')).toBe(drawn)
    expect(staleLine()).toBe(said)

    // The next poll is answered 304: the line goes, and the rows never moved.
    await vi.advanceTimersByTimeAsync(15_000)
    reads[2].answer(new Response(null, { status: 304 })); await settle()
    expect(staleLine()).toBeNull()
    expect(document.querySelector('.kbn-desk [data-card-uid="gathering"]')).toBe(drawn)
  })

  it('reads again from the line\'s own button, which can be pressed again when that fails too', async () => {
    reads[0].answer(answer('gathering')); await settle()
    await vi.advanceTimersByTimeAsync(15_000)
    reads[1].fail(new TypeError('offline')); await settle()
    const retry = document.querySelector<HTMLButtonElement>('.kbn-stale button')!
    retry.click()
    expect([reads.length, retry.disabled]).toEqual([3, true])
    reads[2].fail(new TypeError('offline')); await settle()
    expect(retry.disabled).toBe(false)
    retry.click()
    reads[3].answer(answer('analysis')); await settle()
    expect([threads(), staleLine()]).toEqual([['analysis'], null])
  })

  it('gives the page to the failure while there is nothing else to show, and draws the Desk once a read lands', async () => {
    reads[0].fail(new TypeError('offline')); await settle()
    expect(failurePage()).toContain('Failed to load kanban')
    expect(staleLine()).toBeNull()
    await vi.advanceTimersByTimeAsync(15_000)
    reads[1].answer(answer('gathering')); await settle()
    expect([failurePage(), threads()]).toEqual([undefined, ['gathering']])
  })
})

describe('a daemon slower than the poll', () => {
  // Every poll used to supersede the read before it, so a daemon that took 20 s never had an answer drawn.
  it('polls wait for the read under way, whose answer is drawn', async () => {
    await vi.advanceTimersByTimeAsync(20_000)
    expect(reads).toHaveLength(1)
    reads[0].answer(answer('gathering')); await settle()
    expect(threads()).toEqual(['gathering'])
    await vi.advanceTimersByTimeAsync(15_000)
    expect(reads).toHaveLength(2)
  })

  it('a refresh the human asked for supersedes the read under way, whose answer and ETag are dropped', async () => {
    void refresh()
    expect(reads).toHaveLength(2)
    reads[1].answer(answer('after')); await settle()
    reads[0].answer(answer('before')); await settle()
    expect(threads()).toEqual(['after'])
    await vi.advanceTimersByTimeAsync(15_000)
    expect(reads[2].sent.get('If-None-Match')).toBe('"after"')
  })

  // The ETag was kept as soon as the headers came, so a read superseded while its body was read left the ETag of a feed nobody drew, and every 304 after it confirmed the wrong board.
  it('keeps no ETag of a read superseded while its body was still arriving', async () => {
    let finish!: (body: unknown) => void
    const slow = answer('before')
    vi.spyOn(slow, 'json').mockReturnValue(new Promise(resolve => { finish = resolve }))
    const body: unknown = await answer('before').json()
    reads[0].answer(slow); await settle()
    void refresh()
    finish(body)
    reads[1].fail(new TypeError('offline')); await settle()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(reads[2].sent.get('If-None-Match')).toBeNull()
  })

  it('a read that never answers holds the polls for a minute, not for good', async () => {
    await vi.advanceTimersByTimeAsync(45_000)
    expect(reads).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(reads).toHaveLength(2)
    reads[1].answer(answer('gathering')); await settle()
    expect(threads()).toEqual(['gathering'])
  })
})

describe('a page that comes back into sight', () => {
  it('reads at once when its last read is older than a poll, focused or not', async () => {
    reads[0].answer(answer('gathering')); await settle()
    focused = false
    show('hidden')
    await vi.advanceTimersByTimeAsync(40_000)
    expect(reads).toHaveLength(1)
    show('visible')
    expect(reads).toHaveLength(2)
    reads[1].answer(answer('analysis')); await settle()
    expect(threads()).toEqual(['analysis'])
  })

  it('reads nothing when it was away for less than a poll, or once the board is unmounted', async () => {
    reads[0].answer(answer('gathering')); await settle()
    show('hidden')
    await vi.advanceTimersByTimeAsync(5_000)
    show('visible')
    expect(reads).toHaveLength(1)
    board.unmount()
    await vi.advanceTimersByTimeAsync(60_000)
    show('visible')
    expect(reads).toHaveLength(1)
  })
})

it('a board mounted again draws its first read, though the feed has not changed', async () => {
  reads[0].answer(answer('gathering')); await settle()
  board.unmount()
  board.mount(document.body)
  expect(reads[1].sent.get('If-None-Match')).toBeNull()
  reads[1].answer(answer('gathering')); await settle()
  expect(threads()).toEqual(['gathering'])
})
