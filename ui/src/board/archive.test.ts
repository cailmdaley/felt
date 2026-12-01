import { afterEach, expect, it, vi } from 'vitest'
import { Archive, ARCHIVE_FEED } from './archive.js'
import { parseCompositeFeed } from './KanbanComposite.js'

const row = (uid: string, column: string) => ({
  felt_store: '/loom', path: `w/${uid}/${uid}.md`, origin: 'host', column, turn: 'none',
  fiber: { id: uid, uid, name: uid, status: 'closed', shuttle: { kind: 'oneshot', host: 'host' } },
})
const body = (...fibers: unknown[]) => ({ host: 'host', fibers, origins: {} })
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

afterEach(() => { vi.unstubAllGlobals() })

it('reads nothing until a view wants it, then lays the archive under the live read, the live row winning', async () => {
  const fetch = vi.fn(async () => new Response(JSON.stringify(body(row('A', 'tempered'), row('B', 'tempered'))), { headers: { ETag: '"a1"' } }))
  vi.stubGlobal('fetch', fetch)
  const changed = vi.fn()
  const archive = new Archive('', changed)
  archive.polled(true)
  expect(fetch).not.toHaveBeenCalled()
  archive.want()
  await settle()
  expect(fetch).toHaveBeenCalledOnce()
  expect(String((fetch.mock.calls[0] as unknown[])[0])).toBe(ARCHIVE_FEED)
  expect(changed).toHaveBeenCalledOnce()
  const merged = archive.merge(parseCompositeFeed(body(row('B', 'in_flight'))))
  expect(merged.entries.map(e => [e.fiber.uid, e.column])).toStrictEqual([['B', 'inFlight'], ['A', 'tempered']])
})

it('answers a live change that lands during a read with another read, so an older archive never stands for it', async () => {
  const answers = [body(), body(row('A', 'tempered'))]
  let release: () => void = () => {}
  const fetch = vi.fn(async () => {
    const answer = answers.shift()!
    if (fetch.mock.calls.length === 1) await new Promise<void>(resolve => { release = resolve })
    return new Response(JSON.stringify(answer))
  })
  vi.stubGlobal('fetch', fetch)
  const archive = new Archive('', () => {})
  archive.want()
  // A is tempered after the first read went out: the live read that loses it lands while that read is in flight.
  archive.polled(true)
  release()
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
  await vi.waitFor(() => expect(archive.feed?.entries.map(e => e.fiber.uid)).toStrictEqual(['A']))
})

it('revalidates a held archive on an unchanged live read only once it is older than a minute', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const fetch = vi.fn(async () => new Response(JSON.stringify(body()), { headers: { ETag: '"a1"' } }))
  vi.stubGlobal('fetch', fetch)
  const archive = new Archive('', () => {})
  archive.want()
  await settle()
  archive.polled(false)
  await settle()
  expect(fetch).toHaveBeenCalledOnce()
  vi.setSystemTime(Date.now() + 60_000)
  archive.polled(false)
  await settle()
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(((fetch.mock.calls[1] as unknown[])[1] as RequestInit).headers).toBeInstanceOf(Headers)
  expect((((fetch.mock.calls[1] as unknown[])[1] as RequestInit).headers as Headers).get('If-None-Match')).toBe('"a1"')
  vi.useRealTimers()
})
