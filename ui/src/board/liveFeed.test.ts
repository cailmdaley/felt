// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { boardStream } from './boardStream.js'
import { LiveFeed, POLL_MS } from './liveFeed.js'
import { settle } from './testFixtures.js'

const row = (id: string, name = id) => ({ origin: 'here', felt_store: '/loom', path: `${id}.md`, column: 'live', turn: 'none', fiber: { id, uid: `uid-${id}`, name, status: 'active' } })
const origins = { here: { kind: 'local', stale: false, fiber_count: 3 } }

/** A daemon that gives `answers` in turn, each with its ETag; none left is a 304. */
function daemon(...answers: Array<{ etag: string; body: unknown }>) {
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => {
    const next = answers.shift()
    return next ? new Response(JSON.stringify(next.body), { headers: { ETag: next.etag } }) : new Response(null, { status: 304 })
  })
  vi.stubGlobal('fetch', fetcher)
  return { answers, asked: () => fetcher.mock.calls.map(([url, init]) => [url.split('?')[1], new Headers(init?.headers).get('If-None-Match')]) }
}
const names = (live: LiveFeed): string[] => live.feed!.entries.map(entry => entry.fiber.name)

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('a read that brings changes', () => {
  const whole = { etag: 'W/"1"', body: { host: 'here', origins, fibers: [row('a'), row('b'), row('c')] } }

  it('is laid over the feed held, and holds the whole feed after', async () => {
    const { asked } = daemon(whole, { etag: 'W/"2"', body: { host: 'here', origins, base: 'W/"1"', changes: [[1, 2], row('d'), [0, 1]] } })
    const ended = vi.fn(), live = new LiveFeed('', ended)
    await live.read(); await live.read(); await live.read()
    expect(asked()).toEqual([['archived=false', null], ['archived=false&changes=1', 'W/"1"'], ['archived=false&changes=1', 'W/"2"']])
    expect(names(live)).toEqual(['b', 'c', 'd', 'a'])
    expect(live.body).toEqual({ host: 'here', origins, fibers: [row('b'), row('c'), row('d'), row('a')] })
    expect(ended.mock.calls).toEqual([['loading', true], ['fresh', true], ['fresh', false]])
  })
  it('says when a fiber left the feed, and only then', async () => {
    daemon(whole, { etag: 'W/"2"', body: { host: 'here', origins, base: 'W/"1"', changes: [[0, 1], row('b', 'renamed'), [2, 1]] } }, { etag: 'W/"3"', body: { host: 'here', origins, base: 'W/"2"', changes: [[0, 2]] } })
    const lost: boolean[] = [], live: LiveFeed = new LiveFeed('', () => { lost.push(live.lost) })
    for (let read = 0; read < 4; read++) await live.read()
    expect(lost).toEqual([false, false, true, false])
    expect(names(live)).toEqual(['a', 'renamed'])
  })
  it('told from another feed is dropped for the whole one', async () => {
    const { asked } = daemon(whole, { etag: 'W/"3"', body: { host: 'here', origins, base: 'W/"2"', changes: [[0, 1]] } }, { etag: 'W/"3"', body: { host: 'here', origins, fibers: [row('z')] } })
    const live = new LiveFeed('', () => {})
    await live.read(); await live.read()
    expect(asked().at(-1)).toEqual(['archived=false', null])
    expect(names(live)).toEqual(['z'])
    expect(live.etag).toBe('W/"3"')
  })
})

describe('the daemon says the board changed', () => {
  let say: () => void
  beforeEach(() => {
    vi.spyOn(boardStream(''), 'on').mockImplementation((_said, fn) => { say = () => fn('{}'); return () => { say = () => {} } })
  })

  it('and the page reads at once, then once per gap however often it is said', async () => {
    const { asked } = daemon(), live = new LiveFeed('', () => {})
    live.hold({ host: 'here', origins, fibers: [] }, 'W/"1"')
    live.start()
    say(); await settle()
    expect(asked()).toHaveLength(1)
    say(); say(); await vi.advanceTimersByTimeAsync(1_000); say()
    expect(asked()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(asked()).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(POLL_MS - 1)
    expect(asked()).toHaveLength(2)
    live.stop()
  })
  it('during a read, and another follows it', async () => {
    let answer!: (response: Response) => void
    const fetcher = vi.fn(() => new Promise<Response>(resolve => { answer = resolve }))
    vi.stubGlobal('fetch', fetcher)
    const live = new LiveFeed('', () => {})
    live.start()
    say(); await vi.advanceTimersByTimeAsync(5_000)
    say(); await vi.advanceTimersByTimeAsync(5_000)
    expect(fetcher).toHaveBeenCalledTimes(1)
    answer(new Response(JSON.stringify({ host: 'here', origins, fibers: [] })))
    await vi.advanceTimersByTimeAsync(0)
    expect(fetcher).toHaveBeenCalledTimes(2)
    live.stop()
  })
  it('and a stopped page does not read', async () => {
    const { asked } = daemon(), live = new LiveFeed('', () => {})
    live.hold({ host: 'here', origins, fibers: [] }, 'W/"1"')
    live.start()
    say(); await settle(); say()
    live.stop()
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(asked()).toHaveLength(1)
  })
})
