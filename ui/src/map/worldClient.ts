import { computeWorld, type WorldData, type WorldInput } from './world.js'
import { openWorldCache, type WorldCache } from './worldCache.js'
import WorldWorker from './worldWorker.ts?worker&inline'

/** Builds worlds off the page's thread, or on it where no worker can start. */
export interface WorldBuilder {
  build(input: WorldInput): Promise<WorldData>
  dispose(): void
}

type Pending = { input: WorldInput; resolve(w: WorldData): void; reject(e: Error): void }

export function worldBuilder(): WorldBuilder {
  const pending = new Map<number, Pending>()
  let next = 0
  let worker: Worker | null = null
  let local: Promise<WorldCache> | null = null

  /** The same computation on this thread, against the same cache. */
  const onPage = async (input: WorldInput): Promise<WorldData> => {
    const c = await (local ??= openWorldCache(__MAP_CODE_VERSION__))
    const world = computeWorld(input, c.store)
    c.save()
    return world
  }
  const fallBack = (): void => {
    worker?.terminate()
    worker = null
    for (const p of pending.values()) onPage(p.input).then(p.resolve, p.reject)
    pending.clear()
  }

  try {
    worker = new WorldWorker()
    worker.onmessage = (e: MessageEvent<{ id: number; world?: WorldData; error?: string }>) => {
      const p = pending.get(e.data.id)
      if (!p) return
      pending.delete(e.data.id)
      if (e.data.world) p.resolve(e.data.world)
      else p.reject(new Error(e.data.error))
    }
    // A worker that cannot load (a blocked script) reports here.
    worker.onerror = fallBack
  } catch {
    worker = null
  }

  return {
    build(input) {
      if (!worker) return onPage(input)
      const id = next++
      return new Promise((resolve, reject) => {
        pending.set(id, { input, resolve, reject })
        worker!.postMessage({ id, input })
      })
    },
    dispose() {
      worker?.terminate()
      worker = null
      pending.clear()
    },
  }
}
