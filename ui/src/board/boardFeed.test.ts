// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { BoardFeed, type BoardRecord } from './boardFeed.js'
import { settle } from './testFixtures.js'

afterEach(() => { vi.unstubAllGlobals(); localStorage.clear() })

const human = { label: 'Sam' }
const record = (id: string, kind: string, fiber: string, timestamp: number): BoardRecord => ({ id, kind, fiber, to: human, timestamp, text: id })

/** A daemon that answers each family read with `records` and the board's unhandled lines. */
function serve(records: () => BoardRecord[], lines: () => Record<string, { id: string; at: number }>): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ family: { uid: 'root' }, records: records(), reach_ms: 86_400_000, waiting: lines() }))))
}

it('a read of a family the daemon could not resolve leaves what waits as the last answer said', async () => {
  const now = Date.now()
  serve(() => [], () => ({ chair: { id: 'p', at: now } }))
  const feed = new BoardFeed('')
  feed.read(['root']); await settle()
  vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ family: null, viewer: null, records: [], reach_ms: 86_400_000, waiting: {} })))
  feed.read(['gone']); await settle()
  expect(feed.waiting.has('chair')).toBe(true)
})

it('reads every family at once into the board slot, whose answer says what waits though it names no family', async () => {
  const now = Date.now()
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ family: null, viewer: null, records: [record('p', 'post', 'chair', now - 3000)], reach_ms: 86_400_000, waiting: { chair: { id: 'p', at: now - 3000 } } }))))
  const feed = new BoardFeed('')
  feed.readBoard(); await settle()
  expect(String(vi.mocked(fetch).mock.calls[0][0])).toMatch(/\/api\/v1\/board\/family\?all=true&since_ms=\d+$/)
  expect(feed.boardRecords().map(each => each.id)).toEqual(['p'])
  expect(feed.records(['chair'])).toEqual([])
  expect(feed.waiting.get('chair')).toMatchObject({ id: 'p', kind: 'post' })
  feed.readBoard(); await settle()
  const since = Number(new URL(String(vi.mocked(fetch).mock.calls[1][0]), 'http://board').searchParams.get('since_ms'))
  expect(since, 'the next read asks from the newest record held').toBe(now - 3000 - 60_000)
})

it('undoes a clear made here: the line waits again at once, the daemon is told, and the same line can be cleared again', async () => {
  const now = Date.now()
  serve(() => [record('p', 'post', 'chair', now - 3000)], () => ({ chair: { id: 'p', at: now - 3000 } }))
  const feed = new BoardFeed('http://daemon')
  feed.read(['root']); await settle()
  const calls = vi.mocked(fetch).mock.calls.length
  const undo = feed.clear('chair')!
  await settle()
  undo()
  expect(feed.waiting.has('chair')).toBe(true)
  await settle()
  feed.clear('chair')
  expect(feed.waiting.has('chair')).toBe(false)
  await settle()
  expect(vi.mocked(fetch).mock.calls.slice(calls).flatMap(([, init]) => JSON.parse(String(init?.body)).keys)).toStrictEqual([`clear:chair:${now - 3000}`, `unclear:chair:${now - 3000}`, `clear:chair:${now - 3000}`])
})

it('takes every unhandled line as waiting on the human, a post included, with its kind and words once its family is read', async () => {
  const now = Date.now()
  const records = [record('p', 'post', 'chair', now - 3000), record('a', 'asked', 'mask', now - 2000)]
  serve(() => records, () => ({ chair: { id: 'p', at: now - 3000 }, mask: { id: 'a', at: now - 2000 }, cov: { id: 'c', at: now - 1000 } }))
  const feed = new BoardFeed('')
  feed.read(['root']); await settle()
  expect(Object.fromEntries(feed.waiting)).toStrictEqual({
    chair: { id: 'p', at: now - 3000, kind: 'post', text: 'p', files: undefined },
    mask: { id: 'a', at: now - 2000, kind: 'asked', text: 'a', files: undefined },
    // Its family is not read: it waits, its kind not known yet.
    cov: { id: 'c', at: now - 1000 },
  })
})

it('clears a line by hand at once, writing only the dismissal that handles it, and holds it against a read already under way', async () => {
  const now = Date.now()
  const lines = { chair: { id: 'p', at: now - 3000 } }
  serve(() => [record('p', 'post', 'chair', now - 3000)], () => lines)
  const feed = new BoardFeed('http://daemon'), heard = vi.fn()
  feed.read(['root']); await settle()
  feed.subscribe(heard)
  const calls = vi.mocked(fetch).mock.calls.length
  feed.clear('chair'); await settle()
  expect(feed.waiting.has('chair')).toBe(false)
  expect(heard).toHaveBeenCalled()
  const writes = vi.mocked(fetch).mock.calls.slice(calls)
  expect(writes.map(([url, init]) => [String(url), init?.method, JSON.parse(String(init?.body))])).toStrictEqual([
    ['http://daemon/api/v1/channels/dismiss', 'POST', { keys: [`clear:chair:${now - 3000}`] }],
  ])
  // A read that answered before the daemon took the clear still names the line.
  feed.read(['root']); await settle()
  expect(feed.waiting.has('chair')).toBe(false)
  // A later line waits again.
  lines.chair = { id: 'q', at: now }
  feed.read(['root']); await settle()
  expect(feed.waiting.get('chair')?.id).toBe('q')
})

it('a mark the daemon refuses stands, is counted as unsaved, and is tried again with what was marked since, in order', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const now = Date.now(), sent: string[][] = []
  let refuse = true
  serve(() => [], () => ({ chair: { id: 'p', at: now } }))
  const feed = new BoardFeed('')
  feed.read(['root']); await vi.advanceTimersByTimeAsync(0)
  vi.mocked(fetch).mockImplementation(async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)).keys)
    return refuse ? new Response('no', { status: 500 }) : new Response('{"ok":true}')
  })
  const undo = feed.clear('chair')!
  await vi.advanceTimersByTimeAsync(0)
  expect([feed.waiting.has('chair'), feed.unsaved]).toStrictEqual([false, 1])
  undo(); feed.readChannel('misc', now)
  await vi.advanceTimersByTimeAsync(0)
  expect(feed.unsaved).toBe(3)
  refuse = false
  await vi.advanceTimersByTimeAsync(60_000)
  expect(sent.at(-1)).toStrictEqual([`clear:chair:${now}`, `unclear:chair:${now}`, `read:misc:${now}`])
  expect([feed.unsaved, feed.waiting.has('chair'), feed.readUpTo('misc').here]).toStrictEqual([0, true, now])
  vi.useRealTimers()
})

it('putting down a stop leaves the post behind it waiting, and a mark made again while its undo is written keeps standing', async () => {
  const now = Date.now(), clock = vi.spyOn(Date, 'now'), sent: string[][] = [], answers: Array<(ok: boolean) => void> = []
  serve(() => [record('p', 'post', 'chair', now - 3000)], () => ({ chair: { id: 'p', at: now - 3000 } }))
  const feed = new BoardFeed('')
  feed.read(['root']); await settle()
  const read = vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (init?.method !== 'POST') return read(url, init)
    sent.push(JSON.parse(String(init.body)).keys)
    return new Promise(resolve => answers.push(ok => resolve(new Response('{}', { status: ok ? 200 : 500 }))))
  })
  const line = { uid: 'chair', at: now, post: false }, undo = feed.putDown([line])
  await settle(); answers.shift()!(true); await settle()
  expect(feed.waiting.has('chair')).toBe(true)
  undo(); await settle()
  feed.putDown([line])
  answers.shift()!(true); await settle(); answers.shift()!(false); await settle()
  clock.mockReturnValue(now + 120_000)
  feed.read(['root']); await settle()
  expect([feed.readLine('chair'), feed.unsaved]).toStrictEqual([now, 1])
  expect(sent).toStrictEqual([[`read:chair:${now}`], [`unread:chair:${now}`], [`read:chair:${now}`]])
  clock.mockRestore()
})

it('a saved mark gives way to what another device did since', async () => {
  const now = Date.now(), clock = vi.spyOn(Date, 'now')
  let read: Record<string, unknown> = {}
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ family: { uid: 'root' }, records: [], reach_ms: 86_400_000, waiting: {}, read }))))
  const feed = new BoardFeed('')
  feed.read(['root']); await settle()
  feed.putDown([{ uid: 'mask', at: now, post: false }]); await settle()
  read = { mask: { here: now } }
  feed.read(['root']); await settle()
  expect(feed.readLine('mask')).toBe(now)
  read = {}
  clock.mockReturnValue(now + 120_000)
  feed.read(['root']); await settle()
  expect(feed.readLine('mask')).toBe(-Infinity)
  clock.mockRestore()
})

it('hears a read that adds one record as another leaves the reach, though the count holds', async () => {
  const now = Date.now()
  let records = [record('old', 'post', 'chair', now - 1000)]
  serve(() => records, () => ({}))
  const feed = new BoardFeed(''), heard = vi.fn()
  feed.subscribe(heard)
  feed.read(['root']); await settle()
  expect(heard).toHaveBeenCalledTimes(1)
  // The daemon's reach shrinks past the old record as a new one arrives.
  records = [record('new', 'post', 'chair', now)]
  vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ records, reach_ms: 500, waiting: {} })))
  feed.read(['root']); await settle()
  expect(feed.records(['root']).map(each => each.id)).toStrictEqual(['new'])
  expect(heard).toHaveBeenCalledTimes(2)
})
