import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const computed = { atlas: 'built on the page' }
vi.mock('./world.js', () => ({ computeWorld: () => computed }))
vi.mock('./worldCache.js', () => ({
  openWorldCache: async () => ({ store: { shapes: new Map(), islands: new Map(), covers: new Map() }, save() {}, close() {} }),
}))
const silent = { postMessage: vi.fn(), terminate: vi.fn(), onmessage: null as null | ((e: { data: unknown }) => void) }
vi.mock('./worldWorker.ts?worker&inline', () => ({ default: function () { return silent } }))

import { DEFAULT_TERRAIN_PARAMS } from './geomorphology.js'
import { WORKER_START_MS, worldBuilder } from './worldClient.js'

const input = { bundle: { continents: [], areas: [], cities: [], areaLinks: [], domainLinks: [] }, heightMode: 'citations' as const, params: DEFAULT_TERRAIN_PARAMS }

beforeEach(() => {
  vi.useFakeTimers()
  silent.terminate.mockClear()
})
afterEach(() => vi.useRealTimers())

it('builds on the page when a worker never says it runs', async () => {
  const builder = worldBuilder()
  const world = builder.build(input)
  await vi.advanceTimersByTimeAsync(WORKER_START_MS)
  expect(await world).toBe(computed)
  expect(silent.terminate).toHaveBeenCalled()
  builder.dispose()
})

it('waits as long as it takes for a worker that runs', async () => {
  const builder = worldBuilder()
  let done = false
  void builder.build(input).then(() => (done = true))
  silent.onmessage!({ data: { ready: true } })
  await vi.advanceTimersByTimeAsync(WORKER_START_MS * 10)
  expect(done).toBe(false)
  expect(silent.terminate).not.toHaveBeenCalled()
  silent.onmessage!({ data: { id: 0, world: computed } })
  await vi.advanceTimersByTimeAsync(0)
  expect(done).toBe(true)
  builder.dispose()
})
