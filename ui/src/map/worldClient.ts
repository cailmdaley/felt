import { isDefaultTerrainParams } from './geomorphology.js'
import { computeWorld, type WorldData, type WorldInput, type WorldStore } from './world.js'
import { openWorldCache, type WorldCache } from './worldCache.js'
import WorldWorker from './worldWorker.ts?worker&inline'

/** How long a worker has to say it runs before the page builds its worlds itself. */
export const WORKER_START_MS = 5000

/** Builds worlds off the page's thread, or on it where no worker can start. */
export interface WorldBuilder {
  build(input: WorldInput): Promise<WorldData>
  dispose(): void
}

type Pending = { input: WorldInput; resolve(w: WorldData): void; reject(e: Error): void }

export function worldBuilder(): WorldBuilder {
  const pending = new Map<number, Pending>()
  const scratchIslands: WorldStore['islands'] = new Map()
  const scratchCovers: WorldStore['covers'] = new Map()
  let next = 0
  let worker: Worker | null = null
  let local: Promise<WorldCache> | null = null
  let disposed = false
  let startTimer: ReturnType<typeof setTimeout> | undefined

  /** The same computation on this thread, against the same cache. */
  const onPage = async (input: WorldInput): Promise<WorldData> => {
    const c = await (local ??= openWorldCache(__MAP_CODE_VERSION__))
    if (disposed) {
      c.close()
      throw new Error('World builder disposed')
    }
    const persist = isDefaultTerrainParams(input.params)
    const store: WorldStore = persist ? c.store : { shapes: c.store.shapes, islands: scratchIslands, covers: scratchCovers }
    const world = computeWorld(input, store)
    if (persist) c.save()
    return world
  }
  const fallBack = (): void => {
    clearTimeout(startTimer)
    worker?.terminate()
    worker = null
    for (const p of pending.values()) onPage(p.input).then(p.resolve, p.reject)
    pending.clear()
  }

  try {
    worker = new WorldWorker()
    worker.onmessage = (e: MessageEvent<{ ready?: boolean; id: number; world?: WorldData; error?: string }>) => {
      clearTimeout(startTimer)
      if (e.data.ready) return
      const p = pending.get(e.data.id)
      if (!p) return
      pending.delete(e.data.id)
      if (e.data.world) p.resolve(e.data.world)
      else p.reject(new Error(e.data.error))
    }
    // A worker that cannot load (a blocked script) or whose reply cannot deserialize falls back to the page.
    worker.onerror = fallBack
    worker.onmessageerror = fallBack
    // One that is blocked without an error event says nothing at all.
    startTimer = setTimeout(fallBack, WORKER_START_MS)
  } catch {
    worker = null
  }

  return {
    build(input) {
      if (!worker) return onPage(input)
      const id = next++
      return new Promise((resolve, reject) => {
        pending.set(id, { input, resolve, reject })
        try {
          worker!.postMessage({ id, input })
        } catch (err) {
          pending.delete(id)
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    },
    dispose() {
      disposed = true
      clearTimeout(startTimer)
      worker?.terminate()
      worker = null
      pending.clear()
      if (local) {
        void local.then(c => c.close())
        local = null
      }
    },
  }
}
