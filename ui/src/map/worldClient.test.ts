import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const coarse = { atlas: 'the same', land: { n: 512 } }
const fine = { atlas: 'the same', land: { n: 1024 } }
vi.mock('./world.js', () => ({
  *buildWorld() {
    yield* [undefined, coarse, undefined, fine]
  },
}))
vi.mock('./worldCache.js', () => ({
  openWorldCache: async () => ({ store: { shapes: new Map(), land: null }, save() {}, close() {} }),
}))
const silent = { postMessage: vi.fn(), terminate: vi.fn(), onmessage: null as null | ((e: { data: unknown }) => void) }
vi.mock('./worldWorker.ts?worker&inline', () => ({ default: function () { return silent } }))

import { WORKER_START_MS, worldBuilder } from './worldClient.js'

const input = { bundle: { continents: [], areas: [], cities: [], areaLinks: [], domainLinks: [] }, finest: 1024 }

beforeEach(() => {
  vi.useFakeTimers()
  silent.terminate.mockClear()
})
afterEach(() => vi.useRealTimers())

it('builds on the page when a worker never says it runs', async () => {
  const builder = worldBuilder()
  const finer = vi.fn()
  const world = builder.build(input, finer)
  await vi.advanceTimersByTimeAsync(WORKER_START_MS + 50)
  expect(await world).toBe(coarse)
  expect(finer.mock.calls).toEqual([[fine.land]])
  expect(silent.terminate).toHaveBeenCalled()
  builder.dispose()
})

it('waits as long as it takes for a worker that runs', async () => {
  const builder = worldBuilder()
  let done = false
  const finer = vi.fn()
  void builder.build(input, finer).then(() => (done = true))
  silent.onmessage!({ data: { ready: true } })
  await vi.advanceTimersByTimeAsync(WORKER_START_MS * 10)
  expect(done).toBe(false)
  expect(silent.terminate).not.toHaveBeenCalled()
  silent.onmessage!({ data: { id: 0, world: coarse } })
  await vi.advanceTimersByTimeAsync(0)
  expect(done).toBe(true)
  silent.onmessage!({ data: { id: 0, land: fine.land } })
  silent.onmessage!({ data: { id: 0, done: true } })
  silent.onmessage!({ data: { id: 0, land: coarse.land } })
  expect(finer.mock.calls).toEqual([[fine.land]])
  builder.dispose()
})
